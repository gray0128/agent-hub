package config

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDetectAgentsDefaultsAgyToHydrogenHigh(t *testing.T) {
	lookPath := func(cmd string) (string, error) {
		if cmd == "agy" {
			return "/usr/local/bin/agy", nil
		}
		return "", errors.New("not found")
	}

	detected := DetectAgents(nil, lookPath)
	if detected["agy"].DefaultModel != DefaultAgyModel {
		t.Fatalf("expected agy DefaultModel %q, got %q", DefaultAgyModel, detected["agy"].DefaultModel)
	}
	if !detected["agy"].Enabled {
		t.Fatalf("expected agy enabled when found in PATH")
	}

	preserved := DetectAgents(map[string]AgentConfig{
		"agy":       {Enabled: true, Command: "agy", DefaultModel: "carbon"},
		"acp_pilot": {Enabled: true, Protocol: AgentProtocolACP, Command: "opencode", Args: []string{"acp"}},
	}, lookPath)
	if preserved["agy"].DefaultModel != "carbon" {
		t.Fatalf("expected explicit agy DefaultModel preserved, got %q", preserved["agy"].DefaultModel)
	}
	if preserved["acp_pilot"].Protocol != AgentProtocolACP || !preserved["acp_pilot"].Enabled || preserved["acp_pilot"].Command != "opencode" {
		t.Fatalf("expected custom ACP agent preserved by DetectAgents, got %+v", preserved["acp_pilot"])
	}
	if cb, ok := detected["codebuddy"]; !ok || cb.Enabled || cb.Command != "codebuddy" {
		t.Fatalf("expected missing codebuddy recorded disabled with default command, got ok=%v %+v", ok, cb)
	}

	withCodeBuddy := DetectAgents(nil, func(cmd string) (string, error) {
		if cmd == "codebuddy" || cmd == "agy" || cmd == "omp" || cmd == "opencode" || cmd == "pi" {
			return "/opt/homebrew/bin/" + cmd, nil
		}
		return "", errors.New("not found")
	})
	if cb := withCodeBuddy["codebuddy"]; !cb.Enabled || cb.Command != "codebuddy" || cb.Protocol != AgentProtocolACP || len(cb.Args) != 1 || cb.Args[0] != "--acp" {
		t.Fatalf("expected codebuddy auto-enabled with ACP --acp, got %+v", cb)
	}
	for _, acpName := range []string{"agy", "omp", "opencode"} {
		a := withCodeBuddy[acpName]
		if !a.Enabled || a.Protocol != AgentProtocolACP || len(a.Args) != 1 || a.Args[0] != "acp" {
			t.Fatalf("expected %s auto-enabled with ACP [acp], got %+v", acpName, a)
		}
	}
	if piCfg := withCodeBuddy["pi"]; !piCfg.Enabled || piCfg.EffectiveProtocol() != AgentProtocolCLI {
		t.Fatalf("expected pi to remain cli, got %+v", piCfg)
	}

	explicitCLI := DetectAgents(map[string]AgentConfig{
		"agy": {Enabled: true, Protocol: AgentProtocolCLI, Command: "agy"},
	}, lookPath)
	if explicitCLI["agy"].Protocol != AgentProtocolCLI || len(explicitCLI["agy"].Args) != 0 {
		t.Fatalf("expected explicit cli override preserved by DetectAgents, got %+v", explicitCLI["agy"])
	}
}

func TestAgentNameAndProtocolValidation(t *testing.T) {
	for _, valid := range []string{"a", "agy", "opencode", "acp_pilot", "my-agent-01", "x1_2-3"} {
		if !IsValidAgentName(valid) {
			t.Fatalf("expected valid agent name %q", valid)
		}
	}
	for _, invalid := range []string{"", "AGY", "-bad", "_bad", "bad agent", "bad/agent", strings.Repeat("a", 33)} {
		if IsValidAgentName(invalid) {
			t.Fatalf("expected invalid agent name %q to be rejected", invalid)
		}
	}

	if got, err := NormalizeAgentProtocol(""); err != nil || got != AgentProtocolCLI {
		t.Fatalf("empty protocol => (%q, %v), want (%q, nil)", got, err, AgentProtocolCLI)
	}
	if got, err := NormalizeAgentProtocol("cli"); err != nil || got != AgentProtocolCLI {
		t.Fatalf("cli protocol => (%q, %v), want (%q, nil)", got, err, AgentProtocolCLI)
	}
	if got, err := NormalizeAgentProtocol("ACP"); err != nil || got != AgentProtocolACP {
		t.Fatalf("ACP protocol => (%q, %v), want (%q, nil)", got, err, AgentProtocolACP)
	}
	if _, err := NormalizeAgentProtocol("grpc"); err == nil {
		t.Fatalf("expected invalid protocol grpc to fail")
	}
}

func TestLoadNodeConfigValidatesDynamicAgentsAndProtocols(t *testing.T) {
	tmp := t.TempDir()

	validPath := filepath.Join(tmp, "valid-node.json")
	validJSON := `{
  "node_id": "macmini",
  "hub_url": "https://ahub.bobocai.win",
  "agents": {
    "agy": { "enabled": true, "command": "agy" },
    "opencode": { "enabled": true, "protocol": "acp", "command": "opencode", "args": ["acp"] },
    "custom_cli-1": { "enabled": true, "protocol": "cli", "command": "my-agent" }
  }
}`
	if err := os.WriteFile(validPath, []byte(validJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadNodeConfig(validPath)
	if err != nil {
		t.Fatalf("LoadNodeConfig valid failed: %v", err)
	}
	if cfg.Agents["agy"].EffectiveProtocol() != AgentProtocolCLI {
		t.Fatalf("expected agy effective protocol cli, got %q", cfg.Agents["agy"].EffectiveProtocol())
	}
	if cfg.Agents["opencode"].EffectiveProtocol() != AgentProtocolACP {
		t.Fatalf("expected opencode effective protocol acp, got %q", cfg.Agents["opencode"].EffectiveProtocol())
	}

	badNamePath := filepath.Join(tmp, "bad-name.json")
	if err := os.WriteFile(badNamePath, []byte(`{"node_id":"macmini","agents":{"BadAgent":{"enabled":true,"command":"x"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadNodeConfig(badNamePath); err == nil {
		t.Fatalf("expected LoadNodeConfig to reject invalid agent name BadAgent")
	}

	badProtoPath := filepath.Join(tmp, "bad-proto.json")
	if err := os.WriteFile(badProtoPath, []byte(`{"node_id":"macmini","agents":{"opencode":{"enabled":true,"protocol":"mcp","command":"opencode"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadNodeConfig(badProtoPath); err == nil {
		t.Fatalf("expected LoadNodeConfig to reject unsupported protocol mcp")
	}
}
