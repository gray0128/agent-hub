package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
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

func TestParseAgyModelsOutput(t *testing.T) {
	raw := `Fetching available models...
gemini-4-carbon-high	Gemini 4 Carbon (High)
gemini-4-carbon-low	Gemini 4 Carbon (Low)
gemini-4-carbon-medium	Gemini 4 Carbon (Medium)
gemini-4-hydrogen-xhigh	Gemini 4 Hydrogen (XHigh)
gemini-4-hydrogen-high	Gemini 4 Hydrogen (High)
gemini-4-hydrogen-medium	Gemini 4 Hydrogen (Medium)
gemini-4-hydrogen-low	Gemini 4 Hydrogen (Low)
gpt-oss-120b-medium	GPT-OSS 120B (Medium)
gemini-pro-orchestrator	Gemini Pro Orchestrator
`
	models := runner.ParseAgyModelsOutput(raw)
	if len(models) != 4 {
		t.Fatalf("expected 4 grouped models, got %d: %+v", len(models), models)
	}
	if models[0].ID != "gemini-4-carbon" || models[0].Label != "Gemini 4 Carbon" || models[0].DefaultEffort != "high" {
		t.Fatalf("unexpected first model: %+v", models[0])
	}
	if strings.Join(models[0].Efforts, ",") != "low,medium,high" {
		t.Fatalf("unexpected carbon efforts: %v", models[0].Efforts)
	}
	if strings.Join(models[1].Efforts, ",") != "low,medium,high,xhigh" || models[1].DefaultEffort != "high" {
		t.Fatalf("expected canonical sorted hydrogen efforts, got %+v", models[1])
	}
	if models[3].ID != "gemini-pro-orchestrator" || models[3].Efforts == nil || len(models[3].Efforts) != 0 {
		t.Fatalf("expected orchestrator with non-nil empty efforts slice, got %+v", models[3])
	}

	encoded, err := json.Marshal(models[3])
	if err != nil {
		t.Fatalf("marshal orchestrator: %v", err)
	}
	if !strings.Contains(string(encoded), `"efforts":[]`) {
		t.Fatalf("expected non-null efforts JSON array, got %s", string(encoded))
	}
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
