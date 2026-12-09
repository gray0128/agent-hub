package agydesktop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/gray0128/agent-hub/internal/config"
)

type InstallOptions struct {
	HomeDir                     string
	BinPath                     string
	ConfigPath                  string
	ProjectID                   string
	SocketPath                  string
	RegistryPath                string
	AllowDesktopPolicyOnSandbox bool
	WaitReadyTimeout            time.Duration
}

type InstallResult struct {
	OK               bool   `json:"ok"`
	Agent            string `json:"agent"`
	SidecarID        string `json:"sidecar_id"`
	PlaceholderProj  string `json:"placeholder_project_id"`
	SidecarJSONPath  string `json:"sidecar_json_path"`
	GeminiConfigPath string `json:"gemini_config_path"`
	NodeConfigPath   string `json:"node_config_path"`
	SocketPath       string `json:"socket_path"`
	RegistryPath     string `json:"registry_path"`
	BinPath          string `json:"bin_path"`
	SidecarReady     bool   `json:"sidecar_ready"`
	LSReachable      bool   `json:"ls_reachable"`
	LSVersion        string `json:"ls_version,omitempty"`
	SidecarPID       int    `json:"sidecar_pid,omitempty"`
}

type StatusOptions struct {
	HomeDir      string
	ConfigPath   string
	SocketPath   string
	RegistryPath string
}

type StatusResult struct {
	OK               bool                 `json:"ok"`
	Agent            string               `json:"agent"`
	SidecarID        string               `json:"sidecar_id"`
	SidecarJSONPath  string               `json:"sidecar_json_path"`
	SidecarInstalled bool                 `json:"sidecar_installed"`
	GeminiConfigPath string               `json:"gemini_config_path"`
	SidecarEnabled   bool                 `json:"sidecar_enabled"`
	PlaceholderProj  string               `json:"placeholder_project_id,omitempty"`
	NodeConfigPath   string               `json:"node_config_path"`
	AgentRegistered  bool                 `json:"agent_registered"`
	AgentEnabled     bool                 `json:"agent_enabled"`
	AgentProtocol    string               `json:"agent_protocol,omitempty"`
	AgentArgs        []string             `json:"agent_args,omitempty"`
	SocketPath       string               `json:"socket_path"`
	SocketExists     bool                 `json:"socket_exists"`
	SidecarReady     bool                 `json:"sidecar_ready"`
	LSReachable      bool                 `json:"ls_reachable"`
	LSVersion        string               `json:"ls_version,omitempty"`
	SidecarPID       int                  `json:"sidecar_pid,omitempty"`
	HealthError      string               `json:"health_error,omitempty"`
	RegistryPath     string               `json:"registry_path"`
	RegistryExists   bool                 `json:"registry_exists"`
	ManagedStats     ManagedRegistryStats `json:"managed_stats"`
}

type UninstallOptions struct {
	HomeDir      string
	ConfigPath   string
	SocketPath   string
	RegistryPath string
}

type UninstallResult struct {
	OK               bool   `json:"ok"`
	SidecarID        string `json:"sidecar_id"`
	RemovedSidecar   bool   `json:"removed_sidecar"`
	UpdatedGeminiCfg bool   `json:"updated_gemini_config"`
	UpdatedNodeCfg   bool   `json:"updated_node_config"`
	RemovedSocket    bool   `json:"removed_socket"`
	RemovedRegistry  bool   `json:"removed_registry"`
}

func resolveInstallHome(homeOverride string) (string, error) {
	if h := strings.TrimSpace(homeOverride); h != "" {
		return config.ExpandPath(h), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user home directory")
	}
	return home, nil
}

func resolveInstallPaths(homeOverride, socketOverride, registryOverride string) (home, socketPath, registryPath, geminiCfgPath, projectsDir, sidecarDir string, err error) {
	home, err = resolveInstallHome(homeOverride)
	if err != nil {
		return
	}
	socketPath = strings.TrimSpace(socketOverride)
	if socketPath == "" {
		if strings.TrimSpace(homeOverride) != "" {
			socketPath = DefaultSocketPathForHome(home)
		} else {
			socketPath = DefaultSocketPath()
		}
	} else {
		socketPath = config.ExpandPath(socketPath)
	}

	registryPath = strings.TrimSpace(registryOverride)
	if registryPath == "" {
		if strings.TrimSpace(homeOverride) != "" {
			registryPath = DefaultRegistryPathForHome(home)
		} else {
			registryPath = DefaultRegistryPath()
		}
	} else {
		registryPath = config.ExpandPath(registryPath)
	}

	geminiCfgPath = DefaultAntigravityConfigPathForHome(home)
	projectsDir = DefaultAntigravityProjectsDirForHome(home)
	sidecarDir = DefaultSidecarDirForHome(home)
	return
}

func resolveAhubBinPath(home, binOverride string) (string, error) {
	if b := strings.TrimSpace(binOverride); b != "" {
		abs, err := filepath.Abs(config.ExpandPath(b))
		if err != nil {
			return "", err
		}
		info, err := os.Stat(abs)
		if err != nil {
			return "", fmt.Errorf("ahub binary not found at %s: %w", abs, err)
		}
		if info.IsDir() {
			return "", fmt.Errorf("ahub binary path %s is a directory", abs)
		}
		return abs, nil
	}

	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	absExe, err := filepath.Abs(exe)
	if err != nil {
		absExe = exe
	}
	// If invoked from inside AhubDaemon.app wrapper, prefer the canonical ~/.local/bin/ahub binary when present.
	if strings.Contains(absExe, ".app"+string(filepath.Separator)+"Contents"+string(filepath.Separator)) {
		preferred := filepath.Join(home, ".local", "bin", "ahub")
		if info, statErr := os.Stat(preferred); statErr == nil && !info.IsDir() {
			return preferred, nil
		}
	}
	return absExe, nil
}

func resolvePlaceholderProjectID(projectsDir, requestedID string) (string, error) {
	req := strings.TrimSpace(requestedID)
	if req != "" {
		target := filepath.Join(projectsDir, req+".json")
		if _, err := os.Stat(target); err != nil {
			return "", fmt.Errorf("requested --project-id %q not found at %s", req, target)
		}
		return req, nil
	}

	entries, err := os.ReadDir(projectsDir)
	if err != nil {
		return "", fmt.Errorf("cannot read Antigravity projects dir %s: %w (open at least one folder as a Project in Antigravity Desktop or pass --project-id)", projectsDir, err)
	}

	type projCandidate struct {
		id              string
		isWorkspaceOnly bool
		hasPolicy       bool
	}
	var cands []projCandidate
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasSuffix(name, ".json") || name == "default-cli-project.json" {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(projectsDir, name))
		if err != nil {
			continue
		}
		var doc struct {
			ID               string          `json:"id"`
			IsWorkspaceOnly  bool            `json:"isWorkspaceOnly"`
			Sidecar          json.RawMessage `json:"sidecar"`
			PermissionGrants json.RawMessage `json:"permissionGrants"`
			Settings         json.RawMessage `json:"settings"`
		}
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		id := strings.TrimSpace(doc.ID)
		if id == "" || id == "default-cli-project" {
			continue
		}
		if trimmedSidecar := strings.TrimSpace(string(doc.Sidecar)); trimmedSidecar != "" && trimmedSidecar != "null" {
			continue
		}
		cands = append(cands, projCandidate{
			id:              id,
			isWorkspaceOnly: doc.IsWorkspaceOnly,
			hasPolicy:       hasNonEmptyJSONObj(doc.PermissionGrants) || hasNonEmptyJSONObj(doc.Settings),
		})
	}

	if len(cands) == 0 {
		return "", fmt.Errorf("no existing non-sidecar Antigravity Desktop project found in %s; open a workspace as a Project in Antigravity Desktop first or pass --project-id", projectsDir)
	}

	sort.Slice(cands, func(i, j int) bool {
		if cands[i].isWorkspaceOnly != cands[j].isWorkspaceOnly {
			return !cands[i].isWorkspaceOnly
		}
		if cands[i].hasPolicy != cands[j].hasPolicy {
			return cands[i].hasPolicy
		}
		return cands[i].id < cands[j].id
	})
	return cands[0].id, nil
}

func hasNonEmptyJSONObj(raw json.RawMessage) bool {
	t := strings.TrimSpace(string(raw))
	if t == "" || t == "null" || t == "{}" {
		return false
	}
	var m map[string]json.RawMessage
	return json.Unmarshal(raw, &m) == nil && len(m) > 0
}

func Install(ctx context.Context, opts InstallOptions) (InstallResult, error) {
	if runtime.GOOS == "windows" {
		return InstallResult{}, ErrUnsupportedPlatform
	}
	home, socketPath, registryPath, geminiCfgPath, projectsDir, sidecarDir, err := resolveInstallPaths(opts.HomeDir, opts.SocketPath, opts.RegistryPath)
	if err != nil {
		return InstallResult{}, err
	}
	if len(socketPath) > maxUnixSocketPathBytes {
		return InstallResult{}, fmt.Errorf("socket path %q (%d bytes) exceeds Unix sun_path safety limit (%d bytes)", socketPath, len(socketPath), maxUnixSocketPathBytes)
	}

	binPath, err := resolveAhubBinPath(home, opts.BinPath)
	if err != nil {
		return InstallResult{}, err
	}

	placeholderID, err := resolvePlaceholderProjectID(projectsDir, opts.ProjectID)
	if err != nil {
		return InstallResult{}, err
	}

	cfg, resolvedNodeCfgPath, existed, err := config.LoadNodeConfigRaw(opts.ConfigPath)
	if err != nil {
		return InstallResult{}, err
	}
	if !existed || cfg == nil {
		return InstallResult{}, fmt.Errorf("node.json not found at %s; run 'ahub node init' first", resolvedNodeCfgPath)
	}

	sidecarArgs := []string{"node", "agy-desktop", "sidecar"}
	if strings.TrimSpace(opts.SocketPath) != "" {
		sidecarArgs = append(sidecarArgs, "--socket", socketPath)
	}
	if strings.TrimSpace(opts.RegistryPath) != "" {
		sidecarArgs = append(sidecarArgs, "--registry", registryPath)
	}

	sidecarSpec := map[string]interface{}{
		"command":        binPath,
		"args":           sidecarArgs,
		"restart_policy": "always",
		"display_name":   "ahub Desktop Bridge",
		"description":    "Local UDS bridge exposing Antigravity Desktop ConversationService to ahub node agy-desktop.",
	}
	sidecarJSONPath := filepath.Join(sidecarDir, "sidecar.json")
	if err := writeJSONFileAtomic0600(sidecarJSONPath, sidecarSpec); err != nil {
		return InstallResult{}, fmt.Errorf("write sidecar.json: %w", err)
	}

	if err := upsertGeminiConfigSidecar(geminiCfgPath, placeholderID); err != nil {
		return InstallResult{}, fmt.Errorf("update Antigravity config.json: %w", err)
	}

	acpArgs := []string{"node", "agy-desktop", "acp"}
	if strings.TrimSpace(opts.SocketPath) != "" {
		acpArgs = append(acpArgs, "--socket", socketPath)
	}
	if opts.AllowDesktopPolicyOnSandbox {
		acpArgs = append(acpArgs, "--allow-desktop-policy-on-sandbox")
	}
	if cfg.Agents == nil {
		cfg.Agents = make(map[string]config.AgentConfig)
	}
	cfg.Agents[AgentName] = config.AgentConfig{
		Enabled:      true,
		Protocol:     config.AgentProtocolACP,
		Command:      binPath,
		Args:         acpArgs,
		DefaultModel: DefaultModelSpec,
	}
	savedNodeCfgPath, err := config.SaveNodeConfig(opts.ConfigPath, cfg)
	if err != nil {
		return InstallResult{}, fmt.Errorf("save node.json: %w", err)
	}

	res := InstallResult{
		OK:               true,
		Agent:            AgentName,
		SidecarID:        SidecarID,
		PlaceholderProj:  placeholderID,
		SidecarJSONPath:  sidecarJSONPath,
		GeminiConfigPath: geminiCfgPath,
		NodeConfigPath:   savedNodeCfgPath,
		SocketPath:       socketPath,
		RegistryPath:     registryPath,
		BinPath:          binPath,
	}

	waitTimeout := opts.WaitReadyTimeout
	if waitTimeout <= 0 {
		waitTimeout = 12 * time.Second
	}
	if waitTimeout > 0 {
		client := NewUDSBridgeClient(socketPath)
		deadline := time.Now().Add(waitTimeout)
		for {
			hCtx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
			health, hErr := client.Health(hCtx)
			cancel()
			if hErr == nil && health.OK {
				res.SidecarReady = true
				res.LSReachable = health.LSReachable
				res.LSVersion = health.LSVersion
				res.SidecarPID = health.PID
				break
			}
			if time.Now().After(deadline) || ctx.Err() != nil {
				break
			}
			time.Sleep(200 * time.Millisecond)
		}
	}

	return res, nil
}

func Status(ctx context.Context, opts StatusOptions) (StatusResult, error) {
	if runtime.GOOS == "windows" {
		return StatusResult{}, ErrUnsupportedPlatform
	}
	_, socketPath, registryPath, geminiCfgPath, _, sidecarDir, err := resolveInstallPaths(opts.HomeDir, opts.SocketPath, opts.RegistryPath)
	if err != nil {
		return StatusResult{}, err
	}

	sidecarJSONPath := filepath.Join(sidecarDir, "sidecar.json")
	_, scErr := os.Stat(sidecarJSONPath)

	enabled, placeholderProj := inspectGeminiConfigSidecar(geminiCfgPath)

	cfg, resolvedNodeCfgPath, cfgExisted, cfgErr := config.LoadNodeConfigRaw(opts.ConfigPath)
	if cfgExisted && cfgErr != nil {
		return StatusResult{}, cfgErr
	}

	res := StatusResult{
		OK:               true,
		Agent:            AgentName,
		SidecarID:        SidecarID,
		SidecarJSONPath:  sidecarJSONPath,
		SidecarInstalled: scErr == nil,
		GeminiConfigPath: geminiCfgPath,
		SidecarEnabled:   enabled,
		PlaceholderProj:  placeholderProj,
		NodeConfigPath:   resolvedNodeCfgPath,
		SocketPath:       socketPath,
		RegistryPath:     registryPath,
	}

	if cfg != nil {
		if agentCfg, ok := cfg.Agents[AgentName]; ok {
			res.AgentRegistered = true
			res.AgentEnabled = agentCfg.Enabled
			res.AgentProtocol = agentCfg.EffectiveProtocol()
			res.AgentArgs = append([]string(nil), agentCfg.Args...)
		}
	}

	if fi, err := os.Lstat(socketPath); err == nil && fi.Mode()&os.ModeSocket != 0 {
		res.SocketExists = true
	}

	client := NewUDSBridgeClient(socketPath)
	hCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	health, hErr := client.Health(hCtx)
	cancel()
	if hErr == nil {
		res.SidecarReady = health.OK
		res.LSReachable = health.LSReachable
		res.LSVersion = health.LSVersion
		res.SidecarPID = health.PID
		if health.Error != "" {
			res.HealthError = health.Error
		}
	} else {
		res.HealthError = hErr.Error()
	}

	stats, regExists := InspectRegistryFile(registryPath, time.Now())
	res.RegistryExists = regExists
	res.ManagedStats = stats

	return res, nil
}

func Uninstall(opts UninstallOptions) (UninstallResult, error) {
	if runtime.GOOS == "windows" {
		return UninstallResult{}, ErrUnsupportedPlatform
	}
	_, socketPath, registryPath, geminiCfgPath, _, sidecarDir, err := resolveInstallPaths(opts.HomeDir, opts.SocketPath, opts.RegistryPath)
	if err != nil {
		return UninstallResult{}, err
	}

	res := UninstallResult{
		OK:        true,
		SidecarID: SidecarID,
	}

	updatedGemini, err := removeGeminiConfigSidecar(geminiCfgPath)
	if err != nil {
		return UninstallResult{}, err
	}
	res.UpdatedGeminiCfg = updatedGemini

	if _, err := os.Stat(sidecarDir); err == nil {
		if err := os.RemoveAll(sidecarDir); err != nil {
			return UninstallResult{}, err
		}
		res.RemovedSidecar = true
	}

	cfg, _, existed, err := config.LoadNodeConfigRaw(opts.ConfigPath)
	if existed && err != nil {
		return UninstallResult{}, err
	}
	if existed && cfg != nil && cfg.Agents != nil {
		if _, hasAgent := cfg.Agents[AgentName]; hasAgent {
			delete(cfg.Agents, AgentName)
			if _, err := config.SaveNodeConfig(opts.ConfigPath, cfg); err != nil {
				return UninstallResult{}, err
			}
			res.UpdatedNodeCfg = true
		}
	}

	if fi, err := os.Lstat(socketPath); err == nil && fi.Mode()&os.ModeSocket != 0 {
		if err := os.Remove(socketPath); err == nil {
			res.RemovedSocket = true
		}
	}
	if _, err := os.Stat(registryPath); err == nil {
		if err := os.Remove(registryPath); err == nil {
			res.RemovedRegistry = true
		}
	}

	return res, nil
}

func upsertGeminiConfigSidecar(configPath, placeholderProjectID string) error {
	top, mode, err := readRawJSONObject(configPath)
	if err != nil {
		return err
	}
	sidecarsMap := make(map[string]json.RawMessage)
	if rawSidecars, ok := top["sidecars"]; ok && len(rawSidecars) > 0 && string(rawSidecars) != "null" {
		if err := json.Unmarshal(rawSidecars, &sidecarsMap); err != nil {
			return fmt.Errorf("parse config.json sidecars: %w", err)
		}
	}
	entryRaw, err := json.Marshal(map[string]interface{}{
		"argumentValues":      nil,
		"enabled":             true,
		"projectId":           placeholderProjectID,
		"resolvedPermissions": map[string]interface{}{},
		"schemaVersion":       1,
	})
	if err != nil {
		return err
	}
	sidecarsMap[SidecarID] = json.RawMessage(entryRaw)
	sidecarsRaw, err := json.Marshal(sidecarsMap)
	if err != nil {
		return err
	}
	top["sidecars"] = json.RawMessage(sidecarsRaw)
	return writeRawJSONObjectAtomic(configPath, top, mode)
}

func removeGeminiConfigSidecar(configPath string) (bool, error) {
	raw, err := os.ReadFile(configPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	info, statErr := os.Stat(configPath)
	mode := os.FileMode(0o600)
	if statErr == nil {
		mode = info.Mode().Perm()
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return false, fmt.Errorf("parse config.json: %w", err)
	}
	rawSidecars, ok := top["sidecars"]
	if !ok || len(rawSidecars) == 0 || string(rawSidecars) == "null" {
		return false, nil
	}
	var sidecarsMap map[string]json.RawMessage
	if err := json.Unmarshal(rawSidecars, &sidecarsMap); err != nil {
		return false, fmt.Errorf("parse config.json sidecars: %w", err)
	}
	if _, exists := sidecarsMap[SidecarID]; !exists {
		return false, nil
	}
	delete(sidecarsMap, SidecarID)
	sidecarsRaw, err := json.Marshal(sidecarsMap)
	if err != nil {
		return false, err
	}
	top["sidecars"] = json.RawMessage(sidecarsRaw)
	if err := writeRawJSONObjectAtomic(configPath, top, mode); err != nil {
		return false, err
	}
	return true, nil
}

func inspectGeminiConfigSidecar(configPath string) (enabled bool, projectID string) {
	raw, err := os.ReadFile(configPath)
	if err != nil {
		return false, ""
	}
	var doc struct {
		Sidecars map[string]struct {
			Enabled   bool   `json:"enabled"`
			ProjectID string `json:"projectId"`
		} `json:"sidecars"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return false, ""
	}
	entry, ok := doc.Sidecars[SidecarID]
	if !ok {
		return false, ""
	}
	return entry.Enabled, strings.TrimSpace(entry.ProjectID)
}

func readRawJSONObject(path string) (map[string]json.RawMessage, os.FileMode, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return make(map[string]json.RawMessage), 0o600, nil
		}
		return nil, 0, err
	}
	mode := os.FileMode(0o600)
	if info, statErr := os.Stat(path); statErr == nil {
		mode = info.Mode().Perm()
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return make(map[string]json.RawMessage), mode, nil
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return nil, 0, fmt.Errorf("parse %s: %w", path, err)
	}
	if top == nil {
		top = make(map[string]json.RawMessage)
	}
	return top, mode, nil
}

func writeRawJSONObjectAtomic(path string, obj map[string]json.RawMessage, mode os.FileMode) error {
	if mode == 0 {
		mode = 0o600
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	payload, err := json.MarshalIndent(obj, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, payload, mode); err != nil {
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}
