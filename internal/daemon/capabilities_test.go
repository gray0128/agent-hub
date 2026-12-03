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

func TestParseOmpAndPiModels(t *testing.T) {
	ompRaw := []byte(`{"models":[
		{"provider":"anthropic","id":"claude-sonnet-4-5","selector":"anthropic/claude-sonnet-4-5","name":"Claude Sonnet 4.5","reasoning":true,"thinking":["off","low","high","xhigh"]},
		{"provider":"openai","id":"gpt-4o-mini","selector":"openai/gpt-4o-mini","name":"GPT-4o Mini","reasoning":false,"thinking":[]}
	]}`)
	ompModels := runner.ParseOmpModelsJSON(ompRaw)
	if len(ompModels) != 2 {
		t.Fatalf("expected 2 omp models, got %d", len(ompModels))
	}
	if ompModels[0].ID != "anthropic/claude-sonnet-4-5" || strings.Join(ompModels[0].Efforts, ",") != "off,low,high,xhigh" {
		t.Fatalf("unexpected first omp model: %+v", ompModels[0])
	}
	if ompModels[1].Efforts == nil || len(ompModels[1].Efforts) != 0 {
		t.Fatalf("expected non-nil empty efforts for non-reasoning omp model, got %+v", ompModels[1])
	}

	piRaw := `provider   model               context   max-out   thinking   images
openai     gpt-5.4             200K      64K       yes        yes
anthropic  claude-haiku-4-5    200K      16K       no         no
`
	piModels := runner.ParsePiListModelsOutput(piRaw)
	if len(piModels) != 2 {
		t.Fatalf("expected 2 pi models, got %d", len(piModels))
	}
	if piModels[0].ID != "openai/gpt-5.4" || !testSliceContains(piModels[0].Efforts, "xhigh") {
		t.Fatalf("unexpected first pi model: %+v", piModels[0])
	}
	if piModels[1].ID != "anthropic/claude-haiku-4-5" || piModels[1].Efforts == nil || len(piModels[1].Efforts) != 0 {
		t.Fatalf("expected non-thinking pi model with empty efforts, got %+v", piModels[1])
	}
}

func TestLoadCodexModelsFromTempHome(t *testing.T) {
	tmpDir := t.TempDir()
	t.Setenv("CODEX_HOME", tmpDir)

	tomlContent := `
model = "gpt-5.6-sol"
model_reasoning_effort = "ultra"
api_key = "should-not-read"

[model_providers.custom]
base_url = "https://private.example.invalid"
`
	if err := os.WriteFile(filepath.Join(tmpDir, "config.toml"), []byte(tomlContent), 0o600); err != nil {
		t.Fatalf("write config.toml: %v", err)
	}

	cacheJSON := `{
  "models": [
    {
      "slug": "gpt-5.6-sol",
      "display_name": "GPT-5.6 Sol",
      "visibility": "list",
      "default_reasoning_level": "medium",
      "supported_reasoning_levels": [{"effort":"low"},{"effort":"high"},{"effort":"ultra"}]
    },
    {
      "slug": "internal-hidden",
      "display_name": "Hidden",
      "visibility": "hide",
      "default_reasoning_level": "low",
      "supported_reasoning_levels": [{"effort":"low"}]
    }
  ]
}`
	if err := os.WriteFile(filepath.Join(tmpDir, "models_cache.json"), []byte(cacheJSON), 0o600); err != nil {
		t.Fatalf("write models_cache.json: %v", err)
	}

	models, cfgModel, cfgEffort, ok := runner.LoadCodexModels(config.AgentConfig{Enabled: true})
	if !ok {
		t.Fatalf("expected LoadCodexModels ok=true")
	}
	if cfgModel != "gpt-5.6-sol" || cfgEffort != "ultra" {
		t.Fatalf("unexpected codex defaults: model=%q effort=%q", cfgModel, cfgEffort)
	}
	if len(models) != 1 || models[0].ID != "gpt-5.6-sol" || !testSliceContains(models[0].Efforts, "ultra") || models[0].DefaultEffort != "ultra" {
		t.Fatalf("expected visibility=hide filtered, ultra preserved, and active default effort synced from config.toml, got %+v", models)
	}
}

func TestLoadClaudeModelsRedactsSecrets(t *testing.T) {
	tmpDir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", tmpDir)

	settingsJSON := `{
  "model": "claude-opus-4-6",
  "env": {
    "ANTHROPIC_AUTH_TOKEN": "sk-ant-secret-must-not-leak",
    "ANTHROPIC_API_KEY": "sk-api-secret-must-not-leak",
    "ANTHROPIC_BASE_URL": "https://secret-proxy.example.invalid",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-4-6"
  }
}`
	if err := os.WriteFile(filepath.Join(tmpDir, "settings.json"), []byte(settingsJSON), 0o600); err != nil {
		t.Fatalf("write settings.json: %v", err)
	}

	models, defModel, ok := runner.LoadClaudeModels(config.AgentConfig{Enabled: true})
	if !ok || defModel != "claude-opus-4-6" || len(models) != 2 {
		t.Fatalf("unexpected claude parse: ok=%v defModel=%q models=%+v", ok, defModel, models)
	}

	encoded, err := json.Marshal(models)
	if err != nil {
		t.Fatalf("marshal claude models: %v", err)
	}
	s := string(encoded)
	if strings.Contains(s, "sk-ant-secret") || strings.Contains(s, "sk-api-secret") || strings.Contains(s, "secret-proxy.example.invalid") {
		t.Fatalf("secret leaked into serialized capabilities: %s", s)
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
			"agy": {Enabled: true, Command: slowScript, DefaultModel: "carbon"},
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
	firstAgy := firstAgents["agy"].(map[string]interface{})
	if firstAgy["catalog_status"] != "pending" {
		t.Fatalf("expected initial catalog_status=pending, got %v", firstAgy["catalog_status"])
	}

	select {
	case second = <-helloFrames:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for bounded refreshed node.hello after CLI timeout")
	}

	secondAgents := second["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})
	secondAgy := secondAgents["agy"].(map[string]interface{})
	if secondAgy["catalog_status"] != "fallback" {
		t.Fatalf("expected fallback catalog_status after timed-out CLI probe, got %v", secondAgy["catalog_status"])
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

	// 1. OMP JSON with unknown efforts, oversized id/label (including multi-byte / surrogate runes), and >500 models.
	type ompItem struct {
		Provider  string   `json:"provider"`
		ID        string   `json:"id"`
		Selector  string   `json:"selector"`
		Name      string   `json:"name"`
		Reasoning bool     `json:"reasoning"`
		Thinking  []string `json:"thinking"`
	}
	items := make([]ompItem, 0, 520)
	longID := "prov/" + strings.Repeat("m", 180)
	longLabel := strings.Repeat("L", 200)
	items = append(items, ompItem{
		Selector:  longID,
		Name:      longLabel,
		Reasoning: true,
		Thinking:  []string{"low", "turbo", "SUPER_MAX", "", "high", "ultra", "warp"},
	})
	items = append(items, ompItem{
		Selector:  "prov/only-unknown",
		Name:      strings.Repeat("😀", 100), // 200 UTF-16 code units
		Reasoning: true,
		Thinking:  []string{"warp", "ludicrous"},
	})
	for i := 0; i < 518; i++ {
		items = append(items, ompItem{
			Selector:  fmt.Sprintf("prov/model-%04d", i),
			Name:      fmt.Sprintf("Model %04d", i),
			Reasoning: false,
		})
	}
	rawOmp, err := json.Marshal(map[string]interface{}{"models": items})
	if err != nil {
		t.Fatal(err)
	}
	ompModels := runner.ParseOmpModelsJSON(rawOmp)
	if len(ompModels) != 500 {
		t.Fatalf("expected omp models capped at 500, got %d", len(ompModels))
	}
	if len(utf16.Encode([]rune(ompModels[0].ID))) > 128 {
		t.Fatalf("expected model id <= 128 UTF-16 units, got %d", len(utf16.Encode([]rune(ompModels[0].ID))))
	}
	if len(utf16.Encode([]rune(ompModels[0].Label))) > 160 {
		t.Fatalf("expected model label <= 160 UTF-16 units, got %d", len(utf16.Encode([]rune(ompModels[0].Label))))
	}
	if strings.Join(ompModels[0].Efforts, ",") != "low,high,ultra" {
		t.Fatalf("expected unknown efforts filtered to [low high ultra], got %v", ompModels[0].Efforts)
	}
	if len(ompModels[1].Efforts) != 0 || ompModels[1].DefaultEffort != "" {
		t.Fatalf("expected model with only unknown efforts to have empty efforts and default_effort, got %+v", ompModels[1])
	}
	if len(utf16.Encode([]rune(ompModels[1].Label))) > 160 {
		t.Fatalf("expected emoji label <= 160 UTF-16 units, got %d", len(utf16.Encode([]rune(ompModels[1].Label))))
	}

	// 2. Codex catalog with unknown reasoning effort, invalid default_reasoning_level, >500 models, oversized strings.
	tmpDir := t.TempDir()
	t.Setenv("CODEX_HOME", tmpDir)
	tomlBody := fmt.Sprintf("model = %q\nmodel_reasoning_effort = \"warp\"\n", strings.Repeat("x", 160))
	if err := os.WriteFile(filepath.Join(tmpDir, "config.toml"), []byte(tomlBody), 0o600); err != nil {
		t.Fatal(err)
	}
	type codexLevel struct {
		Effort string `json:"effort"`
	}
	type codexModel struct {
		Slug                     string       `json:"slug"`
		DisplayName              string       `json:"display_name"`
		Visibility               string       `json:"visibility"`
		DefaultReasoningLevel    string       `json:"default_reasoning_level"`
		SupportedReasoningLevels []codexLevel `json:"supported_reasoning_levels"`
	}
	codexList := make([]codexModel, 0, 510)
	codexList = append(codexList, codexModel{
		Slug:                     "codex-" + strings.Repeat("s", 160),
		DisplayName:              "Codex " + strings.Repeat("d", 200),
		Visibility:               "list",
		DefaultReasoningLevel:    "godmode",
		SupportedReasoningLevels: []codexLevel{{Effort: "low"}, {Effort: "godmode"}, {Effort: "high"}, {Effort: "bogus"}},
	})
	for i := 0; i < 509; i++ {
		codexList = append(codexList, codexModel{
			Slug:       fmt.Sprintf("gpt-codex-%04d", i),
			Visibility: "list",
		})
	}
	rawCodex, err := json.Marshal(map[string]interface{}{"models": codexList})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmpDir, "models_cache.json"), rawCodex, 0o600); err != nil {
		t.Fatal(err)
	}

	codexCap, err := runner.DriverFor("codex", config.AgentConfig{Enabled: true, Command: "sh"}).Probe(context.Background(), config.AgentConfig{Enabled: true, Command: "sh"})
	if err != nil {
		t.Fatalf("codex probe failed: %v", err)
	}
	if len(codexCap.Models) != 500 {
		t.Fatalf("expected codex models capped at 500, got %d", len(codexCap.Models))
	}
	if len(utf16.Encode([]rune(codexCap.DefaultModel))) > 128 {
		t.Fatalf("expected codex default_model <= 128 chars, got %d", len(utf16.Encode([]rune(codexCap.DefaultModel))))
	}
	if codexCap.DefaultEffort != "" && !allowedEfforts[codexCap.DefaultEffort] {
		t.Fatalf("expected valid or empty codex default_effort, got %q", codexCap.DefaultEffort)
	}
	if len(utf16.Encode([]rune(codexCap.Models[0].ID))) > 128 || len(utf16.Encode([]rune(codexCap.Models[0].Label))) > 160 {
		t.Fatalf("expected codex model[0] id<=128 and label<=160, got id=%d label=%d", len(codexCap.Models[0].ID), len(codexCap.Models[0].Label))
	}
	if strings.Join(codexCap.Models[0].Efforts, ",") != "low,high" {
		t.Fatalf("expected codex unknown efforts filtered to [low high], got %v", codexCap.Models[0].Efforts)
	}
	if codexCap.Models[0].DefaultEffort != "" && !allowedEfforts[codexCap.Models[0].DefaultEffort] {
		t.Fatalf("expected valid model default_effort, got %q", codexCap.Models[0].DefaultEffort)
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

func TestLoadCodeBuddyModelsAndHelpFallback(t *testing.T) {
	tmpDir := t.TempDir()
	t.Setenv("CODEBUDDY_CONFIG_DIR", tmpDir)

	settingsJSON := `{
  "model": "deepseek-v4.1-flash",
  "effort": "high",
  "apiKey": "cb-secret-key-must-never-leak",
  "gateway": {"token": "gw-secret-token-must-never-leak"}
}`
	if err := os.WriteFile(filepath.Join(tmpDir, "settings.json"), []byte(settingsJSON), 0o600); err != nil {
		t.Fatalf("write settings.json: %v", err)
	}

	storageDir := filepath.Join(tmpDir, "local_storage")
	if err := os.MkdirAll(storageDir, 0o700); err != nil {
		t.Fatal(err)
	}
	infoJSON := `[
  {
    "userId": "u1",
    "ts": 1793500000000,
    "data": {
      "agents": [
        {
          "name": "cli",
          "description": "cli agent",
          "models": ["deepseek-v4.1-flash", "space-bunny", "deepseek-v4-pro"]
        }
      ],
      "models": [
        {
          "id": "deepseek-v4.1-flash",
          "name": "DeepSeek-V4.1-Flash",
          "isDefault": false,
          "supportsToolCall": true,
          "reasoning": {"defaultEffort": "high", "supportedEfforts": ["low", "high", "max"]}
        },
        {
          "id": "space-bunny",
          "name": "Space-Bunny",
          "isDefault": true,
          "supportsToolCall": true,
          "reasoning": {"defaultEffort": "max", "supportedEfforts": ["low", "medium", "high", "xhigh", "max"]}
        },
        {
          "id": "deepseek-v4-pro",
          "name": "DeepSeek-V4-Pro",
          "supportsToolCall": true,
          "reasoning": {"effort": "high"}
        },
        {
          "id": "kling-video-v3",
          "name": "Kling-Video-V3",
          "supportsToolCall": false
        }
      ]
    }
  }
]`
	if err := os.WriteFile(filepath.Join(storageDir, "entry_test.info"), []byte(infoJSON), 0o600); err != nil {
		t.Fatalf("write local_storage info: %v", err)
	}

	models, defModel, defEffort, ok := runner.LoadCodeBuddyModels(config.AgentConfig{Enabled: true})
	if !ok || defModel != "deepseek-v4.1-flash" || defEffort != "high" {
		t.Fatalf("unexpected LoadCodeBuddyModels result: ok=%v defModel=%q defEffort=%q models=%+v", ok, defModel, defEffort, models)
	}
	if len(models) != 3 {
		t.Fatalf("expected 3 CLI-filtered models (excluding kling-video-v3), got %d: %+v", len(models), models)
	}
	if models[0].ID != "deepseek-v4.1-flash" || strings.Join(models[0].Efforts, ",") != "low,high,max" || models[0].DefaultEffort != "high" {
		t.Fatalf("unexpected model[0]: %+v", models[0])
	}
	if models[1].ID != "space-bunny" || models[1].DefaultEffort != "max" {
		t.Fatalf("unexpected model[1]: %+v", models[1])
	}
	if models[2].ID != "deepseek-v4-pro" || len(models[2].Efforts) != 0 || models[2].DefaultEffort != "" {
		t.Fatalf("expected fixed-effort model without supportedEfforts to report empty efforts, got %+v", models[2])
	}

	encoded, err := json.Marshal(models)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "cb-secret-key") || strings.Contains(string(encoded), "gw-secret-token") {
		t.Fatalf("secret leaked into codebuddy model capabilities: %s", string(encoded))
	}

	if runtime.GOOS == "windows" {
		return
	}
	emptyDir := t.TempDir()
	t.Setenv("CODEBUDDY_CONFIG_DIR", emptyDir)
	fakeBin := filepath.Join(tmpDir, "fake-codebuddy-help")
	helpScript := `#!/usr/bin/env bash
if [[ "${1:-}" == "--help" ]]; then
  cat <<'EOF'
Usage: codebuddy|cbc [options]
  --model <model>   Model for the current session. Currently supported: (hy4std, deepseek-v4.1-flash, space-bunny)
  --effort <level>  Reasoning effort level (minimal, low, medium, high, xhigh, max)
EOF
  exit 0
fi
exit 1
`
	if err := os.WriteFile(fakeBin, []byte(helpScript), 0o755); err != nil {
		t.Fatal(err)
	}

	cap, err := runner.DriverFor("codebuddy", config.AgentConfig{Enabled: true, Command: fakeBin}).Probe(
		context.Background(),
		config.AgentConfig{Enabled: true, Command: fakeBin},
	)
	if err != nil {
		t.Fatalf("codebuddy --help fallback Probe failed: %v", err)
	}
	if cap.CatalogStatus != "ready" || len(cap.Models) != 3 {
		t.Fatalf("expected 3 models from --help fallback with ready status, got %+v", cap)
	}
	if cap.Models[0].ID != "hy4std" || !testSliceContains(cap.Models[0].Efforts, "minimal") || !testSliceContains(cap.Models[0].Efforts, "max") {
		t.Fatalf("unexpected fallback model[0] efforts: %+v", cap.Models[0])
	}
}

func TestClaudePiDefaultsAndFallbackAutoRecovery(t *testing.T) {
	// 1. Claude settings effortLevel + CLAUDE_CODE_EFFORT_LEVEL alignment
	claudeDir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", claudeDir)
	claudeSettings := `{
  "model": "claude-opus-4-6",
  "effortLevel": "medium",
  "env": {
    "ANTHROPIC_AUTH_TOKEN": "sk-ant-should-not-leak",
    "CLAUDE_CODE_EFFORT_LEVEL": "max",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-4-6"
  }
}`
	if err := os.WriteFile(filepath.Join(claudeDir, "settings.json"), []byte(claudeSettings), 0o600); err != nil {
		t.Fatal(err)
	}
	clModels, clModel, clEffort, clOK := runner.LoadClaudeModelsWithEffort(config.AgentConfig{Enabled: true})
	if !clOK || clModel != "claude-opus-4-6" || clEffort != "max" || len(clModels) != 2 || clModels[0].DefaultEffort != "max" {
		t.Fatalf("unexpected LoadClaudeModelsWithEffort: ok=%v model=%q effort=%q models=%+v", clOK, clModel, clEffort, clModels)
	}

	if runtime.GOOS == "windows" {
		return
	}

	// 2. Pi Probe reads PI_CODING_AGENT_DIR/settings.json defaultProvider/defaultModel/defaultThinkingLevel & modelThinkingLevels
	piDir := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", piDir)
	piSettings := `{
  "defaultProvider": "openai",
  "defaultModel": "gpt-5.4",
  "defaultThinkingLevel": "high",
  "modelThinkingLevels": {
    "anthropic/claude-sonnet-4-5": "xhigh"
  }
}`
	if err := os.WriteFile(filepath.Join(piDir, "settings.json"), []byte(piSettings), 0o600); err != nil {
		t.Fatal(err)
	}
	tmpBinDir := t.TempDir()
	fakePi := filepath.Join(tmpBinDir, "fake-pi")
	piScript := `#!/usr/bin/env bash
if [[ "${1:-}" == "--list-models" ]]; then
  cat <<'EOF'
provider   model              context  max-out  thinking  images
anthropic  claude-sonnet-4-5  200K     64K      yes       yes
openai     gpt-5.4            200K     64K      yes       yes
EOF
  exit 0
fi
exit 1
`
	if err := os.WriteFile(fakePi, []byte(piScript), 0o755); err != nil {
		t.Fatal(err)
	}
	piCap, err := runner.DriverFor("pi", config.AgentConfig{Enabled: true, Command: fakePi}).Probe(
		context.Background(),
		config.AgentConfig{Enabled: true, Command: fakePi},
	)
	if err != nil {
		t.Fatalf("pi Probe failed: %v", err)
	}
	if piCap.DefaultModel != "openai/gpt-5.4" || piCap.DefaultEffort != "high" {
		t.Fatalf("expected pi defaults from settings.json (openai/gpt-5.4, high), got (%q, %q)", piCap.DefaultModel, piCap.DefaultEffort)
	}
	if piCap.Models[0].DefaultEffort != "xhigh" || piCap.Models[1].DefaultEffort != "high" {
		t.Fatalf("expected per-model thinking overrides reflected on pi models, got %+v", piCap.Models)
	}

	// 3. Daemon recovers automatically from initial fallback timeout via catalogFallbackRetry and pushes refreshed node.hello
	flagFile := filepath.Join(tmpBinDir, "ready.flag")
	flakyAgy := filepath.Join(tmpBinDir, "flaky-agy")
	flakyScript := fmt.Sprintf(`#!/usr/bin/env bash
if [[ "${1:-}" == "models" ]]; then
  if [[ ! -f %q ]]; then
    sleep 2
    exit 0
  fi
  cat <<'EOF'
gemini-4-neon-high	Gemini 4 Neon (High)
gemini-4-neon-xhigh	Gemini 4 Neon (XHigh)
EOF
  exit 0
fi
exit 1
`, flagFile)
	if err := os.WriteFile(flakyAgy, []byte(flakyScript), 0o755); err != nil {
		t.Fatal(err)
	}

	helloFrames := make(chan map[string]interface{}, 8)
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

	dCfg := &config.NodeConfig{
		NodeID:         "macmini",
		DisplayName:    "macmini",
		HubURL:         srv.URL,
		Token:          "ahub_nod_test",
		MaxConcurrency: 1,
		ProjectRoots:   []string{tmpBinDir},
		Agents: map[string]config.AgentConfig{
			"agy": {Enabled: true, Command: flakyAgy, DefaultModel: "neon@xhigh"},
		},
	}
	d := New(dCfg, dCfg.Token, "test-ver")
	d.catalogProbeTimeout = 120 * time.Millisecond
	d.catalogFallbackRetry = 150 * time.Millisecond
	d.workspaceScanFn = func(roots, skipDirs []string) []api.WorkspaceEntry {
		return []api.WorkspaceEntry{}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	go func() {
		_ = d.connectAndServe(ctx)
	}()

	// Initial pending hello -> fallback hello -> mark flag ready -> recovered ready hello
	<-helloFrames
	second := <-helloFrames
	secondAgy := second["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})["agy"].(map[string]interface{})
	if secondAgy["catalog_status"] != "fallback" {
		t.Fatalf("expected initial timeout to produce fallback, got %v", secondAgy["catalog_status"])
	}

	if err := os.WriteFile(flagFile, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}

	var recovered map[string]interface{}
	deadline := time.After(2500 * time.Millisecond)
	for recovered == nil {
		select {
		case frame := <-helloFrames:
			agyCap := frame["capabilities"].(map[string]interface{})["agents"].(map[string]interface{})["agy"].(map[string]interface{})
			if agyCap["catalog_status"] == "ready" {
				recovered = agyCap
			}
		case <-deadline:
			t.Fatalf("timed out waiting for catalogFallbackRetry recovery to ready")
		}
	}
	modelsList := recovered["models"].([]interface{})
	if len(modelsList) != 1 || modelsList[0].(map[string]interface{})["id"] != "gemini-4-neon" || modelsList[0].(map[string]interface{})["default_effort"] != "xhigh" {
		t.Fatalf("expected recovered agy model gemini-4-neon with default_effort xhigh, got %+v", modelsList)
	}
}
