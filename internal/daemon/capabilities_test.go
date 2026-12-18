package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/coder/websocket"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
	"github.com/gray0128/agent-hub/internal/runner"
)

func testSliceContains(slice []string, target string) bool {
	for _, s := range slice {
		if s == target {
			return true
		}
	}
	return false
}

func TestNonBlockingHandshakeAndBoundedCapabilityRefresh(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell sleep probe test runs on unix")
	}

	tmpDir := t.TempDir()
	slowScript := filepath.Join(tmpDir, "slow-agy.sh")
	if err := os.WriteFile(slowScript, []byte("#!/bin/sh\nsleep 5\n"), 0o755); err != nil {
		t.Fatalf("write slow script: %v", err)
	}

	helloFrames := make(chan map[string]interface{}, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/claim") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"claimed_runs":[]}`))
			return
		}
		if r.URL.Path != "/ws/node" {
			http.NotFound(w, r)
			return
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()

		for {
			_, raw, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var frame map[string]interface{}
			if json.Unmarshal(raw, &frame) != nil {
				continue
			}
			if frame["type"] == "node.hello" {
				helloFrames <- frame
				welcome, _ := json.Marshal(map[string]interface{}{
					"type":                  "hub.welcome",
					"node_id":               "macmini",
					"heartbeat_interval_ms": 25000,
					"has_pending_runs":      false,
				})
				_ = c.Write(r.Context(), websocket.MessageText, welcome)
			}
		}
	}))
	defer srv.Close()

	cfg := &config.NodeConfig{
		NodeID:         "macmini",
		DisplayName:    "macmini",
		HubURL:         srv.URL,
		Token:          "ahub_nod_test",
		MaxConcurrency: 1,
		ProjectRoots:   []string{tmpDir},
		Agents: map[string]config.AgentConfig{
			"pi": {Enabled: true, Command: slowScript, DefaultModel: "carbon"},
		},
	}
	d := New(cfg, cfg.Token, "test-ver")
	d.catalogProbeTimeout = 150 * time.Millisecond
	d.workspaceScanFn = func(roots, skipDirs []string) []api.WorkspaceEntry {
		return []api.WorkspaceEntry{}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	go func() {
		_ = d.connectAndServe(ctx)
	}()

	start := time.Now()
	var first, second map[string]interface{}
	select {
	case first = <-helloFrames:
		if elapsed := time.Since(start); elapsed > 600*time.Millisecond {
			t.Fatalf("expected non-blocking initial handshake under 600ms, took %s", elapsed)
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("timed out waiting for initial node.hello")
	}

	firstAgents := first["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})
	firstPi := firstAgents["pi"].(map[string]interface{})
	if firstPi["catalog_status"] != "pending" {
		t.Fatalf("expected initial catalog_status=pending, got %v", firstPi["catalog_status"])
	}

	select {
	case second = <-helloFrames:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for bounded refreshed node.hello after CLI timeout")
	}

	secondAgents := second["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})
	secondPi := secondAgents["pi"].(map[string]interface{})
	if secondPi["catalog_status"] != "fallback" {
		t.Fatalf("expected fallback catalog_status after timed-out CLI probe, got %v", secondPi["catalog_status"])
	}
}

func TestAgyDefaultCapabilitiesFallback(t *testing.T) {
	defModel, defEffort := runner.ResolveConfiguredDefaults("agy", config.AgentConfig{})
	if defModel != "gemini-4-hydrogen" || defEffort != "high" {
		t.Fatalf("expected agy defaults (gemini-4-hydrogen, high), got (%q, %q)", defModel, defEffort)
	}

	explicitModel, explicitEffort := runner.ResolveConfiguredDefaults("agy", config.AgentConfig{DefaultModel: "carbon"})
	if explicitModel != "gemini-4-carbon" || explicitEffort != "high" {
		t.Fatalf("expected explicit agy defaults (gemini-4-carbon, high), got (%q, %q)", explicitModel, explicitEffort)
	}

	fallback := runner.FallbackModelsForAgent("agy", "")
	if len(fallback) == 0 || fallback[0].ID != "gemini-4-hydrogen" {
		t.Fatalf("expected first fallback agy model gemini-4-hydrogen, got %+v", fallback)
	}
}

func TestCapabilitySanitization(t *testing.T) {
	allowedEfforts := map[string]bool{
		"off": true, "minimal": true, "low": true, "medium": true,
		"high": true, "xhigh": true, "max": true, "ultra": true, "auto": true,
	}

	// 1. SanitizeModelCapabilities caps >500 models, filters unknown efforts, and bounds UTF-16 lengths.
	models := make([]api.ModelCapability, 0, 520)
	models = append(models, api.ModelCapability{
		ID:      "prov/" + strings.Repeat("m", 180),
		Label:   strings.Repeat("L", 200),
		Efforts: []string{"low", "turbo", "SUPER_MAX", "", "high", "ultra", "warp"},
	})
	models = append(models, api.ModelCapability{
		ID:      "prov/only-unknown",
		Label:   strings.Repeat("😀", 100),
		Efforts: []string{"warp", "ludicrous"},
	})
	for i := 0; i < 518; i++ {
		models = append(models, api.ModelCapability{
			ID:    fmt.Sprintf("prov/model-%04d", i),
			Label: fmt.Sprintf("Model %04d", i),
		})
	}
	sanitizedList := runner.SanitizeModelCapabilities(models)
	if len(sanitizedList) != 500 {
		t.Fatalf("expected models capped at 500, got %d", len(sanitizedList))
	}
	if len(utf16.Encode([]rune(sanitizedList[0].ID))) > 128 {
		t.Fatalf("expected model id <= 128 UTF-16 units")
	}
	if len(utf16.Encode([]rune(sanitizedList[0].Label))) > 160 {
		t.Fatalf("expected model label <= 160 UTF-16 units")
	}
	if strings.Join(sanitizedList[0].Efforts, ",") != "low,high,ultra" {
		t.Fatalf("expected unknown efforts filtered to [low high ultra], got %v", sanitizedList[0].Efforts)
	}
	if len(utf16.Encode([]rune(sanitizedList[1].Label))) > 160 {
		t.Fatalf("expected emoji label <= 160 UTF-16 units")
	}

	// 3. probeCapabilities itself sanitizes cached entries and configured defaults before sending upward.
	d := New(&config.NodeConfig{
		NodeID:         "macmini",
		HubURL:         "https://ahub.bobocai.win",
		MaxConcurrency: 1,
		Agents: map[string]config.AgentConfig{
			"codex": {Enabled: true, Command: "sh", DefaultModel: strings.Repeat("a", 150) + "@invalid_effort"},
		},
	}, "tok", "test")
	tooMany := make([]api.ModelCapability, 0, 505)
	for i := 0; i < 505; i++ {
		tooMany = append(tooMany, api.ModelCapability{
			ID:            fmt.Sprintf("m-%04d-%s", i, strings.Repeat("z", 140)),
			Label:         strings.Repeat("b", 200),
			Efforts:       []string{"medium", "not_real", ""},
			DefaultEffort: "not_real",
		})
	}
	d.cachedAgentCaps["codex"] = api.AgentCapability{
		Enabled:       true,
		Available:     true,
		DefaultModel:  strings.Repeat("q", 150),
		DefaultEffort: "bogus_effort",
		CatalogStatus: "corrupted_status",
		Models:        tooMany,
	}
	caps := d.probeCapabilities()
	agents := caps["agents"].(map[string]api.AgentCapability)
	sanitized := agents["codex"]
	if len(sanitized.Models) != 500 {
		t.Fatalf("expected probeCapabilities models <= 500, got %d", len(sanitized.Models))
	}
	if len(utf16.Encode([]rune(sanitized.DefaultModel))) > 128 {
		t.Fatalf("expected probeCapabilities default_model <= 128, got %d", len(sanitized.DefaultModel))
	}
	if sanitized.DefaultEffort != "" && !allowedEfforts[sanitized.DefaultEffort] {
		t.Fatalf("expected probeCapabilities default_effort sanitized, got %q", sanitized.DefaultEffort)
	}
	if sanitized.CatalogStatus != "pending" && sanitized.CatalogStatus != "ready" && sanitized.CatalogStatus != "fallback" {
		t.Fatalf("expected valid catalog_status, got %q", sanitized.CatalogStatus)
	}
	for i, m := range sanitized.Models {
		if len(utf16.Encode([]rune(m.ID))) < 1 || len(utf16.Encode([]rune(m.ID))) > 128 {
			t.Fatalf("model[%d] invalid id length %d", i, len(m.ID))
		}
		if len(utf16.Encode([]rune(m.Label))) > 160 {
			t.Fatalf("model[%d] invalid label length %d", i, len(m.Label))
		}
		for _, eff := range m.Efforts {
			if !allowedEfforts[eff] {
				t.Fatalf("model[%d] retained invalid effort %q", i, eff)
			}
		}
		if m.DefaultEffort != "" && !allowedEfforts[m.DefaultEffort] {
			t.Fatalf("model[%d] retained invalid default_effort %q", i, m.DefaultEffort)
		}
	}
}

func TestHandshakeFailureInvalidatesCachedCapabilities(t *testing.T) {
	var attempts atomic.Int32
	attempt2Hello := make(chan map[string]interface{}, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/claim") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"claimed_runs":[]}`))
			return
		}
		if r.URL.Path != "/ws/node" {
			http.NotFound(w, r)
			return
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()

		_, raw, err := c.Read(r.Context())
		if err != nil {
			return
		}
		var frame map[string]interface{}
		if err := json.Unmarshal(raw, &frame); err != nil {
			return
		}

		n := attempts.Add(1)
		if n == 1 {
			// Simulate Worker rejecting node.hello due to invalid cached capabilities (closes before hub.welcome).
			_ = c.Close(websocket.StatusPolicyViolation, "invalid capabilities")
			return
		}

		select {
		case attempt2Hello <- frame:
		default:
		}
		welcome, _ := json.Marshal(map[string]interface{}{
			"type":                  "hub.welcome",
			"node_id":               "macmini",
			"heartbeat_interval_ms": 25000,
			"has_pending_runs":      false,
		})
		_ = c.Write(r.Context(), websocket.MessageText, welcome)
		// Keep open until client closes.
		_, _, _ = c.Read(r.Context())
	}))
	defer srv.Close()

	d := New(&config.NodeConfig{
		NodeID:         "macmini",
		HubURL:         srv.URL,
		MaxConcurrency: 1,
		Agents: map[string]config.AgentConfig{
			"codex": {Enabled: true, Command: "sh"},
		},
	}, "ahub_nod_test", "0.3.1")
	d.handshakeTimeout = time.Second
	d.workspaceScanFn = func(roots, skipDirs []string) []api.WorkspaceEntry {
		return []api.WorkspaceEntry{}
	}
	// Seed cachedAgentCaps as if a previous probe cached a rejected catalog.
	d.cachedAgentCaps["codex"] = api.AgentCapability{
		Enabled:       true,
		Available:     true,
		DefaultModel:  "gpt-5",
		CatalogStatus: "ready",
		Models: []api.ModelCapability{
			{ID: "gpt-5", Label: "GPT-5", Efforts: []string{"high"}},
		},
	}
	d.cachedCapsAt = time.Now()

	// Attempt 1 fails handshake -> must clear cachedAgentCaps.
	err := d.connectAndServe(context.Background())
	if err == nil {
		t.Fatal("expected attempt 1 handshake to fail")
	}
	d.mu.Lock()
	cachedLen := len(d.cachedAgentCaps)
	cachedAtZero := d.cachedCapsAt.IsZero()
	d.mu.Unlock()
	if cachedLen != 0 || !cachedAtZero {
		t.Fatalf("expected cachedAgentCaps cleared after handshake failure, got len=%d cachedAtZero=%v", cachedLen, cachedAtZero)
	}

	// Attempt 2 must downgrade to basic capabilities (catalog_status=pending, empty models) and succeed.
	ctx2, cancel2 := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel2()
	done2 := make(chan error, 1)
	go func() {
		done2 <- d.connectAndServe(ctx2)
	}()

	var second map[string]interface{}
	select {
	case second = <-attempt2Hello:
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("timed out waiting for attempt 2 node.hello")
	}
	cancel2()
	<-done2

	agents := second["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})
	codex := agents["codex"].(map[string]interface{})
	if codex["catalog_status"] != "pending" {
		t.Fatalf("expected retry to downgrade to catalog_status=pending, got %v", codex["catalog_status"])
	}
	if models, ok := codex["models"].([]interface{}); ok && len(models) != 0 {
		t.Fatalf("expected retry to downgrade to empty models, got %v", models)
	}
}

func TestDaemonProbesACPCapabilityAndCleansOrphanResultDirsOnStartup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script test runs on unix")
	}

	tmpDir := t.TempDir()
	// Create one stale orphan ahub-result-* dir (2h old) and one fresh dir (now) + one unrelated dir.
	staleOrphan := filepath.Join(tmpDir, "ahub-result-stale001")
	freshOrphan := filepath.Join(tmpDir, "ahub-result-fresh001")
	otherDir := filepath.Join(tmpDir, "unrelated-dir")
	for _, p := range []string{staleOrphan, freshOrphan, otherDir} {
		if err := os.MkdirAll(p, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	oldTime := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(staleOrphan, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	// Minimal POSIX mock ACP server supporting initialize.
	acpBin := filepath.Join(tmpDir, "fake-acp.sh")
	acpScript := `#!/usr/bin/env bash
while IFS= read -r line; do
  if [[ "$line" == *'"method":"initialize"'* ]]; then
    printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"FakeACP","version":"1.0.0"},"agentCapabilities":{"loadSession":true},"models":{"currentModelId":"fake/model-1","availableModels":[{"id":"fake/model-1","name":"Fake Model 1"}]}}}\n'
    exit 0
  fi
done
`
	if err := os.WriteFile(acpBin, []byte(acpScript), 0o755); err != nil {
		t.Fatal(err)
	}

	helloFrames := make(chan map[string]interface{}, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/claim") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"claimed_runs":[]}`))
			return
		}
		if r.URL.Path != "/ws/node" {
			http.NotFound(w, r)
			return
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()

		for {
			_, raw, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var frame map[string]interface{}
			if json.Unmarshal(raw, &frame) != nil {
				continue
			}
			if frame["type"] == "node.hello" {
				helloFrames <- frame
				welcome, _ := json.Marshal(map[string]interface{}{
					"type":                  "hub.welcome",
					"node_id":               "macmini",
					"heartbeat_interval_ms": 25000,
					"has_pending_runs":      false,
				})
				_ = c.Write(r.Context(), websocket.MessageText, welcome)
			}
		}
	}))
	defer srv.Close()

	cfg := &config.NodeConfig{
		NodeID:         "macmini",
		DisplayName:    "macmini",
		HubURL:         srv.URL,
		Token:          "ahub_nod_acp_test",
		MaxConcurrency: 2,
		ProjectRoots:   []string{tmpDir},
		Agents: map[string]config.AgentConfig{
			"acp_pilot": {Enabled: true, Protocol: config.AgentProtocolACP, Command: acpBin},
		},
	}
	d := New(cfg, cfg.Token, "0.4.0")
	d.catalogProbeTimeout = 2 * time.Second
	d.orphanResultTempDir = tmpDir
	d.orphanResultMaxAge = 1 * time.Hour
	d.workspaceScanFn = func(roots, skipDirs []string) []api.WorkspaceEntry {
		return []api.WorkspaceEntry{}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- d.Run(ctx)
	}()

	var first, second map[string]interface{}
	select {
	case first = <-helloFrames:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial node.hello")
	}
	select {
	case second = <-helloFrames:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for refreshed ACP node.hello")
	}
	cancel()
	<-doneCh

	// Verify startup orphan sweep deleted stale dir and kept fresh/unrelated dirs.
	if _, err := os.Stat(staleOrphan); !os.IsNotExist(err) {
		t.Fatalf("expected stale orphan dir %s removed on daemon startup", staleOrphan)
	}
	if _, err := os.Stat(freshOrphan); err != nil {
		t.Fatalf("expected fresh dir %s preserved, err=%v", freshOrphan, err)
	}
	if _, err := os.Stat(otherDir); err != nil {
		t.Fatalf("expected unrelated dir %s preserved, err=%v", otherDir, err)
	}

	firstCap := first["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})["acp_pilot"].(map[string]interface{})
	if firstCap["protocol"] != "acp" || firstCap["catalog_status"] != "pending" {
		t.Fatalf("unexpected initial ACP capability: %+v", firstCap)
	}
	secondCap := second["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})["acp_pilot"].(map[string]interface{})
	if secondCap["protocol"] != "acp" || secondCap["available"] != true || secondCap["catalog_status"] != "ready" {
		t.Fatalf("unexpected refreshed ACP capability: %+v", secondCap)
	}
	if secondCap["default_model"] != "fake/model-1" {
		t.Fatalf("expected ACP default_model fake/model-1, got %v", secondCap["default_model"])
	}
}

func TestStaticFallbackCLIAgentDoesNotTriggerGlobalReprobeStorm(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script test runs on unix")
	}

	tmpDir := t.TempDir()
	agyCountFile := filepath.Join(tmpDir, "agy-probes.log")
	agyBin := filepath.Join(tmpDir, "fake-agy.sh")
	agyScript := `#!/usr/bin/env bash
printf 'probe\n' >> "` + agyCountFile + `"
while IFS= read -r line; do
  if [[ "$line" == *'"method":"initialize"'* ]]; then
    printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"Antigravity","version":"1.0.0"},"models":{"currentModelId":"gemini-4-hydrogen","availableModels":[{"id":"gemini-4-hydrogen","name":"Gemini 4 Hydrogen"}]}}}\n'
    exit 0
  fi
done
`
	if err := os.WriteFile(agyBin, []byte(agyScript), 0o755); err != nil {
		t.Fatal(err)
	}
	codexBin := filepath.Join(tmpDir, "fake-codex.sh")
	if err := os.WriteFile(codexBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	helloFrames := make(chan map[string]interface{}, 16)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/claim") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"claimed_runs":[]}`))
			return
		}
		if r.URL.Path != "/ws/node" {
			http.NotFound(w, r)
			return
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()

		for {
			_, raw, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var frame map[string]interface{}
			if json.Unmarshal(raw, &frame) != nil {
				continue
			}
			if frame["type"] == "node.hello" {
				select {
				case helloFrames <- frame:
				default:
				}
				welcome, _ := json.Marshal(map[string]interface{}{
					"type":                  "hub.welcome",
					"node_id":               "macmini",
					"heartbeat_interval_ms": 25000,
					"has_pending_runs":      false,
				})
				_ = c.Write(r.Context(), websocket.MessageText, welcome)
			}
		}
	}))
	defer srv.Close()

	cfg := &config.NodeConfig{
		NodeID:         "macmini",
		DisplayName:    "macmini",
		HubURL:         srv.URL,
		Token:          "ahub_nod_test",
		MaxConcurrency: 2,
		ProjectRoots:   []string{tmpDir},
		Agents: map[string]config.AgentConfig{
			"agy":   {Enabled: true, Protocol: config.AgentProtocolACP, Command: agyBin},
			"codex": {Enabled: true, Command: codexBin},
		},
	}
	d := New(cfg, cfg.Token, "test-ver")
	d.catalogProbeTimeout = 2 * time.Second
	d.catalogCacheTTL = 5 * time.Second
	d.catalogFallbackRetry = 40 * time.Millisecond
	d.workspaceScanFn = func(roots, skipDirs []string) []api.WorkspaceEntry {
		return []api.WorkspaceEntry{}
	}
	var countMu sync.Mutex
	probeCounts := map[string]int{}
	d.probeAgentFn = func(ctx context.Context, name string, agentCfg config.AgentConfig) (api.AgentCapability, error) {
		countMu.Lock()
		probeCounts[name]++
		countMu.Unlock()
		return runner.DriverFor(name, agentCfg).Probe(ctx, agentCfg)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- d.Run(ctx)
	}()

	// Wait for initial pending node.hello and first refreshed node.hello.
	select {
	case <-helloFrames:
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("timed out waiting for initial node.hello")
	}
	var refreshed map[string]interface{}
	select {
	case refreshed = <-helloFrames:
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("timed out waiting for refreshed node.hello")
	}

	// Let >6 fallback retry intervals elapse while still well inside catalogCacheTTL (5s).
	time.Sleep(280 * time.Millisecond)
	cancel()
	<-doneCh

	agents := refreshed["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})
	codexCap := agents["codex"].(map[string]interface{})
	agyCap := agents["agy"].(map[string]interface{})
	if codexCap["catalog_status"] != "fallback" {
		t.Fatalf("expected codex static catalog_status=fallback, got %v", codexCap["catalog_status"])
	}
	if agyCap["catalog_status"] != "ready" {
		t.Fatalf("expected agy catalog_status=ready, got %v", agyCap["catalog_status"])
	}

	countMu.Lock()
	gotAgyCount := probeCounts["agy"]
	gotCodexCount := probeCounts["codex"]
	countMu.Unlock()
	if gotAgyCount != 1 || gotCodexCount != 1 {
		t.Fatalf("expected exactly 1 probe each for agy and codex, got agy=%d codex=%d", gotAgyCount, gotCodexCount)
	}

	rawCount, err := os.ReadFile(agyCountFile)
	if err != nil {
		t.Fatalf("read agy probe counter: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(rawCount)), "\n")
	if len(lines) != 1 {
		t.Fatalf("expected agy to be probed exactly once despite codex static fallback, got %d probes", len(lines))
	}
}

func TestTransientFailureIsolatesRetryAndBacksOffPerAgent(t *testing.T) {
	// Verify deterministic backoff schedule progression and cap.
	wantSchedule := []time.Duration{
		1 * time.Minute,
		2 * time.Minute,
		4 * time.Minute,
		8 * time.Minute,
		16 * time.Minute,
		30 * time.Minute,
		30 * time.Minute,
	}
	for i, want := range wantSchedule {
		if got := computeCatalogBackoff(1*time.Minute, 30*time.Minute, i+1); got != want {
			t.Fatalf("computeCatalogBackoff(1m, 30m, %d) = %s, want %s", i+1, got, want)
		}
	}

	helloFrames := make(chan map[string]interface{}, 16)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/claim") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"claimed_runs":[]}`))
			return
		}
		if r.URL.Path != "/ws/node" {
			http.NotFound(w, r)
			return
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()

		for {
			_, raw, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var frame map[string]interface{}
			if json.Unmarshal(raw, &frame) != nil {
				continue
			}
			if frame["type"] == "node.hello" {
				select {
				case helloFrames <- frame:
				default:
				}
				welcome, _ := json.Marshal(map[string]interface{}{
					"type":                  "hub.welcome",
					"node_id":               "macmini",
					"heartbeat_interval_ms": 25000,
					"has_pending_runs":      false,
				})
				_ = c.Write(r.Context(), websocket.MessageText, welcome)
			}
		}
	}))
	defer srv.Close()

	cfg := &config.NodeConfig{
		NodeID:         "macmini",
		DisplayName:    "macmini",
		HubURL:         srv.URL,
		Token:          "ahub_nod_test",
		MaxConcurrency: 2,
		Agents: map[string]config.AgentConfig{
			"agy":         {Enabled: true, Protocol: config.AgentProtocolACP, Command: "agy"},
			"agy-desktop": {Enabled: true, Protocol: config.AgentProtocolACP, Command: "ahub"},
			"pi":          {Enabled: true, Protocol: config.AgentProtocolCLI, Command: "pi"},
		},
	}

	d := New(cfg, cfg.Token, "test-ver")
	d.catalogProbeTimeout = 1 * time.Second
	d.catalogCacheTTL = 5 * time.Second
	d.catalogFallbackRetry = 30 * time.Millisecond
	d.workspaceScanFn = func(_, _ []string) []api.WorkspaceEntry { return []api.WorkspaceEntry{} }
	d.lookupAgentAvailableFn = func(string, config.AgentConfig) bool { return true }

	var mu sync.Mutex
	counts := map[string]int{}
	var desktopAttemptTimes []time.Time
	d.probeAgentFn = func(_ context.Context, name string, agentCfg config.AgentConfig) (api.AgentCapability, error) {
		mu.Lock()
		counts[name]++
		attempt := counts[name]
		if name == "agy-desktop" {
			desktopAttemptTimes = append(desktopAttemptTimes, time.Now())
		}
		mu.Unlock()

		switch name {
		case "agy":
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      config.AgentProtocolACP,
				DefaultModel:  "gemini-4-live-hydrogen",
				DefaultEffort: "high",
				CatalogStatus: "ready",
				Models: []api.ModelCapability{
					{ID: "gemini-4-live-hydrogen", Label: "Gemini 4 Live Hydrogen", Efforts: []string{"low", "high"}, DefaultEffort: "high"},
				},
			}, nil
		case "pi":
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      config.AgentProtocolCLI,
				DefaultModel:  "openai/gpt-5",
				CatalogStatus: "ready",
				Models: []api.ModelCapability{
					{ID: "openai/gpt-5", Label: "GPT-5", Efforts: []string{"medium"}, DefaultEffort: "medium"},
				},
			}, nil
		case "agy-desktop":
			if attempt <= 3 {
				return api.AgentCapability{
					Enabled:       true,
					Available:     false,
					Protocol:      config.AgentProtocolACP,
					CatalogStatus: "fallback",
					Models:        []api.ModelCapability{},
				}, errors.New("sidecar unreachable")
			}
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      config.AgentProtocolACP,
				DefaultModel:  "gemini-4-hydrogen",
				DefaultEffort: "high",
				CatalogStatus: "ready",
				Models:        runner.FallbackModelsForAgent("agy", config.DefaultAgyModel),
			}, nil
		default:
			return api.AgentCapability{Enabled: agentCfg.Enabled}, nil
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- d.Run(ctx)
	}()

	var frames []map[string]interface{}
	recovered := false
	deadline := time.After(2 * time.Second)
	for !recovered {
		select {
		case f := <-helloFrames:
			frames = append(frames, f)
			agents := f["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})
			desk := agents["agy-desktop"].(map[string]interface{})
			if desk["available"] == true && desk["catalog_status"] == "ready" {
				recovered = true
			}
		case <-deadline:
			t.Fatalf("timed out waiting for agy-desktop recovery; received %d hello frames", len(frames))
		}
	}
	// Let one more retry window pass after recovery to confirm healthy entries stay quiet.
	time.Sleep(80 * time.Millisecond)
	cancel()
	<-doneCh

	mu.Lock()
	agyCount := counts["agy"]
	piCount := counts["pi"]
	deskCount := counts["agy-desktop"]
	times := append([]time.Time(nil), desktopAttemptTimes...)
	mu.Unlock()

	if agyCount != 1 || piCount != 1 {
		t.Fatalf("expected healthy agy and pi to be probed once while agy-desktop retried, got agy=%d pi=%d", agyCount, piCount)
	}
	if deskCount != 4 {
		t.Fatalf("expected 4 agy-desktop probe attempts (3 failures + 1 recovery), got %d", deskCount)
	}
	// Exponential backoff: 30ms + 60ms + 120ms = 210ms total span (vs 90ms linear).
	// Assert lower bounds rather than comparing two wall-clock gaps so CPU contention cannot flake.
	totalSpan := times[3].Sub(times[0])
	if totalSpan < 160*time.Millisecond {
		t.Fatalf("expected exponential backoff across 3 failures (~210ms), got total span %s", totalSpan)
	}
	gap3 := times[3].Sub(times[2])
	if gap3 < 2*d.catalogFallbackRetry {
		t.Fatalf("expected third retry interval (%s) >= 2x base retry (%s)", gap3, 2*d.catalogFallbackRetry)
	}
	d.mu.Lock()
	recoveredFailures := d.cachedAgentMeta["agy-desktop"].failureCount
	d.mu.Unlock()
	if recoveredFailures != 0 {
		t.Fatalf("expected failureCount reset to 0 after recovery, got %d", recoveredFailures)
	}
	// Expect 3 hello frames total: initial pending, first post-probe snapshot (agy-desktop fallback), and single recovery refresh.
	if len(frames) != 3 {
		t.Fatalf("expected 3 node.hello frames (pending + initial probe + single recovery), got %d", len(frames))
	}
	lastAgents := frames[len(frames)-1]["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})
	lastDesk := lastAgents["agy-desktop"].(map[string]interface{})
	rawModels, _ := lastDesk["models"].([]interface{})
	foundLive := false
	for _, item := range rawModels {
		if m, ok := item.(map[string]interface{}); ok && m["id"] == "gemini-4-live-hydrogen" {
			foundLive = true
			break
		}
	}
	if !foundLive {
		t.Fatalf("expected recovered agy-desktop to inherit agy live model catalog, got %+v", rawModels)
	}
}

func TestAgyAndAgyDesktopProbesAreSerializedAndShareLiveCatalog(t *testing.T) {
	cfg := &config.NodeConfig{
		NodeID:         "macmini",
		HubURL:         "https://example.invalid",
		MaxConcurrency: 2,
		Agents: map[string]config.AgentConfig{
			"agy": {
				Enabled:  true,
				Protocol: config.AgentProtocolACP,
				Command:  "/Users/demo/.local/bin/agy",
			},
			"agy-desktop": {
				Enabled:      true,
				Protocol:     config.AgentProtocolACP,
				Command:      "/Users/demo/.local/bin/ahub",
				DefaultModel: "gemini-4-hydrogen@high",
				Models:       []string{"custom-desktop-model"},
			},
			"agy-alt": {
				Enabled:  true,
				Protocol: config.AgentProtocolACP,
				Command:  "/usr/local/bin/agy",
			},
			"pi": {
				Enabled:  true,
				Protocol: config.AgentProtocolCLI,
				Command:  "pi",
			},
		},
	}

	d := New(cfg, "tok", "test-ver")
	d.lookupAgentAvailableFn = func(string, config.AgentConfig) bool { return true }

	var agyGroupInFlight atomic.Int32
	var agyGroupMax atomic.Int32
	var orderMu sync.Mutex
	var agyGroupOrder []string

	d.probeAgentFn = func(_ context.Context, name string, _ config.AgentConfig) (api.AgentCapability, error) {
		if name == "agy" || name == "agy-desktop" || name == "agy-alt" {
			cur := agyGroupInFlight.Add(1)
			for {
				prev := agyGroupMax.Load()
				if cur <= prev || agyGroupMax.CompareAndSwap(prev, cur) {
					break
				}
			}
			orderMu.Lock()
			agyGroupOrder = append(agyGroupOrder, name)
			orderMu.Unlock()
			time.Sleep(40 * time.Millisecond)
			agyGroupInFlight.Add(-1)
		}

		switch name {
		case "agy":
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      config.AgentProtocolACP,
				DefaultModel:  "gemini-4-live-hydrogen",
				DefaultEffort: "high",
				CatalogStatus: "ready",
				Models: []api.ModelCapability{
					{ID: "gemini-4-live-hydrogen", Label: "Gemini 4 Live Hydrogen", Efforts: []string{"low", "medium", "high", "xhigh"}, DefaultEffort: "high"},
					{ID: "gemini-4-live-neon", Label: "Gemini 4 Live Neon", Efforts: []string{"low", "high"}, DefaultEffort: "high"},
				},
			}, nil
		case "agy-desktop":
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      config.AgentProtocolACP,
				DefaultModel:  "gemini-4-hydrogen",
				DefaultEffort: "high",
				CatalogStatus: "ready",
				Models:        runner.FallbackModelsForAgent("agy", config.DefaultAgyModel),
			}, nil
		case "agy-alt":
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      config.AgentProtocolACP,
				CatalogStatus: "ready",
				Models:        []api.ModelCapability{{ID: "alt-model", Label: "Alt"}},
			}, nil
		default:
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      config.AgentProtocolCLI,
				CatalogStatus: "ready",
				Models:        []api.ModelCapability{{ID: "pi/model", Label: "Pi"}},
			}, nil
		}
	}

	_ = d.refreshModelCatalogsOnce(context.Background())

	if gotMax := agyGroupMax.Load(); gotMax != 1 {
		t.Fatalf("expected max concurrency across agy provider group == 1, got %d", gotMax)
	}
	if len(agyGroupOrder) != 3 || agyGroupOrder[0] != "agy" || agyGroupOrder[1] != "agy-desktop" || agyGroupOrder[2] != "agy-alt" {
		t.Fatalf("expected deterministic agy group order [agy agy-desktop agy-alt], got %v", agyGroupOrder)
	}

	caps := d.probeCapabilities()["agents"].(map[string]api.AgentCapability)
	desk := caps["agy-desktop"]
	if !desk.Available || desk.CatalogStatus != "ready" || desk.DefaultModel != "gemini-4-hydrogen" || desk.DefaultEffort != "high" {
		t.Fatalf("unexpected agy-desktop capability metadata: %+v", desk)
	}
	gotIDs := make(map[string]bool, len(desk.Models))
	for _, m := range desk.Models {
		gotIDs[m.ID] = true
	}
	for _, wantID := range []string{"gemini-4-live-hydrogen", "gemini-4-live-neon", "custom-desktop-model"} {
		if !gotIDs[wantID] {
			t.Fatalf("expected agy-desktop models to contain %q, got %+v", wantID, desk.Models)
		}
	}
}

func TestReconnectsDoNotStampedeOrAbortInFlightCatalogProbes(t *testing.T) {
	t.Run("multiple_reconnects_within_ttl_probe_once", func(t *testing.T) {
		var connCount atomic.Int32
		type helloEvent struct {
			connNum int32
			frame   map[string]interface{}
		}
		helloCh := make(chan helloEvent, 16)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/claim") {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true,"claimed_runs":[]}`))
				return
			}
			if r.URL.Path != "/ws/node" {
				http.NotFound(w, r)
				return
			}
			c, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer c.CloseNow()
			num := connCount.Add(1)

			hellosOnConn := 0
			for {
				_, raw, err := c.Read(r.Context())
				if err != nil {
					return
				}
				var frame map[string]interface{}
				if json.Unmarshal(raw, &frame) != nil {
					continue
				}
				if frame["type"] == "node.hello" {
					hellosOnConn++
					helloCh <- helloEvent{connNum: num, frame: frame}
					welcome, _ := json.Marshal(map[string]interface{}{
						"type":                  "hub.welcome",
						"node_id":               "macmini",
						"heartbeat_interval_ms": 25000,
						"has_pending_runs":      false,
					})
					_ = c.Write(r.Context(), websocket.MessageText, welcome)
					// Force disconnect after initial refresh on conn 1, and immediately after hello on conn 2.
					if (num == 1 && hellosOnConn == 2) || (num == 2 && hellosOnConn == 1) {
						_ = c.Close(websocket.StatusGoingAway, "simulated restart")
						return
					}
				}
			}
		}))
		defer srv.Close()

		cfg := &config.NodeConfig{
			NodeID:         "macmini",
			HubURL:         srv.URL,
			Token:          "tok",
			MaxConcurrency: 1,
			Agents: map[string]config.AgentConfig{
				"agy": {Enabled: true, Protocol: config.AgentProtocolACP, Command: "agy"},
			},
		}
		d := New(cfg, cfg.Token, "test-ver")
		d.catalogCacheTTL = 5 * time.Second
		d.catalogFallbackRetry = 50 * time.Millisecond
		d.reconnectBaseBackoff = 15 * time.Millisecond
		d.reconnectJitterDisabled = true
		d.workspaceScanFn = func(_, _ []string) []api.WorkspaceEntry { return []api.WorkspaceEntry{} }
		d.lookupAgentAvailableFn = func(string, config.AgentConfig) bool { return true }

		var probes atomic.Int32
		d.probeAgentFn = func(_ context.Context, _ string, _ config.AgentConfig) (api.AgentCapability, error) {
			probes.Add(1)
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      config.AgentProtocolACP,
				DefaultModel:  "gemini-4-hydrogen",
				CatalogStatus: "ready",
				Models:        []api.ModelCapability{{ID: "gemini-4-hydrogen", Label: "Hydrogen"}},
			}, nil
		}

		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		doneCh := make(chan error, 1)
		go func() {
			doneCh <- d.Run(ctx)
		}()

		var conn2Hello, conn3Hello map[string]interface{}
		deadline := time.After(2 * time.Second)
		for conn3Hello == nil {
			select {
			case ev := <-helloCh:
				if ev.connNum == 2 && conn2Hello == nil {
					conn2Hello = ev.frame
				}
				if ev.connNum == 3 && conn3Hello == nil {
					conn3Hello = ev.frame
				}
			case <-deadline:
				t.Fatalf("timed out waiting for 3 WS sessions (connCount=%d)", connCount.Load())
			}
		}
		time.Sleep(60 * time.Millisecond)
		cancel()
		<-doneCh

		if got := probes.Load(); got != 1 {
			t.Fatalf("expected 1 total probe across 3 WS reconnects within TTL, got %d", got)
		}
		for idx, frame := range []map[string]interface{}{conn2Hello, conn3Hello} {
			agyCap := frame["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})["agy"].(map[string]interface{})
			if agyCap["catalog_status"] != "ready" {
				t.Fatalf("expected reconnect #%d node.hello to preserve cached ready capability, got %+v", idx+2, agyCap)
			}
		}
	})

	t.Run("disconnect_mid_probe_does_not_abort_inflight_probe", func(t *testing.T) {
		var connCount atomic.Int32
		probeStarted := make(chan struct{}, 1)
		releaseProbe := make(chan struct{})
		probeCtxErrCh := make(chan error, 1)
		conn2Refreshed := make(chan map[string]interface{}, 2)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/claim") {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true,"claimed_runs":[]}`))
				return
			}
			if r.URL.Path != "/ws/node" {
				http.NotFound(w, r)
				return
			}
			c, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer c.CloseNow()
			num := connCount.Add(1)

			for {
				_, raw, err := c.Read(r.Context())
				if err != nil {
					return
				}
				var frame map[string]interface{}
				if json.Unmarshal(raw, &frame) != nil {
					continue
				}
				if frame["type"] == "node.hello" {
					welcome, _ := json.Marshal(map[string]interface{}{
						"type":                  "hub.welcome",
						"node_id":               "macmini",
						"heartbeat_interval_ms": 25000,
						"has_pending_runs":      false,
					})
					_ = c.Write(r.Context(), websocket.MessageText, welcome)
					if num == 1 {
						// Drop WS #1 immediately once the probe is in flight.
						go func() {
							select {
							case <-probeStarted:
								_ = c.Close(websocket.StatusGoingAway, "drop mid-probe")
							case <-r.Context().Done():
							}
						}()
					} else if num >= 2 {
						agyCap := frame["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})["agy"].(map[string]interface{})
						if agyCap["catalog_status"] == "ready" {
							select {
							case conn2Refreshed <- frame:
							default:
							}
						}
					}
				}
			}
		}))
		defer srv.Close()

		cfg := &config.NodeConfig{
			NodeID:         "macmini",
			HubURL:         srv.URL,
			Token:          "tok",
			MaxConcurrency: 1,
			Agents: map[string]config.AgentConfig{
				"agy": {Enabled: true, Protocol: config.AgentProtocolACP, Command: "agy"},
			},
		}
		d := New(cfg, cfg.Token, "test-ver")
		d.catalogCacheTTL = 5 * time.Second
		d.catalogProbeTimeout = 3 * time.Second
		d.reconnectBaseBackoff = 15 * time.Millisecond
		d.reconnectJitterDisabled = true
		d.workspaceScanFn = func(_, _ []string) []api.WorkspaceEntry { return []api.WorkspaceEntry{} }
		d.lookupAgentAvailableFn = func(string, config.AgentConfig) bool { return true }

		var probes atomic.Int32
		d.probeAgentFn = func(probeCtx context.Context, _ string, _ config.AgentConfig) (api.AgentCapability, error) {
			probes.Add(1)
			select {
			case probeStarted <- struct{}{}:
			default:
			}
			select {
			case <-releaseProbe:
			case <-probeCtx.Done():
			}
			select {
			case probeCtxErrCh <- probeCtx.Err():
			default:
			}
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      config.AgentProtocolACP,
				DefaultModel:  "gemini-4-hydrogen",
				CatalogStatus: "ready",
				Models:        []api.ModelCapability{{ID: "gemini-4-hydrogen", Label: "Hydrogen"}},
			}, probeCtx.Err()
		}

		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		doneCh := make(chan error, 1)
		go func() {
			doneCh <- d.Run(ctx)
		}()

		// Wait until WS #2 has connected while probe #1 is still in flight.
		waitDeadline := time.Now().Add(2 * time.Second)
		for connCount.Load() < 2 && time.Now().Before(waitDeadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if connCount.Load() < 2 {
			close(releaseProbe)
			cancel()
			<-doneCh
			t.Fatal("timed out waiting for WS reconnect #2 while probe was in flight")
		}
		// Release the in-flight probe and verify it was NOT cancelled and refreshes conn #2.
		close(releaseProbe)

		select {
		case pErr := <-probeCtxErrCh:
			if pErr != nil {
				t.Fatalf("expected in-flight probe context to survive WS disconnect, got err=%v", pErr)
			}
		case <-time.After(1 * time.Second):
			t.Fatal("timed out waiting for in-flight probe to finish")
		}

		select {
		case <-conn2Refreshed:
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("timed out waiting for refreshed ready node.hello on reconnected WS")
		}

		cancel()
		<-doneCh

		if got := probes.Load(); got != 1 {
			t.Fatalf("expected single-flight probe (count=1) across mid-probe reconnect, got %d", got)
		}
	})
}

func TestBackgroundCatalogRefreshDefersDuringActiveGroupRun(t *testing.T) {
	cfg := &config.NodeConfig{
		NodeID:         "macmini",
		HubURL:         "https://example.invalid",
		MaxConcurrency: 2,
		Agents: map[string]config.AgentConfig{
			"agy": {Enabled: true, Protocol: config.AgentProtocolACP, Command: "agy"},
			"pi":  {Enabled: true, Protocol: config.AgentProtocolCLI, Command: "pi"},
		},
	}

	d := New(cfg, "tok", "test-ver")
	d.catalogCacheTTL = 5 * time.Second
	d.catalogFallbackRetry = 50 * time.Millisecond
	d.lookupAgentAvailableFn = func(string, config.AgentConfig) bool { return true }

	var mu sync.Mutex
	counts := map[string]int{}
	d.probeAgentFn = func(_ context.Context, name string, agentCfg config.AgentConfig) (api.AgentCapability, error) {
		mu.Lock()
		counts[name]++
		mu.Unlock()
		return api.AgentCapability{
			Enabled:       true,
			Available:     true,
			Protocol:      agentCfg.EffectiveProtocol(),
			CatalogStatus: "ready",
			Models:        []api.ModelCapability{{ID: name + "-m1", Label: name}},
		}, nil
	}

	// 1. Initial discovery populates cache for both agy and pi.
	_ = d.refreshModelCatalogsOnce(context.Background())
	if counts["agy"] != 1 || counts["pi"] != 1 {
		t.Fatalf("expected initial probe count 1 each, got %+v", counts)
	}

	// 2. Expire both cached entries while a run in the "agy" provider group is active.
	d.mu.Lock()
	expired := time.Now().Add(-time.Second)
	for name, meta := range d.cachedAgentMeta {
		meta.nextProbeAt = expired
		d.cachedAgentMeta[name] = meta
	}
	d.activeRunGroups["agy"] = 1
	d.mu.Unlock()

	wait := d.refreshModelCatalogsOnce(context.Background())
	if wait <= 0 {
		t.Fatalf("expected positive deferral wait while active group run holds off refresh, got %s", wait)
	}
	if counts["agy"] != 1 {
		t.Fatalf("expected agy background TTL refresh to defer during active agy group run, got count=%d", counts["agy"])
	}
	if counts["pi"] != 2 {
		t.Fatalf("expected unrelated pi agent to still refresh while agy is busy, got count=%d", counts["pi"])
	}

	// 3. Once the active run finishes, the deferred agy entry refreshes on the next pass.
	d.mu.Lock()
	delete(d.activeRunGroups, "agy")
	d.mu.Unlock()

	_ = d.refreshModelCatalogsOnce(context.Background())
	if counts["agy"] != 2 || counts["pi"] != 2 {
		t.Fatalf("expected agy to refresh once active run cleared (agy=2, pi=2), got %+v", counts)
	}
}

func TestTrySpawnRunCoordinatesWithCatalogProbes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script run test skipped on windows")
	}

	newMockRunServer := func(t *testing.T) (*httptest.Server, chan api.CompleteRunRequest) {
		t.Helper()
		completeCh := make(chan api.CompleteRunRequest, 4)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if strings.HasSuffix(r.URL.Path, "/complete") {
				var req api.CompleteRunRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				select {
				case completeCh <- req:
				default:
				}
				_, _ = w.Write([]byte(`{"ok":true,"run":{"id":"run","status":"done"}}`))
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
		}))
		t.Cleanup(srv.Close)
		return srv, completeCh
	}

	t.Run("active_run_defers_cold_start_probe_and_wakes_loop_on_completion", func(t *testing.T) {
		srv, completeCh := newMockRunServer(t)
		tmpDir := t.TempDir()
		workdir := filepath.Join(tmpDir, "repo")
		if err := os.MkdirAll(workdir, 0o755); err != nil {
			t.Fatal(err)
		}
		startedFile := filepath.Join(tmpDir, "run-started")
		releaseFile := filepath.Join(tmpDir, "run-release")
		scriptPath := filepath.Join(tmpDir, "fake-agy.sh")
		script := fmt.Sprintf("#!/bin/sh\ntouch %q\nwhile [ ! -f %q ]; do sleep 0.02; done\necho done\n", startedFile, releaseFile)
		if err := os.WriteFile(scriptPath, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}

		cfg := &config.NodeConfig{
			NodeID:         "macmini",
			HubURL:         srv.URL,
			MaxConcurrency: 2,
			Agents: map[string]config.AgentConfig{
				"agy": {Enabled: true, Protocol: config.AgentProtocolCLI, Command: scriptPath},
				"pi":  {Enabled: true, Protocol: config.AgentProtocolCLI, Command: scriptPath},
			},
		}
		d := New(cfg, "tok", "test-ver")
		d.catalogCacheTTL = 10 * time.Second
		d.catalogFallbackRetry = 5 * time.Second
		d.lookupAgentAvailableFn = func(string, config.AgentConfig) bool { return true }

		var mu sync.Mutex
		counts := map[string]int{}
		agyProbed := make(chan struct{}, 2)
		piProbed := make(chan struct{}, 2)
		d.probeAgentFn = func(_ context.Context, name string, agentCfg config.AgentConfig) (api.AgentCapability, error) {
			mu.Lock()
			counts[name]++
			mu.Unlock()
			if name == "agy" {
				select {
				case agyProbed <- struct{}{}:
				default:
				}
			}
			if name == "pi" {
				select {
				case piProbed <- struct{}{}:
				default:
				}
			}
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      agentCfg.EffectiveProtocol(),
				CatalogStatus: "ready",
				Models:        []api.ModelCapability{{ID: name + "-m1", Label: name}},
			}, nil
		}

		parentCtx, cancelParent := context.WithCancel(context.Background())
		defer func() {
			cancelParent()
			d.capLoopWg.Wait()
			d.runWaitGroup.Wait()
			d.batcher.Close()
		}()

		d.trySpawnRun(parentCtx, api.RunRecord{
			ID:         "run_cold_defer",
			Agent:      "agy",
			Workdir:    workdir,
			Prompt:     "hold agy group",
			TimeoutSec: 15,
			LeaseOwner: "macmini:nonce",
		})

		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(startedFile); err == nil {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if _, err := os.Stat(startedFile); err != nil {
			t.Fatal("timed out waiting for mock agy run to start")
		}

		// Start the background catalog loop while the agy run is active.
		// pi must probe immediately while uncached agy must defer until the run completes.
		d.ensureCatalogRefreshLoop(parentCtx)
		select {
		case <-piProbed:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for unrelated pi probe")
		}
		time.Sleep(60 * time.Millisecond)
		mu.Lock()
		agyDuringRun := counts["agy"]
		mu.Unlock()
		if agyDuringRun != 0 {
			t.Fatalf("expected cold-start agy probe to defer while trySpawnRun holds agy group, got count=%d", agyDuringRun)
		}

		// Release the run; trySpawnRun defer must call wakeCatalogRefreshLoop() immediately
		// (well before the 5s catalogFallbackRetry timer).
		if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
			t.Fatal(err)
		}
		select {
		case comp := <-completeCh:
			if comp.Status != "done" {
				t.Fatalf("expected run done, got %+v", comp)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for mock run completion")
		}
		select {
		case <-agyProbed:
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("expected wakeCatalogRefreshLoop() to trigger deferred agy probe promptly after run completion")
		}
	})

	t.Run("run_waits_for_inflight_group_probe_and_defers_next_group_target", func(t *testing.T) {
		srv, completeCh := newMockRunServer(t)
		tmpDir := t.TempDir()
		workdir := filepath.Join(tmpDir, "repo")
		if err := os.MkdirAll(workdir, 0o755); err != nil {
			t.Fatal(err)
		}
		execMarker := filepath.Join(tmpDir, "run-exec-started")
		scriptPath := filepath.Join(tmpDir, "agy")
		script := fmt.Sprintf("#!/bin/sh\ntouch %q\necho ok\n", execMarker)
		if err := os.WriteFile(scriptPath, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}

		cfg := &config.NodeConfig{
			NodeID:         "macmini",
			HubURL:         srv.URL,
			MaxConcurrency: 2,
			Agents: map[string]config.AgentConfig{
				"agy":     {Enabled: true, Protocol: config.AgentProtocolCLI, Command: scriptPath},
				"agy-alt": {Enabled: true, Protocol: config.AgentProtocolCLI, Command: scriptPath},
			},
		}
		d := New(cfg, "tok", "test-ver")
		d.catalogCacheTTL = 10 * time.Second
		d.catalogFallbackRetry = 50 * time.Millisecond
		d.lookupAgentAvailableFn = func(string, config.AgentConfig) bool { return true }

		probeStarted := make(chan struct{}, 1)
		releaseProbe := make(chan struct{})
		var altProbes atomic.Int32
		d.probeAgentFn = func(_ context.Context, name string, agentCfg config.AgentConfig) (api.AgentCapability, error) {
			if name == "agy" {
				probeStarted <- struct{}{}
				<-releaseProbe
			} else if name == "agy-alt" {
				altProbes.Add(1)
			}
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      agentCfg.EffectiveProtocol(),
				CatalogStatus: "ready",
				Models:        []api.ModelCapability{{ID: name + "-m1", Label: name}},
			}, nil
		}

		refreshDone := make(chan time.Duration, 1)
		go func() {
			refreshDone <- d.refreshModelCatalogsOnce(context.Background())
		}()

		select {
		case <-probeStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for agy probe to enter flight")
		}

		parentCtx, cancelParent := context.WithCancel(context.Background())
		defer func() {
			cancelParent()
			d.runWaitGroup.Wait()
			d.batcher.Close()
		}()

		d.trySpawnRun(parentCtx, api.RunRecord{
			ID:         "run_wait_probe",
			Agent:      "agy",
			Workdir:    workdir,
			Prompt:     "wait for inflight probe",
			TimeoutSec: 15,
			LeaseOwner: "macmini:nonce",
		})

		// While the in-flight agy probe is still running, the run must NOT spawn its child process.
		time.Sleep(120 * time.Millisecond)
		if _, err := os.Stat(execMarker); err == nil {
			close(releaseProbe)
			t.Fatal("expected executeClaimedRun to wait for in-flight agy probe before spawning child")
		}

		// Release the probe: the refresh pass must defer agy-alt (activeRunGroups["agy"] > 0)
		// and the run must proceed and complete cleanly.
		close(releaseProbe)
		select {
		case <-refreshDone:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for refresh pass to finish")
		}
		select {
		case comp := <-completeCh:
			if comp.Status != "done" {
				t.Fatalf("expected run done after probe finished, got %+v", comp)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for run completion after probe finished")
		}
		if _, err := os.Stat(execMarker); err != nil {
			t.Fatalf("expected child process to execute after probe finished: %v", err)
		}
		if got := altProbes.Load(); got != 0 {
			t.Fatalf("expected agy-alt target in same group to defer once agy run became active, got %d probes", got)
		}
	})

	t.Run("abort_while_waiting_for_inflight_group_probe_cancels_cleanly", func(t *testing.T) {
		srv, completeCh := newMockRunServer(t)
		tmpDir := t.TempDir()
		workdir := filepath.Join(tmpDir, "repo")
		if err := os.MkdirAll(workdir, 0o755); err != nil {
			t.Fatal(err)
		}
		execMarker := filepath.Join(tmpDir, "aborted-run-exec")
		scriptPath := filepath.Join(tmpDir, "agy")
		script := fmt.Sprintf("#!/bin/sh\ntouch %q\necho should-not-run\n", execMarker)
		if err := os.WriteFile(scriptPath, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}

		cfg := &config.NodeConfig{
			NodeID:         "macmini",
			HubURL:         srv.URL,
			MaxConcurrency: 2,
			Agents: map[string]config.AgentConfig{
				"agy": {Enabled: true, Protocol: config.AgentProtocolCLI, Command: scriptPath},
			},
		}
		d := New(cfg, "tok", "test-ver")
		d.lookupAgentAvailableFn = func(string, config.AgentConfig) bool { return true }

		probeStarted := make(chan struct{}, 1)
		releaseProbe := make(chan struct{})
		d.probeAgentFn = func(_ context.Context, name string, agentCfg config.AgentConfig) (api.AgentCapability, error) {
			probeStarted <- struct{}{}
			<-releaseProbe
			return api.AgentCapability{
				Enabled:       true,
				Available:     true,
				Protocol:      agentCfg.EffectiveProtocol(),
				CatalogStatus: "ready",
				Models:        []api.ModelCapability{{ID: "m1", Label: "M1"}},
			}, nil
		}

		refreshDone := make(chan time.Duration, 1)
		go func() {
			refreshDone <- d.refreshModelCatalogsOnce(context.Background())
		}()
		defer func() {
			close(releaseProbe)
			<-refreshDone
		}()

		select {
		case <-probeStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for probe to start")
		}

		parentCtx, cancelParent := context.WithCancel(context.Background())
		defer func() {
			cancelParent()
			d.runWaitGroup.Wait()
			d.batcher.Close()
		}()

		d.trySpawnRun(parentCtx, api.RunRecord{
			ID:         "run_abort_waiting",
			Agent:      "agy",
			Workdir:    workdir,
			Prompt:     "abort before probe ends",
			TimeoutSec: 15,
			LeaseOwner: "macmini:nonce",
		})
		time.Sleep(40 * time.Millisecond)
		d.abortRun("run_abort_waiting")

		select {
		case comp := <-completeCh:
			if comp.Status != "cancelled" || comp.ErrorCode != "CANCELLED" {
				t.Fatalf("expected cancelled/CANCELLED, got %+v", comp)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for cancelled completion while probe still held")
		}
		if _, err := os.Stat(execMarker); err == nil {
			t.Fatal("expected aborted run never to spawn child script")
		}
	})
}
