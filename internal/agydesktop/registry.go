package agydesktop

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const managedRegistryPruneGrace = 5 * time.Minute

type ManagedConversationEntry struct {
	RunID         string `json:"run_id,omitempty"`
	Active        bool   `json:"active"`
	UpdatedAt     string `json:"updated_at"`
	SuppressUntil string `json:"suppress_until,omitempty"`
}

type ManagedRegistryFile struct {
	Version       int                                 `json:"version"`
	Conversations map[string]ManagedConversationEntry `json:"conversations"`
}

type ManagedRegistryStats struct {
	ActiveCount  int `json:"active_count"`
	CoolingCount int `json:"cooling_count"`
	TotalEntries int `json:"total_entries"`
}

// ManagedRegistry maintains the single-writer atomic registry of ahub-managed Desktop conversations
// so `ahub native-emit --from-hook agy` suppresses duplicate turn_summary/interaction notifications.
type ManagedRegistry struct {
	path  string
	nowFn func() time.Time

	mu      sync.Mutex
	entries map[string]ManagedConversationEntry
}

func NewManagedRegistry(path string, nowFn func() time.Time) *ManagedRegistry {
	if nowFn == nil {
		nowFn = time.Now
	}
	r := &ManagedRegistry{
		path:    strings.TrimSpace(path),
		nowFn:   nowFn,
		entries: make(map[string]ManagedConversationEntry),
	}
	r.loadExisting()
	return r
}

func (r *ManagedRegistry) loadExisting() {
	if r.path == "" {
		return
	}
	raw, err := os.ReadFile(r.path)
	if err != nil {
		return
	}
	var doc ManagedRegistryFile
	if json.Unmarshal(raw, &doc) != nil || len(doc.Conversations) == 0 {
		return
	}
	for k, v := range doc.Conversations {
		if id := strings.TrimSpace(k); id != "" {
			r.entries[id] = v
		}
	}
}

func (r *ManagedRegistry) RecordActive(convID, runID string) error {
	id := strings.TrimSpace(convID)
	if id == "" {
		return nil
	}
	now := r.nowFn().UTC()
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pruneExpiredLocked(now)
	r.entries[id] = ManagedConversationEntry{
		RunID:     strings.TrimSpace(runID),
		Active:    true,
		UpdatedAt: now.Format(time.RFC3339Nano),
	}
	return r.writeLocked()
}

func (r *ManagedRegistry) Detach(convID string, cooldown time.Duration) (time.Time, error) {
	id := strings.TrimSpace(convID)
	if cooldown <= 0 {
		cooldown = DefaultSuppressCooldown
	}
	now := r.nowFn().UTC()
	until := now.Add(cooldown)
	if id == "" {
		return until, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pruneExpiredLocked(now)
	prev := r.entries[id]
	r.entries[id] = ManagedConversationEntry{
		RunID:         prev.RunID,
		Active:        false,
		UpdatedAt:     now.Format(time.RFC3339Nano),
		SuppressUntil: until.Format(time.RFC3339Nano),
	}
	return until, r.writeLocked()
}

func (r *ManagedRegistry) DetachAll(cooldown time.Duration) error {
	if cooldown <= 0 {
		cooldown = DefaultSuppressCooldown
	}
	now := r.nowFn().UTC()
	until := now.Add(cooldown)
	r.mu.Lock()
	defer r.mu.Unlock()
	changed := false
	for id, entry := range r.entries {
		if !entry.Active {
			continue
		}
		entry.Active = false
		entry.UpdatedAt = now.Format(time.RFC3339Nano)
		entry.SuppressUntil = until.Format(time.RFC3339Nano)
		r.entries[id] = entry
		changed = true
	}
	r.pruneExpiredLocked(now)
	if !changed && len(r.entries) == 0 {
		return nil
	}
	return r.writeLocked()
}

func (r *ManagedRegistry) Stats() ManagedRegistryStats {
	now := r.nowFn().UTC()
	r.mu.Lock()
	defer r.mu.Unlock()
	var stats ManagedRegistryStats
	for _, entry := range r.entries {
		stats.TotalEntries++
		if entry.Active {
			stats.ActiveCount++
			continue
		}
		if until, ok := parseRegistryTime(entry.SuppressUntil); ok && now.Before(until) {
			stats.CoolingCount++
		}
	}
	return stats
}

func (r *ManagedRegistry) pruneExpiredLocked(now time.Time) {
	for id, entry := range r.entries {
		if entry.Active {
			continue
		}
		until, ok := parseRegistryTime(entry.SuppressUntil)
		if !ok || now.After(until.Add(managedRegistryPruneGrace)) {
			delete(r.entries, id)
		}
	}
}

func (r *ManagedRegistry) writeLocked() error {
	if r.path == "" {
		return nil
	}
	doc := ManagedRegistryFile{
		Version:       1,
		Conversations: r.entries,
	}
	return writeJSONFileAtomic0600(r.path, doc)
}

func writeJSONFileAtomic0600(path string, v interface{}) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	payload, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, payload, 0o600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

func parseRegistryTime(raw string) (time.Time, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Time{}, false
	}
	if t, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		return t, true
	}
	if t, err := time.Parse(time.RFC3339, trimmed); err == nil {
		return t, true
	}
	return time.Time{}, false
}

// IsConversationSuppressed returns true when convID is currently active or within its post-turn cooldown window.
// Missing or unreadable/corrupt registry files safely fail open (return false).
func IsConversationSuppressed(registryPath, convID string, now time.Time) bool {
	path := strings.TrimSpace(registryPath)
	id := strings.TrimSpace(convID)
	if path == "" || id == "" {
		return false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false
		}
		return false
	}
	var doc ManagedRegistryFile
	if json.Unmarshal(raw, &doc) != nil {
		return false
	}
	entry, ok := doc.Conversations[id]
	if !ok {
		return false
	}
	if entry.Active {
		return true
	}
	until, ok := parseRegistryTime(entry.SuppressUntil)
	if !ok {
		return false
	}
	return now.Before(until)
}

// InspectRegistryFile reads managed registry counts without mutating disk state.
func InspectRegistryFile(registryPath string, now time.Time) (ManagedRegistryStats, bool) {
	path := strings.TrimSpace(registryPath)
	if path == "" {
		return ManagedRegistryStats{}, false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return ManagedRegistryStats{}, false
	}
	var doc ManagedRegistryFile
	if json.Unmarshal(raw, &doc) != nil {
		return ManagedRegistryStats{}, false
	}
	var stats ManagedRegistryStats
	for _, entry := range doc.Conversations {
		stats.TotalEntries++
		if entry.Active {
			stats.ActiveCount++
			continue
		}
		if until, ok := parseRegistryTime(entry.SuppressUntil); ok && now.Before(until) {
			stats.CoolingCount++
		}
	}
	return stats, true
}
