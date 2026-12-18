package daemon

import (
	"context"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
	"github.com/gray0128/agent-hub/internal/runner"
)

const (
	defaultCatalogProbeTimeout  = 20 * time.Second
	defaultCatalogCacheTTL      = 30 * time.Minute
	defaultCatalogFallbackRetry = 1 * time.Minute
)

type agentCatalogMeta struct {
	nextProbeAt  time.Time
	failureCount int
}

type probeTarget struct {
	name string
	cfg  config.AgentConfig
}

func defaultCapabilitiesAliases() map[string]string {
	return map[string]string{
		"carbon":   "gemini-4-carbon-high",
		"argon":    "gemini-4-argon-high",
		"hydrogen": "gemini-4-hydrogen-high",
		"neon":     "gemini-4-neon-high",
		"flash":    "gemini-3.8-flash-high",
		"opus":     "claude-opus-5-5-high",
		"sonnet":   "claude-sonnet-5-5-high",
	}
}

func (d *Daemon) lookupAgentAvailable(name string, cfg config.AgentConfig) bool {
	if d.lookupAgentAvailableFn != nil {
		return d.lookupAgentAvailableFn(name, cfg)
	}
	return runner.LookupAgentAvailable(name, cfg)
}

func (d *Daemon) probeCapabilities() map[string]interface{} {
	caps, _ := d.probeCapabilitiesWithSeq()
	return caps
}

func (d *Daemon) probeCapabilitiesWithSeq() (map[string]interface{}, uint64) {
	d.mu.Lock()
	cachedSnap := cloneAgentCapsMap(d.cachedAgentCaps)
	seq := d.cachedCapsSeq
	d.mu.Unlock()

	agents := make(map[string]api.AgentCapability, len(d.cfg.Agents))
	for name, cfg := range d.cfg.Agents {
		if !config.IsValidAgentName(name) {
			continue
		}
		proto := cfg.EffectiveProtocol()
		available := d.lookupAgentAvailable(name, cfg)
		defModel, defEffort := runner.ResolveConfiguredDefaults(name, cfg)

		if !cfg.Enabled || !available {
			agents[name] = runner.SanitizeAgentCapability(api.AgentCapability{
				Enabled:       cfg.Enabled,
				Available:     available,
				Protocol:      proto,
				DefaultModel:  defModel,
				DefaultEffort: defEffort,
				CatalogStatus: "fallback",
				Models:        []api.ModelCapability{},
			})
			continue
		}

		if cached, ok := cachedSnap[name]; ok {
			entry := cloneAgentCapability(cached)
			entry.Enabled = cfg.Enabled
			entry.Protocol = proto
			if proto == config.AgentProtocolACP {
				entry.Available = available && cached.Available
			} else {
				entry.Available = available
			}
			if defModel != "" {
				entry.DefaultModel = defModel
			}
			if defEffort != "" {
				entry.DefaultEffort = defEffort
			}
			if entry.DefaultModel != "" && entry.DefaultEffort != "" {
				runner.ApplyActiveModelDefaultEffort(entry.Models, entry.DefaultModel, entry.DefaultEffort)
			}
			agents[name] = runner.SanitizeAgentCapability(entry)
			continue
		}

		agents[name] = runner.SanitizeAgentCapability(api.AgentCapability{
			Enabled:       cfg.Enabled,
			Available:     available,
			Protocol:      proto,
			DefaultModel:  defModel,
			DefaultEffort: defEffort,
			CatalogStatus: "pending",
			Models:        []api.ModelCapability{},
		})
	}

	return map[string]interface{}{
		"agents":  agents,
		"aliases": defaultCapabilitiesAliases(),
	}, seq
}

func probeGroupKey(name string, cfg config.AgentConfig) string {
	trimmedName := strings.ToLower(strings.TrimSpace(name))
	if trimmedName == "agy" || trimmedName == "agy-desktop" {
		return "agy"
	}
	cmd := strings.TrimSpace(cfg.Command)
	if cmd == "" {
		cmd = trimmedName
	}
	base := strings.ToLower(filepath.Base(config.ExpandPath(cmd)))
	base = strings.TrimSuffix(base, ".exe")
	base = strings.TrimSuffix(base, ".cmd")
	base = strings.TrimSuffix(base, ".bat")
	if base == "agy" {
		return "agy"
	}
	if base == "" || base == "." || base == string(filepath.Separator) {
		if trimmedName != "" {
			return "agent:" + trimmedName
		}
		return ""
	}
	return "bin:" + base
}

func groupProbeTargets(targets []probeTarget) [][]probeTarget {
	if len(targets) == 0 {
		return nil
	}
	byGroup := make(map[string][]probeTarget, len(targets))
	for _, target := range targets {
		key := probeGroupKey(target.name, target.cfg)
		if key == "" {
			key = "agent:" + target.name
		}
		byGroup[key] = append(byGroup[key], target)
	}
	groupKeys := make([]string, 0, len(byGroup))
	for k := range byGroup {
		groupKeys = append(groupKeys, k)
	}
	sort.Strings(groupKeys)

	targetRank := func(name string) int {
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "agy":
			return 0
		case "agy-desktop":
			return 1
		default:
			return 2
		}
	}

	groups := make([][]probeTarget, 0, len(groupKeys))
	for _, key := range groupKeys {
		items := byGroup[key]
		sort.Slice(items, func(i, j int) bool {
			ri, rj := targetRank(items[i].name), targetRank(items[j].name)
			if ri != rj {
				return ri < rj
			}
			return items[i].name < items[j].name
		})
		groups = append(groups, items)
	}
	return groups
}

func computeCatalogBackoff(base, maxTTL time.Duration, failureCount int) time.Duration {
	if maxTTL <= 0 {
		maxTTL = defaultCatalogCacheTTL
	}
	if base <= 0 {
		base = defaultCatalogFallbackRetry
	}
	if base >= maxTTL {
		return maxTTL
	}
	if failureCount <= 1 {
		return base
	}
	delay := base
	for i := 1; i < failureCount; i++ {
		if delay >= maxTTL/2 {
			return maxTTL
		}
		delay *= 2
	}
	if delay > maxTTL {
		return maxTTL
	}
	return delay
}

func applySharedCatalogOverlays(caps map[string]api.AgentCapability, agents map[string]config.AgentConfig) {
	agyCap, hasAgy := caps["agy"]
	deskCap, hasDesk := caps["agy-desktop"]
	deskCfg, hasDeskCfg := agents["agy-desktop"]
	if !hasAgy || !hasDesk || !hasDeskCfg {
		return
	}
	if !agyCap.Enabled || !agyCap.Available || agyCap.CatalogStatus != "ready" || len(agyCap.Models) == 0 {
		return
	}
	if !deskCap.Available || deskCap.CatalogStatus != "ready" {
		return
	}
	merged := runner.MergeConfiguredModels("agy", cloneAgentCapability(agyCap).Models, deskCfg)
	if deskCap.DefaultModel != "" && deskCap.DefaultEffort != "" {
		runner.ApplyActiveModelDefaultEffort(merged, deskCap.DefaultModel, deskCap.DefaultEffort)
	}
	deskCap.Models = merged
	caps["agy-desktop"] = runner.SanitizeAgentCapability(deskCap)
}

func (d *Daemon) ensureCatalogRefreshLoop(ctx context.Context) {
	for {
		d.mu.Lock()
		if d.capLoopRunning {
			if d.capLoopCtx != nil && d.capLoopCtx.Err() == nil {
				d.mu.Unlock()
				d.wakeCatalogRefreshLoop()
				return
			}
			done := d.capLoopDone
			d.mu.Unlock()
			if done != nil {
				select {
				case <-done:
				case <-ctx.Done():
					return
				}
			}
			continue
		}
		if ctx.Err() != nil {
			d.mu.Unlock()
			return
		}
		done := make(chan struct{})
		d.capLoopRunning = true
		d.capLoopCtx = ctx
		d.capLoopDone = done
		if d.capWakeCh == nil {
			d.capWakeCh = make(chan struct{}, 1)
		}
		d.capLoopWg.Add(1)
		d.mu.Unlock()

		go func() {
			defer func() {
				d.mu.Lock()
				d.capLoopRunning = false
				d.capLoopCtx = nil
				d.capLoopDone = nil
				d.capLoopWg.Done()
				d.mu.Unlock()
				close(done)
			}()
			d.runCatalogRefreshLoop(ctx)
		}()
		return
	}
}

func (d *Daemon) wakeCatalogRefreshLoop() {
	d.mu.Lock()
	ch := d.capWakeCh
	d.mu.Unlock()
	if ch == nil {
		return
	}
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (d *Daemon) waitForGroupProbe(ctx context.Context, group string) bool {
	if group == "" {
		return ctx.Err() == nil
	}
	for {
		d.mu.Lock()
		done := d.inFlightProbeGroups[group]
		d.mu.Unlock()
		if done == nil {
			return ctx.Err() == nil
		}
		select {
		case <-done:
		case <-ctx.Done():
			return false
		}
	}
}

func (d *Daemon) runCatalogRefreshLoop(ctx context.Context) {
	for {
		if ctx.Err() != nil {
			return
		}
		wait := d.refreshModelCatalogsOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		if wait <= 0 {
			wait = time.Millisecond
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-d.capWakeCh:
			timer.Stop()
		case <-timer.C:
		}
	}
}

func computeNextRefreshWait(
	now time.Time,
	availableTargets []probeTarget,
	meta map[string]agentCatalogMeta,
	deferred map[string]struct{},
	ttl, retry time.Duration,
) time.Duration {
	wait := ttl
	if len(deferred) > 0 && retry < wait {
		wait = retry
	}
	for _, t := range availableTargets {
		if _, isDeferred := deferred[t.name]; isDeferred {
			continue
		}
		m, ok := meta[t.name]
		if !ok || m.nextProbeAt.IsZero() {
			continue
		}
		rem := m.nextProbeAt.Sub(now)
		if rem <= 0 {
			return time.Millisecond
		}
		if rem < wait {
			wait = rem
		}
	}
	if wait <= 0 {
		return time.Millisecond
	}
	return wait
}

func (d *Daemon) refreshModelCatalogsOnce(ctx context.Context) time.Duration {
	ttl := d.catalogCacheTTL
	if ttl <= 0 {
		ttl = defaultCatalogCacheTTL
	}
	retry := d.catalogFallbackRetry
	if retry <= 0 {
		retry = defaultCatalogFallbackRetry
	}
	if retry > ttl {
		retry = ttl
	}
	timeout := d.catalogProbeTimeout
	if timeout <= 0 {
		timeout = defaultCatalogProbeTimeout
	}

	availableTargets := make([]probeTarget, 0, len(d.cfg.Agents))
	availableSet := make(map[string]struct{}, len(d.cfg.Agents))
	for name, cfg := range d.cfg.Agents {
		if !config.IsValidAgentName(name) || !cfg.Enabled || !d.lookupAgentAvailable(name, cfg) {
			continue
		}
		availableTargets = append(availableTargets, probeTarget{name: name, cfg: cfg})
		availableSet[name] = struct{}{}
	}
	if len(availableTargets) == 0 {
		return ttl
	}

	d.mu.Lock()
	if d.capRefreshInFlight {
		d.mu.Unlock()
		return retry
	}
	now := time.Now()
	prevCaps := cloneAgentCapsMap(d.cachedAgentCaps)
	prevMeta := cloneAgentMetaMap(d.cachedAgentMeta)
	startEpoch := d.capCacheEpoch
	activeGroups := cloneIntMap(d.activeRunGroups)
	probeFn := d.probeAgentFn
	d.capRefreshInFlight = true
	d.mu.Unlock()

	defer func() {
		d.mu.Lock()
		d.capRefreshInFlight = false
		d.mu.Unlock()
	}()

	dueTargets := make([]probeTarget, 0, len(availableTargets))
	deferred := make(map[string]struct{})
	for _, target := range availableTargets {
		meta, hasMeta := prevMeta[target.name]
		_, hasCap := prevCaps[target.name]
		isDue := !hasCap || !hasMeta || meta.nextProbeAt.IsZero() || !now.Before(meta.nextProbeAt)
		if !isDue {
			continue
		}
		if group := probeGroupKey(target.name, target.cfg); group != "" && activeGroups[group] > 0 {
			deferred[target.name] = struct{}{}
			continue
		}
		dueTargets = append(dueTargets, target)
	}

	if len(dueTargets) == 0 {
		return computeNextRefreshWait(now, availableTargets, prevMeta, deferred, ttl, retry)
	}

	type probeOutcome struct {
		cap        api.AgentCapability
		err        error
		finishedAt time.Time
	}
	outcomes := make(map[string]probeOutcome, len(dueTargets))
	var probeMu sync.Mutex
	var wg sync.WaitGroup

	runTargetProbe := func(target probeTarget) {
		groupKey := probeGroupKey(target.name, target.cfg)
		var probeDone chan struct{}
		d.mu.Lock()
		if groupKey != "" && d.activeRunGroups[groupKey] > 0 {
			d.mu.Unlock()
			probeMu.Lock()
			deferred[target.name] = struct{}{}
			probeMu.Unlock()
			return
		}
		if groupKey != "" {
			if d.inFlightProbeGroups == nil {
				d.inFlightProbeGroups = make(map[string]chan struct{})
			}
			probeDone = make(chan struct{})
			d.inFlightProbeGroups[groupKey] = probeDone
		}
		d.mu.Unlock()

		if probeDone != nil {
			defer func() {
				d.mu.Lock()
				if d.inFlightProbeGroups[groupKey] == probeDone {
					delete(d.inFlightProbeGroups, groupKey)
				}
				d.mu.Unlock()
				close(probeDone)
			}()
		}

		probeCtx, cancelProbe := context.WithTimeout(ctx, timeout)
		var cap api.AgentCapability
		var probeErr error
		if probeFn != nil {
			cap, probeErr = probeFn(probeCtx, target.name, target.cfg)
		} else {
			cap, probeErr = runner.DriverFor(target.name, target.cfg).Probe(probeCtx, target.cfg)
		}
		cancelProbe()
		if ctx.Err() != nil {
			return
		}
		cap.Enabled = target.cfg.Enabled
		if cap.Protocol == "" {
			cap.Protocol = target.cfg.EffectiveProtocol()
		}
		sanitized := runner.SanitizeAgentCapability(cap)
		probeMu.Lock()
		outcomes[target.name] = probeOutcome{
			cap:        sanitized,
			err:        probeErr,
			finishedAt: time.Now(),
		}
		probeMu.Unlock()
	}

	groups := groupProbeTargets(dueTargets)
	for _, group := range groups {
		wg.Add(1)
		go func(targets []probeTarget) {
			defer wg.Done()
			for _, target := range targets {
				if ctx.Err() != nil {
					return
				}
				runTargetProbe(target)
			}
		}(group)
	}
	wg.Wait()

	if ctx.Err() != nil {
		return ttl
	}

	d.mu.Lock()
	if d.capCacheEpoch != startEpoch {
		d.mu.Unlock()
		return retry
	}
	beforeCaps := cloneAgentCapsMap(d.cachedAgentCaps)
	hadBefore := len(d.cachedAgentCaps) > 0
	nextCaps := cloneAgentCapsMap(d.cachedAgentCaps)
	nextMeta := cloneAgentMetaMap(d.cachedAgentMeta)

	for name := range nextCaps {
		if _, ok := availableSet[name]; !ok {
			delete(nextCaps, name)
		}
	}
	for name := range nextMeta {
		if _, ok := availableSet[name]; !ok {
			delete(nextMeta, name)
		}
	}

	for name, out := range outcomes {
		nextCaps[name] = out.cap
		meta := nextMeta[name]
		if out.err != nil {
			meta.failureCount++
			meta.nextProbeAt = out.finishedAt.Add(computeCatalogBackoff(retry, ttl, meta.failureCount))
		} else {
			meta.failureCount = 0
			meta.nextProbeAt = out.finishedAt.Add(ttl)
		}
		nextMeta[name] = meta
	}

	applySharedCatalogOverlays(nextCaps, d.cfg.Agents)
	changed := (!hadBefore && len(nextCaps) > 0) || !reflect.DeepEqual(beforeCaps, nextCaps)

	commitNow := time.Now()
	d.cachedAgentCaps = nextCaps
	d.cachedAgentMeta = nextMeta
	if len(nextCaps) > 0 {
		d.cachedCapsAt = commitNow
	}
	if changed {
		d.cachedCapsSeq++
	}
	conn := d.conn
	nonce := d.connNonce
	ws := cloneWorkspaces(d.cachedWorkspaces)
	wait := computeNextRefreshWait(commitNow, availableTargets, nextMeta, deferred, ttl, retry)
	d.mu.Unlock()

	if changed && len(nextCaps) > 0 && conn != nil && nonce != "" {
		d.sendHelloRefresh(conn, nonce, ws)
	}
	return wait
}

func cloneAgentCapability(in api.AgentCapability) api.AgentCapability {
	out := in
	if in.Models != nil {
		models := make([]api.ModelCapability, len(in.Models))
		for i, m := range in.Models {
			efforts := []string{}
			if len(m.Efforts) > 0 {
				efforts = append([]string(nil), m.Efforts...)
			}
			m.Efforts = efforts
			models[i] = m
		}
		out.Models = models
	} else {
		out.Models = []api.ModelCapability{}
	}
	return out
}

func cloneAgentCapsMap(in map[string]api.AgentCapability) map[string]api.AgentCapability {
	out := make(map[string]api.AgentCapability, len(in))
	for k, v := range in {
		out[k] = cloneAgentCapability(v)
	}
	return out
}

func cloneAgentMetaMap(in map[string]agentCatalogMeta) map[string]agentCatalogMeta {
	out := make(map[string]agentCatalogMeta, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func cloneIntMap(in map[string]int) map[string]int {
	out := make(map[string]int, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}
