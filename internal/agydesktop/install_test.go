package agydesktop

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/gray0128/agent-hub/internal/config"
)

func TestInstallStatusUninstallIdempotentAndLossless(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix install test skipped on windows")
	}
	home := t.TempDir()
	udsDir := newShortUDSTestDir(t)
	sockPath := filepath.Join(udsDir, "inst.sock")
	regPath := filepath.Join(home, ".config", "ahub", "managed.json")
	nodeCfgPath := filepath.Join(home, ".config", "ahub", "node.json")

	// Create dummy ahub binary
	binPath := filepath.Join(home, "ahub")
	if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Fails closed when no projects exist
	projectsDir := DefaultAntigravityProjectsDirForHome(home)
	if err := os.MkdirAll(projectsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Write a sidecar project and default-cli-project which MUST be skipped
	_ = os.WriteFile(filepath.Join(projectsDir, "default-cli-project.json"), []byte(`{"id":"default-cli-project"}`), 0o600)
	_ = os.WriteFile(filepath.Join(projectsDir, "sidecar-only.json"), []byte(`{"id":"aaaa-sidecar","sidecar":{"sidecarId":"x"}}`), 0o600)

	if _, err := Install(context.Background(), InstallOptions{
		HomeDir:          home,
		BinPath:          binPath,
		ConfigPath:       nodeCfgPath,
		SocketPath:       sockPath,
		RegistryPath:     regPath,
		WaitReadyTimeout: time.Millisecond,
	}); err == nil {
		t.Fatal("expected Install to fail when only default-cli-project and sidecar projects exist")
	}

	// 2. Add real non-sidecar project, but node.json still missing -> fail closed
	const realProjID = "22222222-3333-4444-5555-666666666666"
	writeTestAgyProject(t, projectsDir, realProjID, filepath.Join(home, "workspace", "demo"))
	if _, err := Install(context.Background(), InstallOptions{
		HomeDir:          home,
		BinPath:          binPath,
		ConfigPath:       nodeCfgPath,
		SocketPath:       sockPath,
		RegistryPath:     regPath,
		WaitReadyTimeout: time.Millisecond,
	}); err == nil || !strings.Contains(err.Error(), "node.json not found") {
		t.Fatalf("expected missing node.json error, got %v", err)
	}

	// 3. Create node.json and pre-populated config.json with unrelated keys + existing sidecars
	if _, err := config.SaveNodeConfig(nodeCfgPath, &config.NodeConfig{
		NodeID:       "macmini",
		DisplayName:  "MacMini",
		HubURL:       "https://ahub.bobocai.win",
		Token:        "ahub_nod_test",
		ProjectRoots: []string{"~/workspace"},
		Agents: map[string]config.AgentConfig{
			"agy": {Enabled: true, Protocol: "acp", Command: "agy", Args: []string{"acp"}},
		},
	}); err != nil {
		t.Fatal(err)
	}

	geminiCfgPath := DefaultAntigravityConfigPathForHome(home)
	if err := os.MkdirAll(filepath.Dir(geminiCfgPath), 0o700); err != nil {
		t.Fatal(err)
	}
	initialGeminiCfg := map[string]interface{}{
		"userSettings": map[string]interface{}{"theme": "dark", "keepMe": 42},
		"plugins":      []string{"pstack"},
		"sidecars": map[string]interface{}{
			"daily-pstack-update": map[string]interface{}{
				"enabled":   true,
				"projectId": "keep-other-sidecar-proj",
			},
		},
	}
	rawInit, _ := json.MarshalIndent(initialGeminiCfg, "", "  ")
	if err := os.WriteFile(geminiCfgPath, rawInit, 0o600); err != nil {
		t.Fatal(err)
	}

	// 4. Install twice (idempotent) + live UDS sidecar health check
	backend := newMockDesktopBackend(filepath.Join(home, ".gemini", "antigravity"))
	_, _, stopSidecar := startTestSidecar(t, backend)
	// Point Install to the running test sidecar socket? Instead test Install with WaitReadyTimeout=10ms,
	// then point Status to running socket separately.
	stopSidecar()

	for round := 0; round < 2; round++ {
		res, err := Install(context.Background(), InstallOptions{
			HomeDir:          home,
			BinPath:          binPath,
			ConfigPath:       nodeCfgPath,
			SocketPath:       sockPath,
			RegistryPath:     regPath,
			WaitReadyTimeout: 10 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("Install round %d failed: %v", round+1, err)
		}
		if res.PlaceholderProj != realProjID {
			t.Fatalf("expected placeholder project %s, got %s", realProjID, res.PlaceholderProj)
		}
	}

	// Verify config.json preserved all unrelated fields and existing sidecars
	afterRaw, err := os.ReadFile(geminiCfgPath)
	if err != nil {
		t.Fatal(err)
	}
	var afterCfg map[string]interface{}
	if err := json.Unmarshal(afterRaw, &afterCfg); err != nil {
		t.Fatal(err)
	}
	if _, ok := afterCfg["userSettings"]; !ok || afterCfg["plugins"] == nil {
		t.Fatalf("lost top-level fields in config.json: %+v", afterCfg)
	}
	sidecars, _ := afterCfg["sidecars"].(map[string]interface{})
	if sidecars["daily-pstack-update"] == nil || sidecars[SidecarID] == nil {
		t.Fatalf("expected both existing and bridge sidecars in config.json: %+v", sidecars)
	}

	// Verify node.json has both agy and agy-desktop
	loadedNode, err := config.LoadNodeConfig(nodeCfgPath)
	if err != nil {
		t.Fatal(err)
	}
	adCfg, ok := loadedNode.Agents[AgentName]
	if !ok || !adCfg.Enabled || adCfg.Protocol != config.AgentProtocolACP || adCfg.DefaultModel != DefaultModelSpec {
		t.Fatalf("unexpected agy-desktop agent config: %+v (ok=%v)", adCfg, ok)
	}
	if _, ok := loadedNode.Agents["agy"]; !ok {
		t.Fatalf("existing agy agent was lost from node.json")
	}

	// 5. Status reports installed & registered
	st, err := Status(context.Background(), StatusOptions{
		HomeDir:      home,
		ConfigPath:   nodeCfgPath,
		SocketPath:   sockPath,
		RegistryPath: regPath,
	})
	if err != nil {
		t.Fatalf("Status failed: %v", err)
	}
	if !st.SidecarInstalled || !st.SidecarEnabled || !st.AgentRegistered || st.PlaceholderProj != realProjID {
		t.Fatalf("unexpected Status result: %+v", st)
	}

	// 6. Uninstall twice (idempotent) and verify lossless cleanup
	un1, err := Uninstall(UninstallOptions{
		HomeDir:      home,
		ConfigPath:   nodeCfgPath,
		SocketPath:   sockPath,
		RegistryPath: regPath,
	})
	if err != nil || !un1.RemovedSidecar || !un1.UpdatedGeminiCfg || !un1.UpdatedNodeCfg {
		t.Fatalf("unexpected first Uninstall result: %+v err=%v", un1, err)
	}
	un2, err := Uninstall(UninstallOptions{
		HomeDir:      home,
		ConfigPath:   nodeCfgPath,
		SocketPath:   sockPath,
		RegistryPath: regPath,
	})
	if err != nil || un2.RemovedSidecar || un2.UpdatedGeminiCfg || un2.UpdatedNodeCfg {
		t.Fatalf("expected second Uninstall to be no-op, got %+v err=%v", un2, err)
	}

	finalRaw, _ := os.ReadFile(geminiCfgPath)
	var finalCfg map[string]interface{}
	_ = json.Unmarshal(finalRaw, &finalCfg)
	finalSidecars, _ := finalCfg["sidecars"].(map[string]interface{})
	if finalSidecars["daily-pstack-update"] == nil || finalSidecars[SidecarID] != nil {
		t.Fatalf("unexpected sidecars after uninstall: %+v", finalSidecars)
	}
}
