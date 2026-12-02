package runner

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

// EventSink receives streaming run events and state transitions emitted by a Driver.
type EventSink interface {
	OnEvent(kind string, payload map[string]interface{})
	OnState(status, remoteControlURL, resolvedModel, resolvedEffort string)
}

// Callbacks provides function-based hooks that adapt to EventSink.
type Callbacks struct {
	OnEvent func(kind string, payload map[string]interface{})
	OnState func(status, remoteControlURL, resolvedModel, resolvedEffort string)
}

type callbacksSink struct {
	cb Callbacks
}

func (s callbacksSink) OnEvent(kind string, payload map[string]interface{}) {
	if s.cb.OnEvent != nil {
		s.cb.OnEvent(kind, payload)
	}
}

func (s callbacksSink) OnState(status, remoteControlURL, resolvedModel, resolvedEffort string) {
	if s.cb.OnState != nil {
		s.cb.OnState(status, remoteControlURL, resolvedModel, resolvedEffort)
	}
}

// SinkFromCallbacks wraps Callbacks as an EventSink.
func SinkFromCallbacks(cb Callbacks) EventSink {
	return callbacksSink{cb: cb}
}

// RunSpec describes all inputs required for a Driver to execute a single controlled run.
type RunSpec struct {
	Run             api.RunRecord
	AgentName       string
	AgentConfig     config.AgentConfig
	Workdir         string
	HubURL          string
	DelegationToken string
	Env             []string
	ResultFile      string
	Timeout         time.Duration
	ClientVersion   string
}

func (s RunSpec) effectiveAgentName() string {
	if name := strings.TrimSpace(s.AgentName); name != "" {
		return name
	}
	return strings.TrimSpace(s.Run.Agent)
}

func (s RunSpec) effectiveWorkdir() string {
	if wd := strings.TrimSpace(s.Workdir); wd != "" {
		return wd
	}
	return strings.TrimSpace(s.Run.Workdir)
}

func (s RunSpec) effectiveTimeout() time.Duration {
	if s.Timeout > 0 {
		return s.Timeout
	}
	if s.Run.TimeoutSec > 0 {
		return time.Duration(s.Run.TimeoutSec) * time.Second
	}
	return 900 * time.Second
}

// Result captures the terminal or approval-checkpoint outcome of a Driver execution.
type Result struct {
	Status           string
	NativeSessionID  string
	ResolvedModel    string
	ResolvedEffort   string
	RemoteControlURL string
	Summary          string
	OutputMD         string
	OutputBytes      int
	DurationMs       int64
	ErrorCode        string
	ErrorMessage     string
	StructuredResult json.RawMessage
	ResultError      string
}

// Driver abstracts agent capability probing and controlled run execution across CLI and ACP protocols.
type Driver interface {
	Probe(ctx context.Context, cfg config.AgentConfig) (api.AgentCapability, error)
	Execute(ctx context.Context, spec RunSpec, sink EventSink) Result
}

// DriverFor resolves the concrete Driver for agentName based on cfg.EffectiveProtocol().
func DriverFor(agentName string, cfg config.AgentConfig) Driver {
	switch cfg.EffectiveProtocol() {
	case config.AgentProtocolACP:
		return NewACPDriver(agentName)
	default:
		return NewCLIDriver(agentName)
	}
}

// ExecuteRun executes a run using the Driver resolved from agentCfg.Protocol.
func ExecuteRun(
	ctx context.Context,
	run api.RunRecord,
	cfg *config.NodeConfig,
	agentCfg config.AgentConfig,
	callbacks Callbacks,
) Result {
	hubURL := ""
	delegationToken := ""
	if cfg != nil {
		hubURL = cfg.HubURL
		delegationToken = cfg.DelegationToken
	}
	spec := RunSpec{
		Run:             run,
		AgentName:       run.Agent,
		AgentConfig:     agentCfg,
		Workdir:         run.Workdir,
		HubURL:          hubURL,
		DelegationToken: delegationToken,
	}
	return DriverFor(run.Agent, agentCfg).Execute(ctx, spec, SinkFromCallbacks(callbacks))
}
