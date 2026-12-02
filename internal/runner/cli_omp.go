package runner

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

type ompCLIAdapter struct{}

func (ompCLIAdapter) Name() string                     { return "omp" }
func (ompCLIAdapter) SupportsRemoteControlProbe() bool { return false }
func (ompCLIAdapter) NewParser() cliOutputParser       { return &piV3OutputParser{} }

func (ompCLIAdapter) BuildCommand(run api.RunRecord, agentCfg config.AgentConfig) (cliCommandSpec, error) {
	bin := resolveCLIBinary("omp", agentCfg)
	args := make([]string, 0, len(agentCfg.Args)+16)
	args = append(args, agentCfg.Args...)

	model, effort := resolveCLIModelAndEffort("omp", run, agentCfg)
	nativeSession := resolveRunNativeSession(run)

	args = append(args, "--mode=json", "-p")
	if !run.Sandbox {
		args = append(args, "--auto-approve")
	}
	if run.TimeoutSec > 0 {
		args = append(args, "--max-time="+strconv.Itoa(run.TimeoutSec))
	}
	if model != "" {
		args = append(args, "--model="+model)
	}
	if effort != "" && effort != "auto" {
		args = append(args, "--thinking="+effort)
	}
	if nativeSession != "" {
		args = append(args, "--resume="+nativeSession)
	}

	// OMP inherits Pi's piped stdin handling in --mode=json -p mode.
	return cliCommandSpec{
		Bin:         bin,
		Args:        args,
		StdinPrompt: run.Prompt,
	}, nil
}

func (ompCLIAdapter) ProbeCatalog(ctx context.Context, bin string, env []string, _ config.AgentConfig) ([]api.ModelCapability, string, string, bool) {
	out, err := RunCommandOutputBounded(ctx, probeTimeoutFromContext(ctx), env, bin, "models", "--json")
	if err != nil {
		return nil, "", "", false
	}
	parsed := ParseOmpModelsJSON(out)
	return parsed, "", "", len(parsed) > 0
}

// ParseOmpModelsJSON parses `omp models --json` output into normalized model capabilities.
func ParseOmpModelsJSON(raw []byte) []api.ModelCapability {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return []api.ModelCapability{}
	}

	if idx := strings.IndexAny(trimmed, "{["); idx > 0 {
		trimmed = trimmed[idx:]
	}

	type ompModelItem struct {
		Provider  string   `json:"provider"`
		ID        string   `json:"id"`
		Selector  string   `json:"selector"`
		Name      string   `json:"name"`
		Reasoning bool     `json:"reasoning"`
		Thinking  []string `json:"thinking"`
	}

	var items []ompModelItem
	var wrapper struct {
		Models []ompModelItem `json:"models"`
	}
	if err := json.Unmarshal([]byte(trimmed), &wrapper); err == nil && wrapper.Models != nil {
		items = wrapper.Models
	} else {
		var bare []ompModelItem
		if err := json.Unmarshal([]byte(trimmed), &bare); err != nil {
			return []api.ModelCapability{}
		}
		items = bare
	}

	out := make([]api.ModelCapability, 0, len(items))
	seen := make(map[string]struct{}, len(items))
	for _, item := range items {
		id := strings.TrimSpace(item.Selector)
		if id == "" {
			if item.Provider != "" && item.ID != "" {
				id = strings.TrimSpace(item.Provider) + "/" + strings.TrimSpace(item.ID)
			} else {
				id = strings.TrimSpace(item.ID)
			}
		}
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}

		label := strings.TrimSpace(item.Name)
		if label == "" {
			label = id
		}

		efforts := []string{}
		if item.Reasoning {
			for _, t := range item.Thinking {
				norm := strings.ToLower(strings.TrimSpace(t))
				if norm != "" && !sliceContains(efforts, norm) {
					efforts = append(efforts, norm)
				}
			}
		}

		defEffort := ""
		if len(efforts) > 0 {
			defEffort = pickPreferredEffort(efforts, "high", "medium")
		}

		out = append(out, api.ModelCapability{
			ID:            id,
			Label:         label,
			Efforts:       efforts,
			DefaultEffort: defEffort,
		})
	}
	return SanitizeModelCapabilities(out)
}
