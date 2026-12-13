package hub

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/gray0128/agent-hub/internal/api"
)

const schemaSQL = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL DEFAULT '',
  arch TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  workspaces_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'offline',
  max_concurrency INTEGER NOT NULL DEFAULT 4,
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL CHECK (scope IN ('admin', 'client', 'node')),
  bound_node_id TEXT,
  allow_unsandboxed INTEGER NOT NULL DEFAULT 0,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  node_id TEXT NOT NULL,
  workdir TEXT NOT NULL,
  project_key TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL,
  native_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  last_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_updated ON threads(updated_at DESC);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  workdir TEXT NOT NULL,
  agent TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  effort TEXT NOT NULL DEFAULT '',
  sandbox INTEGER NOT NULL DEFAULT 1,
  timeout_sec INTEGER NOT NULL DEFAULT 900,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'claimed', 'running', 'done', 'failed', 'cancelled')),
  idempotency_key TEXT,
  created_by_key_id TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  resolved_model TEXT NOT NULL DEFAULT '',
  resolved_effort TEXT NOT NULL DEFAULT '',
  native_session_id TEXT,
  summary TEXT NOT NULL DEFAULT '',
  output_md TEXT NOT NULL DEFAULT '',
  output_bytes INTEGER NOT NULL DEFAULT 0,
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  labels_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT,
  finished_at TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_node_status ON runs(node_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_thread ON runs(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_lease ON runs(status, lease_expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key != '';

CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_run_events_created ON run_events(created_at);

CREATE TABLE IF NOT EXISTS native_events (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  event_kind TEXT NOT NULL,
  native_session_id TEXT NOT NULL DEFAULT '',
  workdir TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  ack_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (node_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_native_events_created ON native_events(created_at DESC);
`

// Principal represents an authenticated caller.
type Principal struct {
	Kind             string   `json:"kind"`
	KeyID            *string  `json:"key_id"`
	Scope            string   `json:"scope"`
	BoundNodeID      *string  `json:"bound_node_id"`
	AllowedNodes     []string `json:"allowed_nodes"`
	AllowUnsandboxed bool     `json:"allow_unsandboxed"`
	MaxDepthLimit    int      `json:"max_depth_limit"`
}

// APIKeyRecord is the redacted metadata view of an api_keys row.
type APIKeyRecord struct {
	ID               string  `json:"id"`
	Name             string  `json:"name"`
	Scope            string  `json:"scope"`
	BoundNodeID      *string `json:"bound_node_id"`
	AllowUnsandboxed bool    `json:"allow_unsandboxed"`
	RevokedAt        *string `json:"revoked_at"`
	CreatedAt        string  `json:"created_at"`
}

// Store encapsulates all durable SQLite state for ahub-hub.
type Store struct {
	db       *sql.DB
	leaseTTL time.Duration
	now      func() time.Time
}

// OpenStore opens or creates the SQLite database in WAL mode and ensures the 6-table schema.
func OpenStore(dbPath string, leaseTTL time.Duration) (*Store, error) {
	if leaseTTL <= 0 {
		leaseTTL = 90 * time.Second
	}
	if dbPath != ":memory:" && !strings.HasPrefix(dbPath, "file:") {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o750); err != nil {
			return nil, fmt.Errorf("create db directory: %w", err)
		}
	}
	dsn := dbPath
	if dsn != ":memory:" && !strings.Contains(dsn, "?") {
		dsn = dbPath + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(ON)&_pragma=synchronous(NORMAL)"
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	// Single-writer connection pool eliminates SQLITE_BUSY under concurrent goroutines.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if _, err := db.Exec(`PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`); err != nil {
		_ = db.Close()
		// database/sql connects lazily. The first PRAGMA can fail during open.
		var sqliteErr *sqlite.Error
		if errors.As(err, &sqliteErr) && sqliteErr.Code()&0xff == sqlite3.SQLITE_CANTOPEN {
			return nil, fmt.Errorf("cannot open SQLite database (SQLITE_CANTOPEN, %d): check --db, file and parent directory permissions for WAL/SHM; run as the Hub service user", sqliteErr.Code())
		}
		return nil, fmt.Errorf("configure pragmas: %w", err)
	}
	if _, err := db.Exec(schemaSQL); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("apply schema: %w", err)
	}
	return &Store{
		db:       db,
		leaseTTL: leaseTTL,
		now:      func() time.Time { return time.Now().UTC() },
	}, nil
}

func (s *Store) Close() error {
	if s.db == nil {
		return nil
	}
	return s.db.Close()
}

// Backup writes a consistent hot snapshot via SQLite VACUUM INTO.
func (s *Store) Backup(ctx context.Context, dstPath string) error {
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o750); err != nil {
		return err
	}
	_ = os.Remove(dstPath)
	escaped := strings.ReplaceAll(dstPath, "'", "''")
	_, err := s.db.ExecContext(ctx, fmt.Sprintf("VACUUM INTO '%s'", escaped))
	return err
}

// SetClock overrides the clock for deterministic tests.
func (s *Store) SetClock(fn func() time.Time) {
	s.now = fn
}

// --- API Keys & Auth ---

// CreateAPIKeyInDB validates CLI input before opening or initializing a database.
func CreateAPIKeyInDB(ctx context.Context, dbPath, name, scope, boundNodeID string, allowUnsandboxed bool) (APIKeyRecord, string, error) {
	key, err := parseKey(name, scope, boundNodeID, allowUnsandboxed)
	if err != nil {
		return APIKeyRecord{}, "", err
	}
	store, err := OpenStore(dbPath, 0)
	if err != nil {
		return APIKeyRecord{}, "", err
	}
	defer store.Close()
	return store.issueKey(ctx, key)
}

func (s *Store) CreateAPIKey(ctx context.Context, name, scope, boundNodeID string, allowUnsandboxed bool) (APIKeyRecord, string, error) {
	key, err := parseKey(name, scope, boundNodeID, allowUnsandboxed)
	if err != nil {
		return APIKeyRecord{}, "", err
	}
	return s.issueKey(ctx, key)
}

func parseKey(name, scope, boundNodeID string, allowUnsandboxed bool) (APIKeyRecord, error) {
	boundNodeID = strings.TrimSpace(boundNodeID)
	name = strings.TrimSpace(name)
	if name == "" {
		return APIKeyRecord{}, &Error{Status: 400, Code: "BAD_REQUEST", Message: "key name is required"}
	}
	if scope != "admin" && scope != "client" && scope != "node" {
		return APIKeyRecord{}, &Error{Status: 400, Code: "BAD_REQUEST", Message: fmt.Sprintf("invalid --scope %q: expected admin, client, or node", scope)}
	}
	if scope == "node" && boundNodeID == "" {
		return APIKeyRecord{}, &Error{Status: 400, Code: "BAD_REQUEST", Message: "node-scoped key requires --node"}
	}

	key := APIKeyRecord{Name: name, Scope: scope, AllowUnsandboxed: allowUnsandboxed}
	if boundNodeID != "" {
		key.BoundNodeID = &boundNodeID
	}
	return key, nil
}

func (s *Store) issueKey(ctx context.Context, key APIKeyRecord) (APIKeyRecord, string, error) {
	token, err := GenerateToken(key.Scope)
	if err != nil {
		return APIKeyRecord{}, "", err
	}
	key.ID = NewID("key_")
	key.CreatedAt = formatUTC(s.now())
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO api_keys (id, name, token_hash, scope, bound_node_id, allow_unsandboxed, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`, key.ID, key.Name, HashToken(token), key.Scope, key.BoundNodeID, key.AllowUnsandboxed, key.CreatedAt)
	if err != nil {
		return APIKeyRecord{}, "", err
	}
	return key, token, nil
}

func (s *Store) ListAPIKeys(ctx context.Context) ([]APIKeyRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, scope, bound_node_id, allow_unsandboxed, revoked_at, created_at
		FROM api_keys ORDER BY created_at DESC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]APIKeyRecord, 0)
	for rows.Next() {
		var rec APIKeyRecord
		var bound, revoked sql.NullString
		var allow int
		if err := rows.Scan(&rec.ID, &rec.Name, &rec.Scope, &bound, &allow, &revoked, &rec.CreatedAt); err != nil {
			return nil, err
		}
		if bound.Valid {
			v := bound.String
			rec.BoundNodeID = &v
		}
		if revoked.Valid {
			v := revoked.String
			rec.RevokedAt = &v
		}
		rec.AllowUnsandboxed = allow != 0
		out = append(out, rec)
	}
	return out, rows.Err()
}

func (s *Store) RevokeAPIKey(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`, formatUTC(s.now()), id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return &Error{Status: 404, Code: "NOT_FOUND", Message: "api key not found or already revoked"}
	}
	return nil
}

func (s *Store) AuthenticateToken(ctx context.Context, rawToken string) (*Principal, error) {
	hash := HashToken(rawToken)
	var id, scope string
	var bound, revoked sql.NullString
	var allow int
	err := s.db.QueryRowContext(ctx, `
		SELECT id, scope, bound_node_id, allow_unsandboxed, revoked_at
		FROM api_keys WHERE token_hash = ?
	`, hash).Scan(&id, &scope, &bound, &allow, &revoked)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, &Error{Status: 401, Code: "UNAUTHORIZED", Message: "Invalid authentication token."}
	}
	if err != nil {
		return nil, err
	}
	if revoked.Valid && revoked.String != "" {
		return nil, &Error{Status: 401, Code: "UNAUTHORIZED", Message: "API key has been revoked."}
	}
	p := &Principal{
		Kind:             "api_key",
		KeyID:            &id,
		Scope:            scope,
		AllowedNodes:     []string{},
		AllowUnsandboxed: allow != 0,
		MaxDepthLimit:    1,
	}
	if bound.Valid && bound.String != "" {
		v := bound.String
		p.BoundNodeID = &v
	}
	return p, nil
}

// --- Nodes ---

type NodeHelloInput struct {
	NodeID         string
	DisplayName    string
	OS             string
	Arch           string
	Version        string
	MaxConcurrency int
	Capabilities   map[string]interface{}
	Workspaces     []api.WorkspaceEntry
}

func (s *Store) UpsertNodeHello(ctx context.Context, in NodeHelloInput) (api.NodeRecord, error) {
	if in.MaxConcurrency <= 0 {
		in.MaxConcurrency = 4
	}
	if in.MaxConcurrency > 16 {
		in.MaxConcurrency = 16
	}
	if in.DisplayName == "" {
		in.DisplayName = in.NodeID
	}
	capsBytes, _ := json.Marshal(nonNilMap(in.Capabilities))
	wsSlice := in.Workspaces
	if wsSlice == nil {
		wsSlice = []api.WorkspaceEntry{}
	}
	wsBytes, _ := json.Marshal(wsSlice)
	ts := formatUTC(s.now())

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO nodes (id, display_name, os, arch, version, capabilities_json, workspaces_json, status, max_concurrency, last_seen_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 'online', ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE nodes.display_name END,
			os = excluded.os,
			arch = excluded.arch,
			version = excluded.version,
			capabilities_json = excluded.capabilities_json,
			workspaces_json = excluded.workspaces_json,
			status = 'online',
			max_concurrency = excluded.max_concurrency,
			last_seen_at = excluded.last_seen_at,
			updated_at = excluded.updated_at
	`, in.NodeID, in.DisplayName, in.OS, in.Arch, in.Version, string(capsBytes), string(wsBytes), in.MaxConcurrency, ts, ts, ts)
	if err != nil {
		return api.NodeRecord{}, err
	}
	return s.GetNode(ctx, in.NodeID)
}

func (s *Store) TouchNodeHeartbeat(ctx context.Context, nodeID string) error {
	ts := formatUTC(s.now())
	_, err := s.db.ExecContext(ctx, `UPDATE nodes SET status = 'online', last_seen_at = ?, updated_at = ? WHERE id = ?`, ts, ts, nodeID)
	return err
}

func (s *Store) MarkNodeOffline(ctx context.Context, nodeID string) (api.NodeRecord, bool, error) {
	ts := formatUTC(s.now())
	res, err := s.db.ExecContext(ctx, `UPDATE nodes SET status = 'offline', updated_at = ? WHERE id = ? AND status != 'offline'`, ts, nodeID)
	if err != nil {
		return api.NodeRecord{}, false, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return api.NodeRecord{}, false, nil
	}
	rec, err := s.GetNode(ctx, nodeID)
	return rec, true, err
}

func (s *Store) HasQueuedRunsForNode(ctx context.Context, nodeID string) (bool, error) {
	var cnt int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM runs WHERE node_id = ? AND status = 'queued'`, nodeID).Scan(&cnt)
	return cnt > 0, err
}

func (s *Store) GetNode(ctx context.Context, nodeID string) (api.NodeRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT n.id, n.display_name, n.os, n.arch, n.version, n.capabilities_json, n.workspaces_json,
		       n.status, n.max_concurrency, n.last_seen_at, n.created_at, n.updated_at,
		       (SELECT COUNT(*) FROM runs r WHERE r.node_id = n.id AND r.status IN ('claimed', 'running')) AS active_cnt
		FROM nodes n WHERE n.id = ?
	`, nodeID)
	rec, err := scanNodeRow(row)
	if errors.Is(err, sql.ErrNoRows) {
		return api.NodeRecord{}, &Error{Status: 404, Code: "NOT_FOUND", Message: fmt.Sprintf("node %q not found", nodeID)}
	}
	return rec, err
}

func (s *Store) ListNodes(ctx context.Context) ([]api.NodeRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT n.id, n.display_name, n.os, n.arch, n.version, n.capabilities_json, n.workspaces_json,
		       n.status, n.max_concurrency, n.last_seen_at, n.created_at, n.updated_at,
		       (SELECT COUNT(*) FROM runs r WHERE r.node_id = n.id AND r.status IN ('claimed', 'running')) AS active_cnt
		FROM nodes n ORDER BY n.id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]api.NodeRecord, 0)
	for rows.Next() {
		rec, err := scanNodeRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanNodeRow(sc rowScanner) (api.NodeRecord, error) {
	var rec api.NodeRecord
	var capsRaw, wsRaw string
	var lastSeen sql.NullString
	if err := sc.Scan(
		&rec.ID, &rec.DisplayName, &rec.OS, &rec.Arch, &rec.Version,
		&capsRaw, &wsRaw, &rec.Status, &rec.MaxConcurrency, &lastSeen,
		&rec.CreatedAt, &rec.UpdatedAt, &rec.ActiveRunsCount,
	); err != nil {
		return api.NodeRecord{}, err
	}
	if lastSeen.Valid {
		v := lastSeen.String
		rec.LastSeenAt = &v
	}
	rec.Capabilities = map[string]interface{}{}
	_ = json.Unmarshal([]byte(capsRaw), &rec.Capabilities)
	rec.Workspaces = []api.WorkspaceEntry{}
	_ = json.Unmarshal([]byte(wsRaw), &rec.Workspaces)
	return rec, nil
}

// --- Threads ---

type ListThreadsFilter struct {
	NodeID string
	Status string
	Query  string
	Limit  int
}

func (s *Store) ListThreads(ctx context.Context, f ListThreadsFilter) ([]api.ThreadRecord, error) {
	limit := f.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var conds []string
	var args []any
	if f.NodeID != "" {
		conds = append(conds, "node_id = ?")
		args = append(args, f.NodeID)
	}
	if f.Status != "" {
		conds = append(conds, "status = ?")
		args = append(args, f.Status)
	}
	if f.Query != "" {
		q := "%" + strings.ToLower(f.Query) + "%"
		conds = append(conds, "(lower(title) LIKE ? OR lower(workdir) LIKE ? OR lower(id) LIKE ?)")
		args = append(args, q, q, q)
	}
	sqlStr := `SELECT id, title, node_id, workdir, project_key, agent, native_session_id, status, last_run_id, created_at, updated_at FROM threads`
	if len(conds) > 0 {
		sqlStr += " WHERE " + strings.Join(conds, " AND ")
	}
	sqlStr += " ORDER BY updated_at DESC LIMIT ?"
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, sqlStr, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]api.ThreadRecord, 0)
	for rows.Next() {
		rec, err := scanThreadRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func (s *Store) GetThread(ctx context.Context, threadID string) (api.ThreadRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, title, node_id, workdir, project_key, agent, native_session_id, status, last_run_id, created_at, updated_at
		FROM threads WHERE id = ?
	`, threadID)
	rec, err := scanThreadRow(row)
	if errors.Is(err, sql.ErrNoRows) {
		return api.ThreadRecord{}, &Error{Status: 404, Code: "NOT_FOUND", Message: fmt.Sprintf("thread %q not found", threadID)}
	}
	return rec, err
}

func scanThreadRow(sc rowScanner) (api.ThreadRecord, error) {
	var rec api.ThreadRecord
	var nativeSID, lastRun sql.NullString
	if err := sc.Scan(
		&rec.ID, &rec.Title, &rec.NodeID, &rec.Workdir, &rec.ProjectKey,
		&rec.Agent, &nativeSID, &rec.Status, &lastRun, &rec.CreatedAt, &rec.UpdatedAt,
	); err != nil {
		return api.ThreadRecord{}, err
	}
	if nativeSID.Valid && nativeSID.String != "" {
		v := nativeSID.String
		rec.NativeSessionID = &v
	}
	if lastRun.Valid && lastRun.String != "" {
		v := lastRun.String
		rec.LastRunID = &v
	}
	return rec, nil
}

type ForkThreadInput struct {
	NodeID  string
	Workdir string
	Agent   string
	Title   string
}

func (s *Store) ForkThread(ctx context.Context, sourceThreadID string, in ForkThreadInput, principal *Principal) (api.ThreadRecord, api.RunRecord, error) {
	src, err := s.GetThread(ctx, sourceThreadID)
	if err != nil {
		return api.ThreadRecord{}, api.RunRecord{}, err
	}
	targetNode := strings.TrimSpace(in.NodeID)
	if targetNode == "" {
		targetNode = src.NodeID
	}
	targetWorkdir := strings.TrimSpace(in.Workdir)
	if targetWorkdir == "" {
		targetWorkdir = src.Workdir
	}
	targetAgent := strings.TrimSpace(in.Agent)
	if targetAgent == "" {
		targetAgent = src.Agent
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = src.Title + " (fork)"
	}

	// Build concise handoff prompt from the latest run on the source thread.
	var lastSummary, lastPrompt string
	_ = s.db.QueryRowContext(ctx, `
		SELECT prompt, summary FROM runs WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1
	`, src.ID).Scan(&lastPrompt, &lastSummary)

	handoff := fmt.Sprintf("Forked from thread %s (%s on %s).\n", src.ID, src.Workdir, src.NodeID)
	if lastPrompt != "" {
		handoff += fmt.Sprintf("Previous prompt: %s\n", truncateText(lastPrompt, 600))
	}
	if lastSummary != "" {
		handoff += fmt.Sprintf("Previous summary: %s\n", truncateText(lastSummary, 1200))
	}
	handoff += "Acknowledge context and report readiness for next instructions."

	sandboxTrue := true
	runRec, err := s.CreateRun(ctx, CreateRunInput{
		NodeID:  targetNode,
		Workdir: targetWorkdir,
		Agent:   targetAgent,
		Sandbox: &sandboxTrue,
		Prompt:  handoff,
		Title:   title,
	}, principal)
	if err != nil {
		return api.ThreadRecord{}, api.RunRecord{}, err
	}
	thrRec, err := s.GetThread(ctx, runRec.ThreadID)
	if err != nil {
		return api.ThreadRecord{}, api.RunRecord{}, err
	}
	return thrRec, runRec, nil
}

// --- Runs ---

type CreateRunInput struct {
	ThreadID       string
	NodeID         string
	Workdir        string
	Agent          string
	Model          string
	Effort         string
	Sandbox        *bool
	TimeoutSec     int
	Prompt         string
	Title          string
	IdempotencyKey string
	Labels         map[string]string
}

// Resolve against the target node's catalog, never the Hub's filesystem.
func resolveWorkspace(node api.NodeRecord, dir string) (api.WorkspaceEntry, error) {
	windows := node.OS == "windows"
	normalize := func(v string) string {
		if windows {
			v = strings.ReplaceAll(v, `\`, "/")
		}
		return v
	}
	dir = normalize(dir)
	absolute := path.IsAbs(dir)
	if windows {
		absolute = (len(dir) >= 3 && dir[1:3] == ":/") || strings.HasPrefix(dir, "//")
	}
	if absolute {
		clean := path.Clean(dir)
		if windows {
			if strings.HasPrefix(dir, "//") {
				clean = "/" + clean
			} else {
				clean = dir[:2] + path.Clean(dir[2:])
			}
		}
		for _, w := range node.Workspaces {
			if normalize(w.Path) == clean {
				return w, nil
			}
		}
		if windows {
			clean = strings.ReplaceAll(clean, "/", `\`)
		}
		return api.WorkspaceEntry{Key: path.Base(dir), Path: clean}, nil
	}
	var exact, suffix []api.WorkspaceEntry
	for _, w := range node.Workspaces {
		key := normalize(w.Key)
		if key == dir {
			exact = append(exact, w)
		} else if strings.HasSuffix(key, "/"+dir) || strings.HasSuffix(normalize(w.Path), "/"+dir) {
			suffix = append(suffix, w)
		}
	}
	matches := exact
	if len(matches) == 0 {
		matches = suffix
	}
	switch len(matches) {
	case 0:
		return api.WorkspaceEntry{}, &Error{
			Status: 400, Code: "WORKDIR_NOT_FOUND",
			Message: fmt.Sprintf("No workspace matched %q on node %q. Select a registered project or use an absolute path.", dir, node.ID),
		}
	case 1:
		return matches[0], nil
	default:
		candidates := make([]string, len(matches))
		for i, w := range matches {
			candidates[i] = w.Path
		}
		return api.WorkspaceEntry{}, &Error{
			Status: 400, Code: "WORKDIR_AMBIGUOUS",
			Message: fmt.Sprintf("Multiple workspaces matched %q on node %q. Select an absolute path.", dir, node.ID),
			Details: map[string]interface{}{"candidates": candidates},
		}
	}
}

func (s *Store) CreateRun(ctx context.Context, in CreateRunInput, principal *Principal) (api.RunRecord, error) {
	if strings.TrimSpace(in.Prompt) == "" {
		return api.RunRecord{}, &Error{Status: 400, Code: "BAD_REQUEST", Message: "prompt is required"}
	}
	if err := validateLabels(in.Labels); err != nil {
		return api.RunRecord{}, err
	}

	// Idempotency check before creating new rows.
	idemKey := strings.TrimSpace(in.IdempotencyKey)
	if idemKey != "" {
		existing, err := s.getRunByIdempotencyKey(ctx, idemKey)
		if err == nil {
			return existing, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return api.RunRecord{}, err
		}
	}

	sandbox := true
	if in.Sandbox != nil {
		sandbox = *in.Sandbox
	}
	if !sandbox && principal != nil && !principal.AllowUnsandboxed {
		return api.RunRecord{}, &Error{
			Status:  403,
			Code:    "FORBIDDEN_SCOPE",
			Message: "This API key is not permitted to create unsandboxed runs (sandbox=false).",
		}
	}

	timeoutSec := in.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 900
	}
	if timeoutSec < 10 {
		timeoutSec = 10
	}
	if timeoutSec > 7200 {
		timeoutSec = 7200
	}

	var threadID, nodeID, workdir, agent string
	var inheritedNativeSID *string
	var createThread bool

	if strings.TrimSpace(in.ThreadID) != "" {
		thr, err := s.GetThread(ctx, strings.TrimSpace(in.ThreadID))
		if err != nil {
			return api.RunRecord{}, err
		}
		threadID = thr.ID
		nodeID = thr.NodeID
		workdir = thr.Workdir
		agent = thr.Agent
		inheritedNativeSID = thr.NativeSessionID
		if in.NodeID != "" && in.NodeID != nodeID {
			return api.RunRecord{}, &Error{Status: 400, Code: "BAD_REQUEST", Message: "node_id cannot change on an existing thread; use fork instead"}
		}
		if in.Agent != "" {
			agent = strings.TrimSpace(in.Agent)
		}
	} else {
		createThread = true
		threadID = NewID("thr_")
		nodeID = strings.TrimSpace(in.NodeID)
		workdir = strings.TrimSpace(in.Workdir)
		agent = strings.TrimSpace(in.Agent)
		if nodeID == "" || workdir == "" || agent == "" {
			return api.RunRecord{}, &Error{Status: 400, Code: "BAD_REQUEST", Message: "node_id, workdir, and agent are required when thread_id is omitted"}
		}
	}

	if !isValidAgent(agent) {
		return api.RunRecord{}, &Error{Status: 400, Code: "BAD_REQUEST", Message: fmt.Sprintf("invalid agent %q", agent)}
	}
	node, err := s.GetNode(ctx, nodeID)
	if err != nil {
		return api.RunRecord{}, err
	}
	workspace, err := resolveWorkspace(node, workdir)
	if err != nil {
		return api.RunRecord{}, err
	}
	if !createThread && in.Workdir != "" && in.Workdir != workdir {
		requested, err := resolveWorkspace(node, strings.TrimSpace(in.Workdir))
		if err != nil {
			return api.RunRecord{}, err
		}
		if requested.Path != workspace.Path {
			return api.RunRecord{}, &Error{Status: 400, Code: "BAD_REQUEST", Message: "workdir cannot change on an existing thread; use fork instead"}
		}
	}
	workdir = workspace.Path

	ts := formatUTC(s.now())
	runID := NewID("run_")
	labelsJSON, _ := json.Marshal(nonNilStringMap(in.Labels))
	var createdByKey *string
	if principal != nil && principal.KeyID != nil {
		createdByKey = principal.KeyID
	}
	sandboxInt := 0
	if sandbox {
		sandboxInt = 1
	}
	var idemPtr *string
	if idemKey != "" {
		idemPtr = &idemKey
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return api.RunRecord{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if createThread {
		title := strings.TrimSpace(in.Title)
		if title == "" {
			title = truncateText(strings.TrimSpace(in.Prompt), 72)
		}
		projectKey := workspace.Key
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO threads (id, title, node_id, workdir, project_key, agent, status, last_run_id, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
		`, threadID, title, nodeID, workdir, projectKey, agent, runID, ts, ts); err != nil {
			return api.RunRecord{}, err
		}
	} else {
		if _, err := tx.ExecContext(ctx, `UPDATE threads SET last_run_id = ?, updated_at = ?, workdir = ?, project_key = ? WHERE id = ?`, runID, ts, workdir, workspace.Key, threadID); err != nil {
			return api.RunRecord{}, err
		}
	}

	_, err = tx.ExecContext(ctx, `
		INSERT INTO runs (
			id, thread_id, node_id, workdir, agent, model, effort, sandbox, timeout_sec,
			prompt, status, idempotency_key, created_by_key_id, native_session_id,
			labels_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)
	`, runID, threadID, nodeID, workdir, agent, strings.TrimSpace(in.Model), strings.TrimSpace(in.Effort),
		sandboxInt, timeoutSec, in.Prompt, idemPtr, createdByKey, inheritedNativeSID, string(labelsJSON), ts, ts)
	if err != nil {
		if idemKey != "" && strings.Contains(err.Error(), "UNIQUE constraint failed") {
			_ = tx.Rollback()
			existing, getErr := s.getRunByIdempotencyKey(ctx, idemKey)
			if getErr == nil {
				return existing, nil
			}
		}
		return api.RunRecord{}, err
	}

	if err := tx.Commit(); err != nil {
		return api.RunRecord{}, err
	}
	return s.GetRun(ctx, runID, "summary", 0)
}

func (s *Store) getRunByIdempotencyKey(ctx context.Context, idemKey string) (api.RunRecord, error) {
	row := s.db.QueryRowContext(ctx, selectRunColumns+` WHERE idempotency_key = ?`, idemKey)
	return scanRunRow(row, "summary", 0)
}

// ClaimRunsForNode atomically claims eligible queued runs respecting:
// - node max_concurrency
// - exclusive active (node_id, workdir) mutex (both DB active leases and daemon-reported busy_workdirs)
func (s *Store) ClaimRunsForNode(ctx context.Context, nodeID, connNonce string, busyWorkdirs []string) ([]api.RunRecord, error) {
	if strings.TrimSpace(connNonce) == "" {
		return nil, &Error{Status: 400, Code: "BAD_REQUEST", Message: "conn_nonce is required"}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var maxConc int
	if err := tx.QueryRowContext(ctx, `SELECT max_concurrency FROM nodes WHERE id = ?`, nodeID).Scan(&maxConc); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, &Error{Status: 404, Code: "NOT_FOUND", Message: fmt.Sprintf("node %q not found", nodeID)}
		}
		return nil, err
	}
	if maxConc <= 0 {
		maxConc = 4
	}

	busy := make(map[string]struct{}, len(busyWorkdirs))
	for _, wd := range busyWorkdirs {
		if wd != "" {
			busy[wd] = struct{}{}
		}
	}

	activeRows, err := tx.QueryContext(ctx, `
		SELECT workdir FROM runs WHERE node_id = ? AND status IN ('claimed', 'running')
	`, nodeID)
	if err != nil {
		return nil, err
	}
	activeCount := 0
	for activeRows.Next() {
		var wd string
		if err := activeRows.Scan(&wd); err != nil {
			_ = activeRows.Close()
			return nil, err
		}
		activeCount++
		busy[wd] = struct{}{}
	}
	_ = activeRows.Close()

	availableSlots := maxConc - activeCount
	if availableSlots <= 0 {
		return []api.RunRecord{}, nil
	}

	// Candidate queued runs ordered FIFO.
	candRows, err := tx.QueryContext(ctx, `
		SELECT id, workdir FROM runs
		WHERE node_id = ? AND status = 'queued'
		ORDER BY created_at ASC
	`, nodeID)
	if err != nil {
		return nil, err
	}
	type candidate struct {
		id      string
		workdir string
	}
	var cands []candidate
	for candRows.Next() {
		var c candidate
		if err := candRows.Scan(&c.id, &c.workdir); err != nil {
			_ = candRows.Close()
			return nil, err
		}
		cands = append(cands, c)
	}
	_ = candRows.Close()

	now := s.now()
	nowStr := formatUTC(now)
	leaseExpStr := formatUTC(now.Add(s.leaseTTL))

	claimedIDs := make([]string, 0, availableSlots)
	for _, c := range cands {
		if len(claimedIDs) >= availableSlots {
			break
		}
		if _, isBusy := busy[c.workdir]; isBusy {
			continue
		}
		res, err := tx.ExecContext(ctx, `
			UPDATE runs
			SET status = 'claimed', lease_owner = ?, lease_expires_at = ?, updated_at = ?
			WHERE id = ? AND status = 'queued'
		`, connNonce, leaseExpStr, nowStr, c.id)
		if err != nil {
			return nil, err
		}
		if n, _ := res.RowsAffected(); n == 1 {
			busy[c.workdir] = struct{}{}
			claimedIDs = append(claimedIDs, c.id)
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}

	claimed := make([]api.RunRecord, 0, len(claimedIDs))
	for _, id := range claimedIDs {
		rec, err := s.GetRun(ctx, id, "full", 0)
		if err != nil {
			return nil, err
		}
		claimed = append(claimed, rec)
	}
	return claimed, nil
}

func (s *Store) HeartbeatRun(ctx context.Context, runID, nodeID, leaseOwner string) (api.HeartbeatResponse, error) {
	var dbNode, status string
	var dbLease sql.NullString
	err := s.db.QueryRowContext(ctx, `SELECT node_id, status, lease_owner FROM runs WHERE id = ?`, runID).Scan(&dbNode, &status, &dbLease)
	if errors.Is(err, sql.ErrNoRows) {
		return api.HeartbeatResponse{}, &Error{Status: 404, Code: "NOT_FOUND", Message: "run not found"}
	}
	if err != nil {
		return api.HeartbeatResponse{}, err
	}
	if dbNode != nodeID {
		return api.HeartbeatResponse{}, &Error{Status: 403, Code: "FORBIDDEN_SCOPE", Message: "run belongs to a different node"}
	}
	if status == "cancelled" || status == "done" || status == "failed" {
		return api.HeartbeatResponse{OK: true, Status: status, ShouldAbort: status == "cancelled"}, nil
	}
	if !dbLease.Valid || dbLease.String != leaseOwner {
		return api.HeartbeatResponse{OK: true, Status: status, ShouldAbort: true}, nil
	}
	now := s.now()
	exp := formatUTC(now.Add(s.leaseTTL))
	_, err = s.db.ExecContext(ctx, `
		UPDATE runs SET lease_expires_at = ?, updated_at = ?
		WHERE id = ? AND status IN ('claimed', 'running') AND lease_owner = ?
	`, exp, formatUTC(now), runID, leaseOwner)
	if err != nil {
		return api.HeartbeatResponse{}, err
	}
	return api.HeartbeatResponse{OK: true, Status: status, ShouldAbort: false, LeaseExpiresAt: &exp}, nil
}

func (s *Store) UpdateRunState(ctx context.Context, runID, nodeID, leaseOwner, status, resolvedModel, resolvedEffort string) (api.RunRecord, bool, error) {
	if status != "running" {
		return api.RunRecord{}, false, nil
	}
	nowStr := formatUTC(s.now())
	res, err := s.db.ExecContext(ctx, `
		UPDATE runs
		SET status = 'running',
		    started_at = COALESCE(started_at, ?),
		    resolved_model = CASE WHEN ? != '' THEN ? ELSE resolved_model END,
		    resolved_effort = CASE WHEN ? != '' THEN ? ELSE resolved_effort END,
		    updated_at = ?
		WHERE id = ? AND node_id = ? AND lease_owner = ? AND status IN ('claimed', 'running')
	`, nowStr, resolvedModel, resolvedModel, resolvedEffort, resolvedEffort, nowStr, runID, nodeID, leaseOwner)
	if err != nil {
		return api.RunRecord{}, false, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return api.RunRecord{}, false, nil
	}
	rec, err := s.GetRun(ctx, runID, "summary", 0)
	return rec, true, err
}

// CompleteRun enforces terminal immutability (Invariant I1) and lease ownership.
func (s *Store) CompleteRun(ctx context.Context, runID, nodeID string, req api.CompleteRunRequest) (api.RunRecord, error) {
	if req.Status != "done" && req.Status != "failed" && req.Status != "cancelled" {
		return api.RunRecord{}, &Error{Status: 400, Code: "BAD_REQUEST", Message: "status must be done, failed, or cancelled"}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return api.RunRecord{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var dbNode, dbThread, dbStatus string
	var dbLease sql.NullString
	err = tx.QueryRowContext(ctx, `SELECT node_id, thread_id, status, lease_owner FROM runs WHERE id = ?`, runID).
		Scan(&dbNode, &dbThread, &dbStatus, &dbLease)
	if errors.Is(err, sql.ErrNoRows) {
		return api.RunRecord{}, &Error{Status: 404, Code: "NOT_FOUND", Message: "run not found"}
	}
	if err != nil {
		return api.RunRecord{}, err
	}
	if dbNode != nodeID {
		return api.RunRecord{}, &Error{Status: 403, Code: "FORBIDDEN_SCOPE", Message: "run belongs to a different node"}
	}
	if dbStatus == "done" || dbStatus == "failed" || dbStatus == "cancelled" {
		return api.RunRecord{}, &Error{Status: 409, Code: "INVALID_STATE_TRANSITION", Message: fmt.Sprintf("run is already terminal (%s)", dbStatus)}
	}
	if !dbLease.Valid || dbLease.String != req.LeaseOwner {
		return api.RunRecord{}, &Error{Status: 409, Code: "INVALID_STATE_TRANSITION", Message: "stale or mismatched lease_owner"}
	}

	nowStr := formatUTC(s.now())
	var nativeSID *string
	if strings.TrimSpace(req.NativeSessionID) != "" {
		v := strings.TrimSpace(req.NativeSessionID)
		nativeSID = &v
	}
	outputBytes := req.OutputBytes
	if outputBytes == 0 && len(req.OutputMD) > 0 {
		outputBytes = len(req.OutputMD)
	}

	res, err := tx.ExecContext(ctx, `
		UPDATE runs
		SET status = ?,
		    lease_owner = NULL,
		    lease_expires_at = NULL,
		    native_session_id = COALESCE(?, native_session_id),
		    resolved_model = CASE WHEN ? != '' THEN ? ELSE resolved_model END,
		    resolved_effort = CASE WHEN ? != '' THEN ? ELSE resolved_effort END,
		    summary = ?,
		    output_md = ?,
		    output_bytes = ?,
		    duration_ms = ?,
		    error_code = ?,
		    error_message = ?,
		    finished_at = ?,
		    updated_at = ?
		WHERE id = ? AND status IN ('claimed', 'running') AND lease_owner = ?
	`, req.Status, nativeSID, req.ResolvedModel, req.ResolvedModel, req.ResolvedEffort, req.ResolvedEffort,
		req.Summary, req.OutputMD, outputBytes, req.DurationMs, req.ErrorCode, req.ErrorMessage,
		nowStr, nowStr, runID, req.LeaseOwner)
	if err != nil {
		return api.RunRecord{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return api.RunRecord{}, &Error{Status: 409, Code: "INVALID_STATE_TRANSITION", Message: "concurrent terminal transition"}
	}

	if nativeSID != nil {
		_, _ = tx.ExecContext(ctx, `UPDATE threads SET native_session_id = ?, updated_at = ? WHERE id = ?`, *nativeSID, nowStr, dbThread)
	} else {
		_, _ = tx.ExecContext(ctx, `UPDATE threads SET updated_at = ? WHERE id = ?`, nowStr, dbThread)
	}

	if err := tx.Commit(); err != nil {
		return api.RunRecord{}, err
	}
	return s.GetRun(ctx, runID, "summary", 0)
}

func (s *Store) CancelRun(ctx context.Context, runID, reason string) ([]api.RunRecord, error) {
	if strings.TrimSpace(reason) == "" {
		reason = "cancelled by user"
	}
	nowStr := formatUTC(s.now())

	var status string
	err := s.db.QueryRowContext(ctx, `SELECT status FROM runs WHERE id = ?`, runID).Scan(&status)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, &Error{Status: 404, Code: "NOT_FOUND", Message: "run not found"}
	}
	if err != nil {
		return nil, err
	}
	if status == "done" || status == "failed" || status == "cancelled" {
		return []api.RunRecord{}, nil
	}

	res, err := s.db.ExecContext(ctx, `
		UPDATE runs
		SET status = 'cancelled',
		    lease_owner = NULL,
		    lease_expires_at = NULL,
		    error_code = 'CANCELLED',
		    error_message = ?,
		    finished_at = ?,
		    updated_at = ?
		WHERE id = ? AND status IN ('queued', 'claimed', 'running')
	`, reason, nowStr, nowStr, runID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return []api.RunRecord{}, nil
	}
	rec, err := s.GetRun(ctx, runID, "summary", 0)
	if err != nil {
		return nil, err
	}
	return []api.RunRecord{rec}, nil
}

// ReapExpiredLeases fails abandoned active leases without automatic replay (Invariant I2).
func (s *Store) ReapExpiredLeases(ctx context.Context) ([]api.RunRecord, error) {
	nowStr := formatUTC(s.now())
	rows, err := s.db.QueryContext(ctx, `
		SELECT id FROM runs
		WHERE status IN ('claimed', 'running')
		  AND lease_expires_at IS NOT NULL
		  AND lease_expires_at <= ?
	`, nowStr)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	_ = rows.Close()

	reaped := make([]api.RunRecord, 0, len(ids))
	for _, id := range ids {
		res, err := s.db.ExecContext(ctx, `
			UPDATE runs
			SET status = 'failed',
			    lease_owner = NULL,
			    lease_expires_at = NULL,
			    error_code = 'NODE_LEASE_EXPIRED',
			    error_message = 'Node lease expired without heartbeat renewal.',
			    finished_at = ?,
			    updated_at = ?
			WHERE id = ? AND status IN ('claimed', 'running') AND lease_expires_at <= ?
		`, nowStr, nowStr, id, nowStr)
		if err != nil {
			return reaped, err
		}
		if n, _ := res.RowsAffected(); n == 1 {
			if rec, err := s.GetRun(ctx, id, "summary", 0); err == nil {
				reaped = append(reaped, rec)
			}
		}
	}
	return reaped, nil
}

// ReapStaleNodes marks nodes offline if their last_seen_at exceeds cutoff and they are not in connectedIDs.
func (s *Store) ReapStaleNodes(ctx context.Context, staleAfter time.Duration, connectedIDs map[string]bool) ([]api.NodeRecord, error) {
	cutoff := formatUTC(s.now().Add(-staleAfter))
	rows, err := s.db.QueryContext(ctx, `
		SELECT id FROM nodes WHERE status = 'online' AND (last_seen_at IS NULL OR last_seen_at <= ?)
	`, cutoff)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, err
		}
		if !connectedIDs[id] {
			ids = append(ids, id)
		}
	}
	_ = rows.Close()

	var updated []api.NodeRecord
	for _, id := range ids {
		if rec, changed, err := s.MarkNodeOffline(ctx, id); err == nil && changed {
			updated = append(updated, rec)
		}
	}
	return updated, nil
}

const selectRunColumns = `
SELECT id, thread_id, node_id, workdir, agent, model, effort, sandbox, timeout_sec,
       prompt, status, lease_owner, lease_expires_at, resolved_model, resolved_effort,
       native_session_id, summary, output_md, output_bytes, error_code, error_message,
       labels_json, started_at, finished_at, duration_ms, created_at, updated_at
FROM runs`

func (s *Store) GetRun(ctx context.Context, runID, view string, tailBytes int) (api.RunRecord, error) {
	row := s.db.QueryRowContext(ctx, selectRunColumns+` WHERE id = ?`, runID)
	rec, err := scanRunRow(row, view, tailBytes)
	if errors.Is(err, sql.ErrNoRows) {
		return api.RunRecord{}, &Error{Status: 404, Code: "NOT_FOUND", Message: fmt.Sprintf("run %q not found", runID)}
	}
	return rec, err
}

type ListRunsFilter struct {
	NodeID   string
	ThreadID string
	Status   string
	Labels   []string
	Limit    int
}

func (s *Store) ListRuns(ctx context.Context, f ListRunsFilter) ([]api.RunRecord, error) {
	limit := f.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var conds []string
	var args []any
	if f.NodeID != "" {
		conds = append(conds, "node_id = ?")
		args = append(args, f.NodeID)
	}
	if f.ThreadID != "" {
		conds = append(conds, "thread_id = ?")
		args = append(args, f.ThreadID)
	}
	if f.Status != "" {
		conds = append(conds, "status = ?")
		args = append(args, f.Status)
	}
	sqlStr := selectRunColumns
	if len(conds) > 0 {
		sqlStr += " WHERE " + strings.Join(conds, " AND ")
	}
	sqlStr += " ORDER BY created_at DESC LIMIT ?"
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, sqlStr, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]api.RunRecord, 0)
	for rows.Next() {
		rec, err := scanRunRow(rows, "summary", 0)
		if err != nil {
			return nil, err
		}
		if len(f.Labels) > 0 && !matchesLabelFilters(rec.Labels, f.Labels) {
			continue
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func scanRunRow(sc rowScanner, view string, tailBytes int) (api.RunRecord, error) {
	var rec api.RunRecord
	var sandboxInt int
	var leaseOwner, leaseExp, nativeSID, startedAt, finishedAt sql.NullString
	var labelsRaw, outputMD string
	if err := sc.Scan(
		&rec.ID, &rec.ThreadID, &rec.NodeID, &rec.Workdir, &rec.Agent,
		&rec.Model, &rec.Effort, &sandboxInt, &rec.TimeoutSec,
		&rec.Prompt, &rec.Status, &leaseOwner, &leaseExp, &rec.ResolvedModel, &rec.ResolvedEffort,
		&nativeSID, &rec.Summary, &outputMD, &rec.OutputBytes, &rec.ErrorCode, &rec.ErrorMessage,
		&labelsRaw, &startedAt, &finishedAt, &rec.DurationMs, &rec.CreatedAt, &rec.UpdatedAt,
	); err != nil {
		return api.RunRecord{}, err
	}
	rec.RootRunID = rec.ID
	rec.MaxDepth = 1
	rec.Sandbox = sandboxInt != 0
	if leaseOwner.Valid {
		rec.LeaseOwner = leaseOwner.String
	}
	if leaseExp.Valid {
		v := leaseExp.String
		rec.LeaseExpiresAt = &v
	}
	if nativeSID.Valid && nativeSID.String != "" {
		v := nativeSID.String
		rec.NativeSessionID = &v
	}
	if startedAt.Valid {
		v := startedAt.String
		rec.StartedAt = &v
	}
	if finishedAt.Valid {
		v := finishedAt.String
		rec.FinishedAt = &v
	}
	rec.Labels = map[string]string{}
	_ = json.Unmarshal([]byte(labelsRaw), &rec.Labels)

	if view == "full" {
		if tailBytes > 0 && len(outputMD) > tailBytes {
			truncated := true
			rec.Truncated = &truncated
			rec.OutputMD = outputMD[len(outputMD)-tailBytes:]
		} else {
			truncated := false
			rec.Truncated = &truncated
			rec.OutputMD = outputMD
		}
	} else {
		rec.OutputPreview = truncateText(outputMD, 600)
	}
	return rec, nil
}

// --- Run Events ---

func (s *Store) AppendRunEvents(ctx context.Context, runID string, events []api.RunEventItem) error {
	if len(events) == 0 {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	stmt, err := tx.PrepareContext(ctx, `
		INSERT OR IGNORE INTO run_events (run_id, seq, kind, payload_json, created_at)
		VALUES (?, ?, ?, ?, ?)
	`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for _, ev := range events {
		payloadBytes, _ := json.Marshal(nonNilMap(ev.Payload))
		ts := ev.TS
		if ts == "" {
			ts = formatUTC(s.now())
		}
		if _, err := stmt.ExecContext(ctx, runID, ev.Seq, ev.Kind, string(payloadBytes), ts); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) ListRunEvents(ctx context.Context, runID string, afterSeq, limit int) ([]api.RunEventItem, int, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT seq, kind, payload_json, created_at
		FROM run_events
		WHERE run_id = ? AND seq > ?
		ORDER BY seq ASC LIMIT ?
	`, runID, afterSeq, limit)
	if err != nil {
		return nil, afterSeq, err
	}
	defer rows.Close()

	out := make([]api.RunEventItem, 0)
	nextSeq := afterSeq
	for rows.Next() {
		var ev api.RunEventItem
		var payloadRaw string
		if err := rows.Scan(&ev.Seq, &ev.Kind, &payloadRaw, &ev.TS); err != nil {
			return nil, nextSeq, err
		}
		ev.Payload = map[string]interface{}{}
		_ = json.Unmarshal([]byte(payloadRaw), &ev.Payload)
		if ev.Seq > nextSeq {
			nextSeq = ev.Seq
		}
		out = append(out, ev)
	}
	return out, nextSeq, rows.Err()
}

// --- Native Events ---

func (s *Store) IngestNativeEvent(ctx context.Context, nodeID string, req api.NativeEventRequest) (api.NativeEventRecord, bool, int, error) {
	if strings.TrimSpace(req.EventID) == "" || strings.TrimSpace(req.Agent) == "" || strings.TrimSpace(req.EventKind) == "" {
		return api.NativeEventRecord{}, false, 0, &Error{Status: 400, Code: "BAD_REQUEST", Message: "event_id, agent, and event_kind are required"}
	}
	if !isValidAgent(strings.TrimSpace(req.Agent)) {
		return api.NativeEventRecord{}, false, 0, &Error{Status: 400, Code: "BAD_REQUEST", Message: "invalid agent"}
	}

	ts := formatUTC(s.now())
	id := NewID("nev_")
	res, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO native_events (
			id, node_id, event_id, agent, event_kind, native_session_id,
			workdir, title, summary, source, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, id, nodeID, req.EventID, req.Agent, req.EventKind, req.NativeSessionID,
		req.Workdir, req.Title, req.Summary, req.Source, ts, ts)
	if err != nil {
		return api.NativeEventRecord{}, false, 0, err
	}
	n, _ := res.RowsAffected()
	dedup := n == 0

	rec, err := s.getNativeEventByNodeAndEventID(ctx, nodeID, req.EventID)
	if err != nil {
		return api.NativeEventRecord{}, dedup, 0, err
	}
	openCnt, _ := s.CountOpenNativeInteractions(ctx)
	return rec, dedup, openCnt, nil
}

func (s *Store) getNativeEventByNodeAndEventID(ctx context.Context, nodeID, eventID string) (api.NativeEventRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, node_id, event_id, agent, event_kind, native_session_id, workdir, title, summary, source, ack_at, created_at, updated_at
		FROM native_events WHERE node_id = ? AND event_id = ?
	`, nodeID, eventID)
	return scanNativeEventRow(row)
}

func (s *Store) CountOpenNativeInteractions(ctx context.Context) (int, error) {
	var cnt int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM native_events WHERE event_kind = 'interaction_needed' AND ack_at IS NULL
	`).Scan(&cnt)
	return cnt, err
}

func (s *Store) ListNativeEvents(ctx context.Context, opt api.ListNativeEventsOptions) ([]api.NativeEventRecord, int, error) {
	limit := opt.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var conds []string
	var args []any
	if opt.NodeID != "" {
		conds = append(conds, "node_id = ?")
		args = append(args, opt.NodeID)
	}
	if opt.Agent != "" {
		conds = append(conds, "agent = ?")
		args = append(args, opt.Agent)
	}
	if opt.EventKind != "" {
		conds = append(conds, "event_kind = ?")
		args = append(args, opt.EventKind)
	}
	if opt.UnackedOnly {
		conds = append(conds, "ack_at IS NULL")
	}
	if opt.Query != "" {
		q := "%" + strings.ToLower(opt.Query) + "%"
		conds = append(conds, "(lower(title) LIKE ? OR lower(summary) LIKE ? OR lower(workdir) LIKE ?)")
		args = append(args, q, q, q)
	}

	sqlStr := `SELECT id, node_id, event_id, agent, event_kind, native_session_id, workdir, title, summary, source, ack_at, created_at, updated_at FROM native_events`
	if len(conds) > 0 {
		sqlStr += " WHERE " + strings.Join(conds, " AND ")
	}
	sqlStr += " ORDER BY created_at DESC LIMIT ?"
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, sqlStr, args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	out := make([]api.NativeEventRecord, 0)
	for rows.Next() {
		rec, err := scanNativeEventRow(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, rec)
	}
	openCnt, _ := s.CountOpenNativeInteractions(ctx)
	return out, openCnt, rows.Err()
}

func (s *Store) AckNativeEvent(ctx context.Context, id, scope string) (api.NativeEventRecord, int, int, error) {
	var nodeID, agent, nativeSID string
	err := s.db.QueryRowContext(ctx, `SELECT node_id, agent, native_session_id FROM native_events WHERE id = ?`, id).
		Scan(&nodeID, &agent, &nativeSID)
	if errors.Is(err, sql.ErrNoRows) {
		return api.NativeEventRecord{}, 0, 0, &Error{Status: 404, Code: "NOT_FOUND", Message: "native event not found"}
	}
	if err != nil {
		return api.NativeEventRecord{}, 0, 0, err
	}
	nowStr := formatUTC(s.now())
	var affected int64
	if scope == "session" && nativeSID != "" {
		res, err := s.db.ExecContext(ctx, `
			UPDATE native_events SET ack_at = COALESCE(ack_at, ?), updated_at = ?
			WHERE node_id = ? AND agent = ? AND native_session_id = ? AND ack_at IS NULL
		`, nowStr, nowStr, nodeID, agent, nativeSID)
		if err != nil {
			return api.NativeEventRecord{}, 0, 0, err
		}
		affected, _ = res.RowsAffected()
	} else {
		res, err := s.db.ExecContext(ctx, `
			UPDATE native_events SET ack_at = COALESCE(ack_at, ?), updated_at = ? WHERE id = ? AND ack_at IS NULL
		`, nowStr, nowStr, id)
		if err != nil {
			return api.NativeEventRecord{}, 0, 0, err
		}
		affected, _ = res.RowsAffected()
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT id, node_id, event_id, agent, event_kind, native_session_id, workdir, title, summary, source, ack_at, created_at, updated_at
		FROM native_events WHERE id = ?
	`, id)
	rec, err := scanNativeEventRow(row)
	if err != nil {
		return api.NativeEventRecord{}, int(affected), 0, err
	}
	openCnt, _ := s.CountOpenNativeInteractions(ctx)
	return rec, int(affected), openCnt, nil
}

func scanNativeEventRow(sc rowScanner) (api.NativeEventRecord, error) {
	var rec api.NativeEventRecord
	var ackAt sql.NullString
	if err := sc.Scan(
		&rec.ID, &rec.NodeID, &rec.EventID, &rec.Agent, &rec.EventKind,
		&rec.NativeSessionID, &rec.Workdir, &rec.Title, &rec.Summary,
		&rec.Source, &ackAt, &rec.CreatedAt, &rec.UpdatedAt,
	); err != nil {
		return api.NativeEventRecord{}, err
	}
	rec.NotifyStatus = "none"
	if ackAt.Valid && ackAt.String != "" {
		v := ackAt.String
		rec.AckAt = &v
	}
	return rec, nil
}

// PruneOldEvents trims run_events older than runEventRetention and native_events older than nativeEventRetention.
func (s *Store) PruneOldEvents(ctx context.Context, runEventRetention, nativeEventRetention time.Duration) error {
	if runEventRetention > 0 {
		cutoff := formatUTC(s.now().Add(-runEventRetention))
		if _, err := s.db.ExecContext(ctx, `DELETE FROM run_events WHERE created_at < ?`, cutoff); err != nil {
			return err
		}
	}
	if nativeEventRetention > 0 {
		cutoff := formatUTC(s.now().Add(-nativeEventRetention))
		if _, err := s.db.ExecContext(ctx, `DELETE FROM native_events WHERE created_at < ?`, cutoff); err != nil {
			return err
		}
	}
	return nil
}

// --- Helpers ---

func nonNilMap(m map[string]interface{}) map[string]interface{} {
	if m == nil {
		return map[string]interface{}{}
	}
	return m
}

func nonNilStringMap(m map[string]string) map[string]string {
	if m == nil {
		return map[string]string{}
	}
	return m
}

func truncateText(s string, maxChars int) string {
	r := []rune(s)
	if len(r) <= maxChars {
		return s
	}
	return string(r[:maxChars]) + "..."
}

func matchesLabelFilters(labels map[string]string, filters []string) bool {
	for _, f := range filters {
		k, v, hasEq := strings.Cut(f, "=")
		got, ok := labels[k]
		if !ok {
			return false
		}
		if hasEq && got != v {
			return false
		}
	}
	return true
}
