package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

const (
	acpProtocolVersion       = 1
	acpDefaultClientName     = "ahub"
	acpCancelGraceTimeout    = 500 * time.Millisecond
	acpProbeExitGraceTimeout = 3 * time.Second
	acpCleanExitGraceTimeout = 3 * time.Second
	acpChunkCoalesceInterval = 350 * time.Millisecond
	acpChunkCoalesceMaxBytes = 512
)

// ACPInitializeInfo holds protocol metadata extracted from an ACP initialize response.
type ACPInitializeInfo struct {
	ProtocolVersion int
	AgentName       string
	AgentVersion    string
	LoadSession     bool
	Models          []api.ModelCapability
	DefaultModel    string
	DefaultEffort   string
}

// ACPDriver implements Driver using Agent Client Protocol (JSON-RPC 2.0 over stdio).
type ACPDriver struct {
	agentName      string
	clientVersion  string
	probeExitGrace time.Duration
	cleanExitGrace time.Duration
}

// NewACPDriver returns an ACPDriver for agentName.
func NewACPDriver(agentName string) *ACPDriver {
	return &ACPDriver{
		agentName:     strings.TrimSpace(agentName),
		clientVersion: "dev",
	}
}

type acpRPCError struct {
	Code    int         `json:"code"`
	Message string      `json:"message"`
	Data    interface{} `json:"data,omitempty"`
}

type acpRPCMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *acpRPCError    `json:"error,omitempty"`
}

type acpRPCResponse struct {
	Result json.RawMessage
	Error  *acpRPCError
	Err    error
}

type acpInitializeResult struct {
	ProtocolVersion   int             `json:"protocolVersion"`
	AgentInfo         *acpAgentInfo   `json:"agentInfo,omitempty"`
	AgentCapabilities *acpAgentCaps   `json:"agentCapabilities,omitempty"`
	Models            json.RawMessage `json:"models,omitempty"`
}

type acpAgentInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type acpSessionCaps struct {
	Close  json.RawMessage `json:"close,omitempty"`
	Delete json.RawMessage `json:"delete,omitempty"`
}

func acpCapabilityEnabled(raw json.RawMessage) bool {
	trimmed := strings.TrimSpace(string(raw))
	return trimmed != "" && trimmed != "null" && trimmed != "false"
}

type acpAgentCaps struct {
	LoadSession         bool            `json:"loadSession"`
	SessionCapabilities *acpSessionCaps `json:"sessionCapabilities,omitempty"`
}

type acpConfigOptionEntry struct {
	Value string `json:"value"`
	Name  string `json:"name"`
}

type acpConfigOption struct {
	ID           string                 `json:"id"`
	Name         string                 `json:"name"`
	Category     string                 `json:"category"`
	Type         string                 `json:"type"`
	CurrentValue json.RawMessage        `json:"currentValue"`
	Options      []acpConfigOptionEntry `json:"options,omitempty"`
}

func (o acpConfigOption) currentValueString() string {
	trimmed := strings.TrimSpace(string(o.CurrentValue))
	if trimmed == "" || trimmed == "null" {
		return ""
	}
	var s string
	if json.Unmarshal([]byte(trimmed), &s) == nil {
		return strings.TrimSpace(s)
	}
	var b bool
	if json.Unmarshal([]byte(trimmed), &b) == nil {
		return strconv.FormatBool(b)
	}
	return trimmed
}

type acpSessionResult struct {
	SessionID     string            `json:"sessionId"`
	ConfigOptions []acpConfigOption `json:"configOptions,omitempty"`
	Models        json.RawMessage   `json:"models,omitempty"`
}

type acpPromptResult struct {
	StopReason string `json:"stopReason"`
}

type acpPermissionOption struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}

type acpPermissionRequest struct {
	SessionID string                `json:"sessionId"`
	ToolCall  map[string]interface{} `json:"toolCall,omitempty"`
	Options   []acpPermissionOption `json:"options"`
}

type acpSessionUpdateParams struct {
	SessionID string          `json:"sessionId"`
	Update    json.RawMessage `json:"update"`
}

type acpStdioConn struct {
	stdin   io.WriteCloser
	writeMu sync.Mutex
	nextID  atomic.Int64

	pendingMu  sync.Mutex
	pending    map[string]chan acpRPCResponse
	closed     bool
	readerDone chan struct{}
}

func newACPStdioConn(
	stdin io.WriteCloser,
	stdout io.Reader,
	onNotification func(method string, params json.RawMessage),
	onRequest func(id json.RawMessage, method string, params json.RawMessage),
) *acpStdioConn {
	c := &acpStdioConn{
		stdin:      stdin,
		pending:    make(map[string]chan acpRPCResponse),
		readerDone: make(chan struct{}),
	}

	go func() {
		defer func() {
			c.pendingMu.Lock()
			c.closed = true
			for key, ch := range c.pending {
				delete(c.pending, key)
				select {
				case ch <- acpRPCResponse{Err: io.EOF}:
				default:
				}
			}
			c.pendingMu.Unlock()
			close(c.readerDone)
		}()

		_ = ReadLinesBounded(stdout, func(line []byte) {
			trimmed := strings.TrimSpace(string(line))
			if trimmed == "" || !strings.HasPrefix(trimmed, "{") {
				return
			}
			var msg acpRPCMessage
			if err := json.Unmarshal([]byte(trimmed), &msg); err != nil {
				return
			}

			hasID := len(msg.ID) > 0 && string(msg.ID) != "null"
			if msg.Method == "" && hasID {
				key := normalizeRPCID(msg.ID)
				c.pendingMu.Lock()
				ch, ok := c.pending[key]
				if ok {
					delete(c.pending, key)
				}
				c.pendingMu.Unlock()
				if ok {
					ch <- acpRPCResponse{Result: msg.Result, Error: msg.Error}
				}
				return
			}

			if msg.Method != "" && !hasID {
				if onNotification != nil {
					onNotification(msg.Method, msg.Params)
				}
				return
			}

			if msg.Method != "" && hasID {
				if onRequest != nil {
					idCopy := append(json.RawMessage(nil), msg.ID...)
					paramsCopy := append(json.RawMessage(nil), msg.Params...)
					methodCopy := msg.Method
					go onRequest(idCopy, methodCopy, paramsCopy)
				}
			}
		})
	}()

	return c
}

func normalizeRPCID(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	var num int64
	if json.Unmarshal([]byte(trimmed), &num) == nil {
		return strconv.FormatInt(num, 10)
	}
	var str string
	if json.Unmarshal([]byte(trimmed), &str) == nil {
		return "s:" + str
	}
	return trimmed
}

func (c *acpStdioConn) writeJSONLine(v interface{}) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.stdin == nil {
		return io.ErrClosedPipe
	}
	_, err = c.stdin.Write(payload)
	return err
}

func (c *acpStdioConn) closeStdin() {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.stdin != nil {
		_ = c.stdin.Close()
		c.stdin = nil
	}
}

func (c *acpStdioConn) notify(method string, params interface{}) error {
	return c.writeJSONLine(map[string]interface{}{
		"jsonrpc": "2.0",
		"method":  method,
		"params":  params,
	})
}

func (c *acpStdioConn) replyResult(id json.RawMessage, result interface{}) error {
	return c.writeJSONLine(struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Result  interface{}     `json:"result"`
	}{
		JSONRPC: "2.0",
		ID:      id,
		Result:  result,
	})
}

func (c *acpStdioConn) replyError(id json.RawMessage, code int, message string) error {
	return c.writeJSONLine(struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Error   acpRPCError     `json:"error"`
	}{
		JSONRPC: "2.0",
		ID:      id,
		Error:   acpRPCError{Code: code, Message: message},
	})
}

func (c *acpStdioConn) call(ctx context.Context, method string, params interface{}) (json.RawMessage, *acpRPCError, error) {
	id := c.nextID.Add(1)
	key := strconv.FormatInt(id, 10)
	ch := make(chan acpRPCResponse, 1)

	c.pendingMu.Lock()
	if c.closed {
		c.pendingMu.Unlock()
		return nil, nil, io.EOF
	}
	c.pending[key] = ch
	c.pendingMu.Unlock()

	err := c.writeJSONLine(map[string]interface{}{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		c.pendingMu.Lock()
		delete(c.pending, key)
		c.pendingMu.Unlock()
		return nil, nil, err
	}

	select {
	case resp := <-ch:
		return resp.Result, resp.Error, resp.Err
	case <-c.readerDone:
		select {
		case resp := <-ch:
			return resp.Result, resp.Error, resp.Err
		default:
			return nil, nil, io.EOF
		}
	case <-ctx.Done():
		c.pendingMu.Lock()
		delete(c.pending, key)
		c.pendingMu.Unlock()
		return nil, nil, ctx.Err()
	}
}

type acpParsedRawModel struct {
	cap               api.ModelCapability
	supportsReasoning *bool
}

func parseACPModelsDetailed(raw json.RawMessage) ([]acpParsedRawModel, string) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, ""
	}
	type rawModelMeta struct {
		SupportsReasoning *bool `json:"supportsReasoning,omitempty"`
	}
	type rawModelItem struct {
		ID      string        `json:"id"`
		ModelID string        `json:"modelId"`
		Name    string        `json:"name"`
		Label   string        `json:"label"`
		Efforts []string      `json:"efforts,omitempty"`
		Meta    *rawModelMeta `json:"_meta,omitempty"`
	}

	var defaultID string
	var items []rawModelItem

	var wrapped struct {
		CurrentModelID  string         `json:"currentModelId"`
		DefaultModel    string         `json:"defaultModel"`
		AvailableModels []rawModelItem `json:"availableModels"`
		Models          []rawModelItem `json:"models"`
	}
	if json.Unmarshal(raw, &wrapped) == nil {
		defaultID = firstNonEmptyStr(wrapped.CurrentModelID, wrapped.DefaultModel)
		if len(wrapped.AvailableModels) > 0 {
			items = wrapped.AvailableModels
		} else if len(wrapped.Models) > 0 {
			items = wrapped.Models
		}
	}
	if len(items) == 0 {
		var list []rawModelItem
		if json.Unmarshal(raw, &list) == nil {
			items = list
		}
	}

	out := make([]acpParsedRawModel, 0, len(items))
	for _, it := range items {
		id := firstNonEmptyStr(it.ModelID, it.ID)
		if id == "" {
			continue
		}
		label := firstNonEmptyStr(it.Name, it.Label, id)
		efforts := it.Efforts
		if efforts == nil {
			efforts = []string{}
		}
		var sr *bool
		if it.Meta != nil && it.Meta.SupportsReasoning != nil {
			v := *it.Meta.SupportsReasoning
			sr = &v
		}
		out = append(out, acpParsedRawModel{
			cap: api.ModelCapability{
				ID:      id,
				Label:   label,
				Efforts: efforts,
			},
			supportsReasoning: sr,
		})
	}
	return out, defaultID
}

func parseACPModelsRaw(raw json.RawMessage) ([]api.ModelCapability, string) {
	detailed, defaultID := parseACPModelsDetailed(raw)
	if len(detailed) == 0 {
		return nil, defaultID
	}
	caps := make([]api.ModelCapability, len(detailed))
	for i, item := range detailed {
		caps[i] = item.cap
	}
	return SanitizeModelCapabilities(caps), defaultID
}

func isACPThoughtConfigOption(opt acpConfigOption) bool {
	return opt.Category == "thought_level" ||
		opt.ID == "thought_level" ||
		opt.ID == "thinking" ||
		opt.ID == "reasoning_effort"
}

func extractACPThoughtOption(options []acpConfigOption) (configID string, currentEffort string, efforts []string, rawValues []string) {
	for _, opt := range options {
		if !isACPThoughtConfigOption(opt) {
			continue
		}
		configID = opt.ID
		currentEffort = SanitizeCapabilityEffort(opt.currentValueString())
		for _, entry := range opt.Options {
			val := strings.TrimSpace(entry.Value)
			if val == "" {
				continue
			}
			rawValues = append(rawValues, val)
			if eff := SanitizeCapabilityEffort(val); eff != "" && !sliceContains(efforts, eff) {
				efforts = append(efforts, eff)
			}
		}
		sortCapabilityEfforts(efforts)
		return configID, currentEffort, efforts, rawValues
	}
	return "", "", nil, nil
}

func extractACPSessionCatalog(sessRes acpSessionResult) ([]api.ModelCapability, string, string) {
	_, currentEffort, globalEfforts, _ := extractACPThoughtOption(sessRes.ConfigOptions)

	var configModels []api.ModelCapability
	var configDefaultModel string
	for _, opt := range sessRes.ConfigOptions {
		if opt.Category != "model" && opt.ID != "model" {
			continue
		}
		configDefaultModel = opt.currentValueString()
		for _, entry := range opt.Options {
			id := strings.TrimSpace(entry.Value)
			if id == "" {
				continue
			}
			label := firstNonEmptyStr(entry.Name, id)
			configModels = append(configModels, api.ModelCapability{
				ID:      id,
				Label:   label,
				Efforts: []string{},
			})
		}
		break
	}

	rawDetailed, rawDefaultModel := parseACPModelsDetailed(sessRes.Models)
	rawByID := make(map[string]acpParsedRawModel, len(rawDetailed))
	expandedEffortsByStem := make(map[string][]string)
	hasExpandedMatches := false
	for _, item := range rawDetailed {
		rawByID[item.cap.ID] = item
		if stem, tier, hasSuf := SplitAgyEffortSuffix(item.cap.ID); hasSuf {
			if eff := SanitizeCapabilityEffort(tier); eff != "" {
				if !sliceContains(expandedEffortsByStem[stem], eff) {
					expandedEffortsByStem[stem] = append(expandedEffortsByStem[stem], eff)
				}
			}
		}
	}
	if len(configModels) > 0 && len(expandedEffortsByStem) > 0 {
		for _, cm := range configModels {
			if _, ok := expandedEffortsByStem[cm.ID]; ok {
				hasExpandedMatches = true
				break
			}
		}
	}

	if len(configModels) > 0 {
		for i := range configModels {
			id := configModels[i].ID
			if rawItem, ok := rawByID[id]; ok {
				if len(rawItem.cap.Efforts) > 0 {
					configModels[i].Efforts = append([]string(nil), rawItem.cap.Efforts...)
					sortCapabilityEfforts(configModels[i].Efforts)
					continue
				}
				if rawItem.supportsReasoning != nil && !*rawItem.supportsReasoning {
					configModels[i].Efforts = []string{}
					continue
				}
			}
			if hasExpandedMatches {
				if tiers := expandedEffortsByStem[id]; len(tiers) > 0 {
					effs := append([]string(nil), tiers...)
					sortCapabilityEfforts(effs)
					configModels[i].Efforts = effs
				} else {
					configModels[i].Efforts = []string{}
				}
				continue
			}
			if len(globalEfforts) > 0 && !strings.Contains(strings.ToLower(id), "orchestrator") {
				configModels[i].Efforts = append([]string(nil), globalEfforts...)
			}
		}
		defModel := firstNonEmptyStr(configDefaultModel, rawDefaultModel)
		return SanitizeModelCapabilities(configModels), defModel, currentEffort
	}

	if len(rawDetailed) > 0 {
		out := make([]api.ModelCapability, 0, len(rawDetailed))
		for _, item := range rawDetailed {
			m := item.cap
			if len(m.Efforts) == 0 && len(globalEfforts) > 0 {
				if item.supportsReasoning == nil || *item.supportsReasoning {
					m.Efforts = append([]string(nil), globalEfforts...)
				}
			}
			sortCapabilityEfforts(m.Efforts)
			out = append(out, m)
		}
		return SanitizeModelCapabilities(out), rawDefaultModel, currentEffort
	}

	return nil, "", currentEffort
}

func isACPAuthRPCError(rpcErr *acpRPCError) bool {
	if rpcErr == nil {
		return false
	}
	if rpcErr.Code == -32000 {
		return true
	}
	lower := strings.ToLower(rpcErr.Message)
	return strings.Contains(lower, "authentication required") ||
		strings.Contains(lower, "auth required") ||
		strings.Contains(lower, "not logged in") ||
		strings.Contains(lower, "unauthorized")
}

func optionEntryContains(entries []acpConfigOptionEntry, target string) bool {
	for _, entry := range entries {
		if strings.TrimSpace(entry.Value) == target {
			return true
		}
	}
	return false
}

// selectACPSandboxMode chooses the safest non-interactive ACP mode when sandbox execution is enabled.
// It prefers "auto" (runs workspace/safe commands inside the sandbox without interactive prompts),
// falls back from permissive modes ("fullAccess"/"bypassPermissions") to edit-auto-approve modes,
// and never downgrades to "default" (Always Ask) because headless rejection aborts ACP prompts.
func selectACPSandboxMode(currentMode string, options []acpConfigOptionEntry, sandbox bool) string {
	if !sandbox {
		return ""
	}
	if optionEntryContains(options, "auto") {
		return "auto"
	}
	if currentMode == "fullAccess" || currentMode == "bypassPermissions" {
		if optionEntryContains(options, "acceptEdits") {
			return "acceptEdits"
		}
		if optionEntryContains(options, "accept-edits") {
			return "accept-edits"
		}
	}
	return ""
}

func buildACPExecArgs(agentName string, run api.RunRecord, agentCfg config.AgentConfig) []string {
	args := make([]string, 0, len(agentCfg.Args)+2)
	args = append(args, agentCfg.Args...)
	if strings.TrimSpace(agentName) == "agy" {
		hasPerm := false
		for _, raw := range args {
			a := strings.TrimSpace(raw)
			if a == "--sandbox" || a == "--dangerously-skip-permissions" || a == "-y" {
				hasPerm = true
				break
			}
		}
		if !hasPerm {
			if run.Sandbox {
				args = append(args, "--sandbox")
			} else {
				args = append(args, "--dangerously-skip-permissions")
			}
		}
	}
	return args
}

// ProbeWithInfo launches the configured ACP command, performs the JSON-RPC 2.0 initialize handshake,
// and returns normalized AgentCapability alongside parsed initialize metadata.
func (d *ACPDriver) ProbeWithInfo(ctx context.Context, cfg config.AgentConfig) (api.AgentCapability, ACPInitializeInfo, error) {
	defModel, defEffort := ResolveConfiguredDefaults(d.agentName, cfg)
	fallbackCap := SanitizeAgentCapability(api.AgentCapability{
		Enabled:       cfg.Enabled,
		Available:     false,
		Protocol:      config.AgentProtocolACP,
		DefaultModel:  defModel,
		DefaultEffort: defEffort,
		CatalogStatus: "fallback",
		Models:        MergeConfiguredModels(d.agentName, nil, cfg),
	})

	if !LookupAgentAvailable(d.agentName, cfg) {
		return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp agent %q command %q not found in PATH", d.agentName, resolveCLIBinary(d.agentName, cfg))
	}

	timeout := probeTimeoutFromContext(ctx)
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	bin := resolveCLIBinary(d.agentName, cfg)
	env := BuildBaseSanitizedEnv()
	cmd := exec.Command(bin, cfg.Args...)
	cmd.Env = env

	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp probe stdin pipe: %w", err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdinPipe.Close()
		return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp probe stdout pipe: %w", err)
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdinPipe.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp probe stderr pipe: %w", err)
	}
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW

	proc, err := startManagedProcess(cmd)
	if err != nil {
		_ = stdinPipe.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp probe spawn: %w", err)
	}
	defer proc.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()

	// Drain stderr so child never blocks on stderr pipe.
	stderrDone := make(chan struct{})
	go func() {
		defer close(stderrDone)
		_, _ = io.Copy(io.Discard, io.LimitReader(stderrR, 256*1024))
		_ = stderrR.Close()
	}()

	waitDone := make(chan error, 1)
	go func() {
		waitDone <- cmd.Wait()
	}()

	conn := newACPStdioConn(stdinPipe, stdoutR, nil, nil)

	cleanupChild := func() {
		conn.closeStdin()
		grace := d.probeExitGrace
		if grace <= 0 {
			grace = acpProbeExitGraceTimeout
		}
		if probeCtx.Err() != nil && grace > acpCancelGraceTimeout {
			grace = acpCancelGraceTimeout
		}
		graceTimer := time.NewTimer(grace)
		defer graceTimer.Stop()
		select {
		case <-waitDone:
			proc.Kill(2 * time.Second)
		case <-ctx.Done():
			proc.Kill(2 * time.Second)
			waitTimer := time.NewTimer(2 * time.Second)
			defer waitTimer.Stop()
			select {
			case <-waitDone:
			case <-waitTimer.C:
			}
		case <-graceTimer.C:
			proc.Kill(2 * time.Second)
			waitTimer := time.NewTimer(2 * time.Second)
			defer waitTimer.Stop()
			select {
			case <-waitDone:
			case <-waitTimer.C:
			}
		}
		_ = stdoutR.Close()
		_ = stderrR.Close()
		readerTimer := time.NewTimer(500 * time.Millisecond)
		defer readerTimer.Stop()
		select {
		case <-conn.readerDone:
		case <-readerTimer.C:
		}
		stderrTimer := time.NewTimer(500 * time.Millisecond)
		defer stderrTimer.Stop()
		select {
		case <-stderrDone:
		case <-stderrTimer.C:
		}
	}
	var cleanupOnce sync.Once
	runCleanupChild := func() {
		cleanupOnce.Do(cleanupChild)
	}
	defer runCleanupChild()

	clientVer := d.clientVersion
	if clientVer == "" {
		clientVer = "dev"
	}
	rawRes, rpcErr, callErr := conn.call(probeCtx, "initialize", map[string]interface{}{
		"protocolVersion":    acpProtocolVersion,
		"clientCapabilities": map[string]interface{}{},
		"clientInfo": map[string]interface{}{
			"name":    acpDefaultClientName,
			"version": clientVer,
		},
	})
	if callErr != nil {
		return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp initialize failed: %w", callErr)
	}
	if rpcErr != nil {
		return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp initialize rpc error (%d): %s", rpcErr.Code, rpcErr.Message)
	}

	var initRes acpInitializeResult
	if err := json.Unmarshal(rawRes, &initRes); err != nil {
		return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp initialize decode: %w", err)
	}
	if initRes.ProtocolVersion < 1 && initRes.AgentInfo == nil {
		return fallbackCap, ACPInitializeInfo{}, errors.New("acp initialize returned empty protocolVersion and agentInfo")
	}

	models, rpcDefaultModel := parseACPModelsRaw(initRes.Models)
	var rpcDefaultEffort string
	canCloseSession := initRes.AgentCapabilities != nil &&
		initRes.AgentCapabilities.SessionCapabilities != nil &&
		acpCapabilityEnabled(initRes.AgentCapabilities.SessionCapabilities.Close)
	canDeleteSession := initRes.AgentCapabilities != nil &&
		initRes.AgentCapabilities.SessionCapabilities != nil &&
		acpCapabilityEnabled(initRes.AgentCapabilities.SessionCapabilities.Delete)

	if len(models) == 0 {
		if catalogKind := knownACPCatalogKind(d.agentName, bin); catalogKind != "" {
			// Shut down the ACP probe process before running a CLI catalog query so
			// two binaries for the same provider (e.g. `agy acp` and `agy models`)
			// never overlap, and never call session/new during read-only probes.
			runCleanupChild()
			if err := probeCtx.Err(); err != nil {
				return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp %s catalog probe aborted: %w", catalogKind, err)
			}
			cliModels, cliDefModel, cliDefEffort, cliErr := probeNonPersistentACPCatalog(probeCtx, catalogKind, bin, env)
			if cliErr != nil {
				return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp %s catalog probe failed: %w", catalogKind, cliErr)
			}
			if len(cliModels) > 0 {
				models = cliModels
			}
			if rpcDefaultModel == "" {
				rpcDefaultModel = cliDefModel
			}
			if rpcDefaultEffort == "" {
				rpcDefaultEffort = cliDefEffort
			}
		} else if canDeleteSession {
			// Only use session/new for generic ACP catalog discovery when the server
			// explicitly advertises session/delete so read-only probes never leak
			// persistent empty conversations on disk.
			probeWorkdir := strings.TrimSpace(os.TempDir())
			if probeWorkdir == "" {
				probeWorkdir = "."
			}
			sessRaw, sessRPCErr, sessCallErr := conn.call(probeCtx, "session/new", map[string]interface{}{
				"cwd":        probeWorkdir,
				"mcpServers": []interface{}{},
			})
			if sessCallErr != nil {
				return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp session/new failed: %w", sessCallErr)
			}
			if sessRPCErr != nil {
				if isACPAuthRPCError(sessRPCErr) {
					return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp session/new auth required (%d): %s", sessRPCErr.Code, sessRPCErr.Message)
				}
				if sessRPCErr.Code != -32601 {
					return fallbackCap, ACPInitializeInfo{}, fmt.Errorf("acp session/new rpc error (%d): %s", sessRPCErr.Code, sessRPCErr.Message)
				}
			}
			if sessRPCErr == nil && len(sessRaw) > 0 && string(sessRaw) != "null" {
				var sessRes acpSessionResult
				if json.Unmarshal(sessRaw, &sessRes) == nil {
					sessModels, sessDefModel, sessDefEffort := extractACPSessionCatalog(sessRes)
					if len(sessModels) > 0 {
						models = sessModels
					}
					if rpcDefaultModel == "" {
						rpcDefaultModel = sessDefModel
					}
					if rpcDefaultEffort == "" {
						rpcDefaultEffort = sessDefEffort
					}
					if sid := strings.TrimSpace(sessRes.SessionID); sid != "" {
						delCtx, cancelDel := context.WithTimeout(probeCtx, 3*time.Second)
						_, _, _ = conn.call(delCtx, "session/delete", map[string]interface{}{
							"sessionId": sid,
						})
						cancelDel()
						if canCloseSession {
							closeCtx, cancelClose := context.WithTimeout(probeCtx, 3*time.Second)
							_, _, _ = conn.call(closeCtx, "session/close", map[string]interface{}{
								"sessionId": sid,
							})
							cancelClose()
						}
					}
				}
			}
		}
	}

	info := ACPInitializeInfo{
		ProtocolVersion: initRes.ProtocolVersion,
		Models:          models,
		DefaultModel:    rpcDefaultModel,
		DefaultEffort:   rpcDefaultEffort,
	}
	if initRes.AgentInfo != nil {
		info.AgentName = strings.TrimSpace(initRes.AgentInfo.Name)
		info.AgentVersion = strings.TrimSpace(initRes.AgentInfo.Version)
	}
	if initRes.AgentCapabilities != nil {
		info.LoadSession = initRes.AgentCapabilities.LoadSession
	}

	mergedModels := MergeConfiguredModels(d.agentName, models, cfg)
	if defModel == "" {
		defModel = rpcDefaultModel
	}
	if defEffort == "" {
		defEffort = rpcDefaultEffort
	}
	if defModel == "" && len(mergedModels) > 0 {
		defModel = mergedModels[0].ID
	}
	if defModel != "" && defEffort != "" {
		ApplyActiveModelDefaultEffort(mergedModels, defModel, defEffort)
	} else if defEffort == "" && defModel != "" {
		for _, m := range mergedModels {
			if m.ID == defModel && m.DefaultEffort != "" {
				defEffort = m.DefaultEffort
				break
			}
		}
	}

	cap := SanitizeAgentCapability(api.AgentCapability{
		Enabled:       cfg.Enabled,
		Available:     true,
		Protocol:      config.AgentProtocolACP,
		DefaultModel:  defModel,
		DefaultEffort: defEffort,
		CatalogStatus: "ready",
		Models:        mergedModels,
	})
	return cap, info, nil
}

// Probe implements Driver.Probe via ACP JSON-RPC initialize handshake.
func (d *ACPDriver) Probe(ctx context.Context, cfg config.AgentConfig) (api.AgentCapability, error) {
	cap, _, err := d.ProbeWithInfo(ctx, cfg)
	return cap, err
}

// Execute runs a controlled task over ACP JSON-RPC 2.0 stdio with sanitized environment,
// AHUB_RESULT_FILE 0700 sandbox, streaming session/update translation, permission handling,
// and session/cancel + process-group/Job-Object cancellation.
func (d *ACPDriver) Execute(ctx context.Context, spec RunSpec, sink EventSink) Result {
	startedAt := time.Now()
	resultFile, env, cleanupSandbox, err := prepareRunSandbox(spec)
	if err != nil {
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "SPAWN_FAILED",
			ErrorMessage: err.Error(),
		}
	}
	defer cleanupSandbox()

	timeout := spec.effectiveTimeout()
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	agentName := spec.effectiveAgentName()
	bin := resolveCLIBinary(agentName, spec.AgentConfig)
	workdir := spec.effectiveWorkdir()

	cmd := exec.Command(bin, buildACPExecArgs(agentName, spec.Run, spec.AgentConfig)...)
	cmd.Dir = workdir
	cmd.Env = env

	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "SPAWN_FAILED",
			ErrorMessage: fmt.Sprintf("acp stdin pipe: %v", err),
		}
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdinPipe.Close()
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "SPAWN_FAILED",
			ErrorMessage: err.Error(),
		}
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdinPipe.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "SPAWN_FAILED",
			ErrorMessage: err.Error(),
		}
	}
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW

	proc, err := startManagedProcess(cmd)
	if err != nil {
		_ = stdinPipe.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		return Result{
			Status:       "failed",
			DurationMs:   time.Since(startedAt).Milliseconds(),
			ErrorCode:    "SPAWN_FAILED",
			ErrorMessage: err.Error(),
		}
	}
	defer proc.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()

	emitEvent := func(kind string, payload map[string]interface{}) {
		if sink != nil {
			sink.OnEvent(kind, payload)
		}
	}

	var mu sync.Mutex
	var outputBuf strings.Builder
	var rawStderrLines []string
	var rawStderrBytes int
	var sessionID string
	var resolvedModel string
	var resolvedEffort string

	stderrDone := make(chan struct{})
	go func() {
		defer close(stderrDone)
		_ = ReadLinesBounded(stderrR, func(line []byte) {
			trimmed := strings.TrimSpace(string(line))
			if trimmed == "" {
				return
			}
			mu.Lock()
			if rawStderrBytes < maxRawStderrCaptureBytes {
				sepBytes := 0
				if len(rawStderrLines) > 0 {
					sepBytes = 1
				}
				remaining := maxRawStderrCaptureBytes - rawStderrBytes - sepBytes
				if remaining > 0 {
					captured := trimmed
					if len(captured) > remaining {
						captured = truncateUTF8Bytes(captured, remaining)
					}
					if captured != "" {
						rawStderrLines = append(rawStderrLines, captured)
						rawStderrBytes += len(captured) + sepBytes
					}
				}
			}
			mu.Unlock()
			emitEvent("stderr_warn", map[string]interface{}{"line": truncateStr(trimmed, 1024)})
		})
	}()

	coalescer := newACPChunkCoalescer(emitEvent, acpChunkCoalesceInterval, acpChunkCoalesceMaxBytes)
	defer coalescer.Close()

	var conn *acpStdioConn
	onNotification := func(method string, params json.RawMessage) {
		if method != "session/update" {
			return
		}
		handleACPSessionUpdate(params, &mu, &outputBuf, coalescer, emitEvent)
	}
	onRequest := func(id json.RawMessage, method string, params json.RawMessage) {
		if method == "session/request_permission" {
			coalescer.Flush()
			handleACPPermissionRequest(conn, id, params, spec.Run.Sandbox, emitEvent)
			return
		}
		_ = conn.replyError(id, -32601, fmt.Sprintf("method %q not supported by ahub ACP client", method))
	}
	conn = newACPStdioConn(stdinPipe, stdoutR, onNotification, onRequest)

	waitDone := make(chan error, 1)
	go func() {
		waitDone <- cmd.Wait()
	}()

	shutdownChild := func(sendCancel bool, killGrace time.Duration) {
		if sendCancel {
			mu.Lock()
			sid := sessionID
			mu.Unlock()
			if sid != "" {
				_ = conn.notify("session/cancel", map[string]interface{}{"sessionId": sid})
			}
		}
		conn.closeStdin()
		grace := acpCancelGraceTimeout
		if !sendCancel {
			grace = d.cleanExitGrace
			if grace <= 0 {
				grace = acpCleanExitGraceTimeout
			}
		}
		graceTimer := time.NewTimer(grace)
		defer graceTimer.Stop()
		select {
		case <-waitDone:
			// Sweep any lingering grandchildren in the child's process group / Job Object.
			proc.Kill(killGrace)
		case <-graceTimer.C:
			proc.Kill(killGrace)
			waitTimer := time.NewTimer(3 * time.Second)
			defer waitTimer.Stop()
			select {
			case <-waitDone:
			case <-waitTimer.C:
			}
		}
		_ = stdoutR.Close()
		_ = stderrR.Close()
		readerTimer := time.NewTimer(1 * time.Second)
		defer readerTimer.Stop()
		select {
		case <-conn.readerDone:
		case <-readerTimer.C:
		}
		stderrTimer := time.NewTimer(1 * time.Second)
		defer stderrTimer.Stop()
		select {
		case <-stderrDone:
		case <-stderrTimer.C:
		}
	}

	buildContextAbortResult := func() Result {
		shutdownChild(true, 5*time.Second)
		coalescer.Close()
		durationMs := time.Since(startedAt).Milliseconds()
		mu.Lock()
		out := outputBuf.String()
		sid := sessionID
		rm := resolvedModel
		re := resolvedEffort
		mu.Unlock()

		if errors.Is(ctx.Err(), context.Canceled) {
			return Result{
				Status:          "cancelled",
				NativeSessionID: sid,
				ResolvedModel:   rm,
				ResolvedEffort:  re,
				Summary:         buildSummary(out, "Cancelled by user"),
				OutputMD:        out,
				OutputBytes:     len(out),
				DurationMs:      durationMs,
				ErrorCode:       "CANCELLED",
				ErrorMessage:    "Cancelled by hub.abort",
			}
		}
		timeoutSec := int(timeout.Seconds())
		if spec.Run.TimeoutSec > 0 {
			timeoutSec = spec.Run.TimeoutSec
		}
		return Result{
			Status:          "failed",
			NativeSessionID: sid,
			ResolvedModel:   rm,
			ResolvedEffort:  re,
			Summary:         buildSummary(out, "Execution timed out"),
			OutputMD:        out,
			OutputBytes:     len(out),
			DurationMs:      durationMs,
			ErrorCode:       "RUN_TIMEOUT",
			ErrorMessage:    fmt.Sprintf("Execution exceeded timeout (%ds)", timeoutSec),
		}
	}

	buildFailureResult := func(code, errMsg string) Result {
		shutdownChild(false, 2*time.Second)
		coalescer.Close()
		durationMs := time.Since(startedAt).Milliseconds()
		mu.Lock()
		out := outputBuf.String()
		sid := sessionID
		rm := resolvedModel
		re := resolvedEffort
		if out == "" && len(rawStderrLines) > 0 {
			out = strings.Join(rawStderrLines, "\n")
		}
		if errMsg == "" && len(rawStderrLines) > 0 {
			errMsg = rawStderrLines[len(rawStderrLines)-1]
		}
		mu.Unlock()

		return Result{
			Status:          "failed",
			NativeSessionID: sid,
			ResolvedModel:   rm,
			ResolvedEffort:  re,
			Summary:         buildSummary(out, errMsg),
			OutputMD:        out,
			OutputBytes:     len(out),
			DurationMs:      durationMs,
			ErrorCode:       code,
			ErrorMessage:    truncateStr(errMsg, 2000),
		}
	}

	// Step 1: initialize
	clientVer := firstNonEmptyStr(spec.ClientVersion, d.clientVersion, "dev")
	initRaw, initRPCErr, initCallErr := conn.call(runCtx, "initialize", map[string]interface{}{
		"protocolVersion":    acpProtocolVersion,
		"clientCapabilities": map[string]interface{}{},
		"clientInfo": map[string]interface{}{
			"name":    acpDefaultClientName,
			"version": clientVer,
		},
	})
	if initCallErr != nil {
		if runCtx.Err() != nil {
			return buildContextAbortResult()
		}
		return buildFailureResult("AGENT_ERROR", fmt.Sprintf("acp initialize failed: %v", initCallErr))
	}
	if initRPCErr != nil {
		return buildFailureResult("AGENT_ERROR", fmt.Sprintf("acp initialize error (%d): %s", initRPCErr.Code, initRPCErr.Message))
	}

	var initRes acpInitializeResult
	if err := json.Unmarshal(initRaw, &initRes); err != nil {
		return buildFailureResult("AGENT_ERROR", fmt.Sprintf("acp initialize decode: %v", err))
	}
	canLoadSession := initRes.AgentCapabilities != nil && initRes.AgentCapabilities.LoadSession
	initPayload := map[string]interface{}{
		"stage":            "acp_initialized",
		"protocol_version": initRes.ProtocolVersion,
	}
	if initRes.AgentInfo != nil {
		if initRes.AgentInfo.Name != "" {
			initPayload["agent_name"] = initRes.AgentInfo.Name
		}
		if initRes.AgentInfo.Version != "" {
			initPayload["agent_version"] = initRes.AgentInfo.Version
		}
	}
	emitEvent("status", initPayload)

	// Step 2: session/load (when resuming with loadSession capability) or session/new
	existingSess := resolveRunNativeSession(spec.Run)
	var sessRaw json.RawMessage
	var sessRPCErr *acpRPCError
	var sessCallErr error
	if existingSess != "" && canLoadSession {
		sessRaw, sessRPCErr, sessCallErr = conn.call(runCtx, "session/load", map[string]interface{}{
			"sessionId":  existingSess,
			"cwd":        workdir,
			"mcpServers": []interface{}{},
		})
	} else {
		sessRaw, sessRPCErr, sessCallErr = conn.call(runCtx, "session/new", map[string]interface{}{
			"cwd":        workdir,
			"mcpServers": []interface{}{},
		})
	}
	if sessCallErr != nil {
		if runCtx.Err() != nil {
			return buildContextAbortResult()
		}
		return buildFailureResult("AGENT_ERROR", fmt.Sprintf("acp session setup failed: %v", sessCallErr))
	}
	if sessRPCErr != nil {
		return buildFailureResult("AGENT_ERROR", fmt.Sprintf("acp session error (%d): %s", sessRPCErr.Code, sessRPCErr.Message))
	}

	var sessRes acpSessionResult
	if len(sessRaw) > 0 && string(sessRaw) != "null" {
		_ = json.Unmarshal(sessRaw, &sessRes)
	}
	activeSessionID := strings.TrimSpace(sessRes.SessionID)
	if activeSessionID == "" && existingSess != "" && canLoadSession {
		activeSessionID = existingSess
	}
	if activeSessionID == "" {
		return buildFailureResult("AGENT_ERROR", "acp session setup returned empty sessionId")
	}

	var modelConfigOptionID string
	var currentModel string
	var modelOptions []acpConfigOptionEntry
	var sandboxConfigOptionID string
	var currentSandbox string
	var sandboxOptions []acpConfigOptionEntry
	var modeConfigOptionID string
	var currentMode string
	var modeOptions []acpConfigOptionEntry

	for _, opt := range sessRes.ConfigOptions {
		switch {
		case opt.Category == "model" || opt.ID == "model":
			if modelConfigOptionID == "" {
				modelConfigOptionID = opt.ID
				currentModel = opt.currentValueString()
				modelOptions = opt.Options
			}
		case opt.Category == "sandbox" || opt.ID == "sandbox":
			if sandboxConfigOptionID == "" {
				sandboxConfigOptionID = opt.ID
				currentSandbox = opt.currentValueString()
				sandboxOptions = opt.Options
			}
		case opt.Category == "mode" || opt.ID == "mode":
			if modeConfigOptionID == "" {
				modeConfigOptionID = opt.ID
				currentMode = opt.currentValueString()
				modeOptions = opt.Options
			}
		}
	}
	if currentModel == "" {
		_, currentModel = parseACPModelsRaw(sessRes.Models)
	}

	thoughtConfigOptionID, currentEffort, allowedEfforts, rawThoughtValues := extractACPThoughtOption(sessRes.ConfigOptions)
	requestedModel, requestedEffort := resolveCLIModelAndEffort(agentName, spec.Run, spec.AgentConfig)
	if agentName == "agy" && requestedModel != "" && len(modelOptions) > 0 && !optionEntryContains(modelOptions, requestedModel) {
		if stem, suf, hasSuf := SplitAgyEffortSuffix(requestedModel); hasSuf && optionEntryContains(modelOptions, stem) {
			requestedModel = stem
			if requestedEffort == "" {
				requestedEffort = suf
			}
		} else if base, _, known := resolveKnownAgyFamily(requestedModel); known && optionEntryContains(modelOptions, base) {
			requestedModel = base
		}
	}

	if requestedModel != "" && requestedModel != currentModel {
		if modelConfigOptionID != "" {
			_, setRPCErr, setCallErr := conn.call(runCtx, "session/set_config_option", map[string]interface{}{
				"sessionId": activeSessionID,
				"configId":  modelConfigOptionID,
				"value":     requestedModel,
			})
			if setCallErr == nil && setRPCErr == nil {
				currentModel = requestedModel
			}
		} else {
			_, setRPCErr, setCallErr := conn.call(runCtx, "session/set_model", map[string]interface{}{
				"sessionId": activeSessionID,
				"modelId":   requestedModel,
			})
			if setCallErr == nil && setRPCErr == nil {
				currentModel = requestedModel
			}
		}
	}

	if requestedEffort != "" && requestedEffort != "auto" && thoughtConfigOptionID != "" && requestedEffort != currentEffort {
		effortSupported := len(rawThoughtValues) == 0 ||
			sliceContains(allowedEfforts, requestedEffort) ||
			sliceContains(rawThoughtValues, requestedEffort)
		if effortSupported {
			_, setRPCErr, setCallErr := conn.call(runCtx, "session/set_config_option", map[string]interface{}{
				"sessionId": activeSessionID,
				"configId":  thoughtConfigOptionID,
				"value":     requestedEffort,
			})
			if setCallErr == nil && setRPCErr == nil {
				currentEffort = requestedEffort
			}
		}
	}

	if sandboxConfigOptionID != "" {
		wantSandbox := "false"
		if spec.Run.Sandbox {
			wantSandbox = "true"
		}
		if wantSandbox != currentSandbox && (len(sandboxOptions) == 0 || optionEntryContains(sandboxOptions, wantSandbox)) {
			_, setRPCErr, setCallErr := conn.call(runCtx, "session/set_config_option", map[string]interface{}{
				"sessionId": activeSessionID,
				"configId":  sandboxConfigOptionID,
				"value":     wantSandbox,
			})
			if spec.Run.Sandbox && (setCallErr != nil || setRPCErr != nil) {
				if setCallErr != nil && runCtx.Err() != nil {
					return buildContextAbortResult()
				}
				if setRPCErr != nil {
					return buildFailureResult("SANDBOX_UNSUPPORTED", fmt.Sprintf("acp sandbox rejected (%d): %s", setRPCErr.Code, setRPCErr.Message))
				}
				return buildFailureResult("SANDBOX_UNSUPPORTED", fmt.Sprintf("acp sandbox setup failed: %v", setCallErr))
			}
		}
	}

	if wantMode := selectACPSandboxMode(currentMode, modeOptions, spec.Run.Sandbox); modeConfigOptionID != "" && wantMode != "" && wantMode != currentMode {
		_, _, _ = conn.call(runCtx, "session/set_config_option", map[string]interface{}{
			"sessionId": activeSessionID,
			"configId":  modeConfigOptionID,
			"value":     wantMode,
		})
	}

	mu.Lock()
	sessionID = activeSessionID
	if currentModel != "" {
		resolvedModel = currentModel
	} else if requestedModel != "" {
		resolvedModel = requestedModel
	}
	if currentEffort != "" {
		resolvedEffort = currentEffort
	} else if requestedEffort != "" && requestedEffort != "auto" {
		resolvedEffort = requestedEffort
	}
	curResolvedModel := resolvedModel
	curResolvedEffort := resolvedEffort
	mu.Unlock()

	if sink != nil && (curResolvedModel != "" || curResolvedEffort != "") {
		sink.OnState("running", "", curResolvedModel, curResolvedEffort)
	}

	sessPayload := map[string]interface{}{
		"stage":      "session",
		"session_id": activeSessionID,
		"cwd":        workdir,
		"protocol":   config.AgentProtocolACP,
	}
	if curResolvedModel != "" {
		sessPayload["resolved_model"] = curResolvedModel
	}
	if curResolvedEffort != "" {
		sessPayload["resolved_effort"] = curResolvedEffort
	}
	emitEvent("status", sessPayload)

	// Step 3: session/prompt
	promptRaw, promptRPCErr, promptCallErr := conn.call(runCtx, "session/prompt", map[string]interface{}{
		"sessionId": activeSessionID,
		"prompt": []map[string]interface{}{
			{"type": "text", "text": spec.Run.Prompt},
		},
	})
	if promptCallErr != nil {
		if runCtx.Err() != nil {
			return buildContextAbortResult()
		}
		return buildFailureResult("AGENT_ERROR", fmt.Sprintf("acp session/prompt failed: %v", promptCallErr))
	}
	if promptRPCErr != nil {
		return buildFailureResult("AGENT_ERROR", fmt.Sprintf("acp session/prompt error (%d): %s", promptRPCErr.Code, promptRPCErr.Message))
	}

	var promptRes acpPromptResult
	if len(promptRaw) > 0 && string(promptRaw) != "null" {
		_ = json.Unmarshal(promptRaw, &promptRes)
	}

	coalescer.Flush()

	turnEndPayload := map[string]interface{}{}
	if promptRes.StopReason != "" {
		turnEndPayload["stop_reason"] = promptRes.StopReason
	}
	if curResolvedModel != "" {
		turnEndPayload["resolved_model"] = curResolvedModel
	}
	if curResolvedEffort != "" {
		turnEndPayload["resolved_effort"] = curResolvedEffort
	}
	emitEvent("turn_end", turnEndPayload)

	shutdownChild(false, 2*time.Second)
	coalescer.Close()
	durationMs := time.Since(startedAt).Milliseconds()

	mu.Lock()
	outputMD := outputBuf.String()
	finalSid := sessionID
	finalModel := resolvedModel
	finalEffort := resolvedEffort
	mu.Unlock()

	if strings.EqualFold(promptRes.StopReason, "cancelled") {
		return Result{
			Status:          "cancelled",
			NativeSessionID: finalSid,
			ResolvedModel:   finalModel,
			ResolvedEffort:  finalEffort,
			Summary:         buildSummary(outputMD, "Cancelled"),
			OutputMD:        outputMD,
			OutputBytes:     len(outputMD),
			DurationMs:      durationMs,
			ErrorCode:       "CANCELLED",
			ErrorMessage:    "ACP session cancelled",
		}
	}

	structuredResult, resultErr := readResultFile(resultFile)

	return Result{
		Status:           "done",
		NativeSessionID:  finalSid,
		ResolvedModel:    finalModel,
		ResolvedEffort:   finalEffort,
		Summary:          buildSummary(outputMD, "Completed"),
		OutputMD:         outputMD,
		OutputBytes:      len(outputMD),
		DurationMs:       durationMs,
		StructuredResult: structuredResult,
		ResultError:      resultErr,
	}
}

type acpChunkCoalescer struct {
	mu       sync.Mutex
	emit     func(kind string, payload map[string]interface{})
	interval time.Duration
	maxBytes int
	kind     string
	buf      strings.Builder
	timer    *time.Timer
	closed   bool
}

func newACPChunkCoalescer(emit func(kind string, payload map[string]interface{}), interval time.Duration, maxBytes int) *acpChunkCoalescer {
	if interval <= 0 {
		interval = acpChunkCoalesceInterval
	}
	if maxBytes <= 0 {
		maxBytes = acpChunkCoalesceMaxBytes
	}
	return &acpChunkCoalescer{
		emit:     emit,
		interval: interval,
		maxBytes: maxBytes,
	}
}

func (c *acpChunkCoalescer) Add(stage, text string) {
	if c == nil || text == "" {
		return
	}
	var flushKind, flushText string
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	if c.kind != "" && c.kind != stage {
		flushKind, flushText = c.drainLocked()
	}
	c.kind = stage
	c.buf.WriteString(text)
	if c.buf.Len() >= c.maxBytes {
		k2, t2 := c.drainLocked()
		c.mu.Unlock()
		c.emitCoalesced(flushKind, flushText)
		c.emitCoalesced(k2, t2)
		return
	}
	if c.timer == nil {
		c.timer = time.AfterFunc(c.interval, c.Flush)
	}
	c.mu.Unlock()
	c.emitCoalesced(flushKind, flushText)
}

func (c *acpChunkCoalescer) Flush() {
	if c == nil {
		return
	}
	c.mu.Lock()
	kind, text := c.drainLocked()
	c.mu.Unlock()
	c.emitCoalesced(kind, text)
}

func (c *acpChunkCoalescer) Close() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.closed = true
	kind, text := c.drainLocked()
	c.mu.Unlock()
	c.emitCoalesced(kind, text)
}

func (c *acpChunkCoalescer) drainLocked() (string, string) {
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
	if c.buf.Len() == 0 {
		c.kind = ""
		return "", ""
	}
	kind := c.kind
	text := c.buf.String()
	c.kind = ""
	c.buf.Reset()
	return kind, text
}

func (c *acpChunkCoalescer) emitCoalesced(stage, text string) {
	if c.emit == nil || text == "" {
		return
	}
	switch stage {
	case "text_delta":
		c.emit("status", map[string]interface{}{
			"stage": "text_delta",
			"delta": truncateStr(text, 512),
		})
	case "thought":
		if trimmed := strings.TrimSpace(text); trimmed != "" {
			c.emit("status", map[string]interface{}{
				"stage":   "thought",
				"summary": truncateStr(trimmed, 512),
			})
		}
	}
}

func handleACPSessionUpdate(
	rawParams json.RawMessage,
	mu *sync.Mutex,
	outputBuf *strings.Builder,
	coalescer *acpChunkCoalescer,
	emitEvent func(kind string, payload map[string]interface{}),
) {
	var params acpSessionUpdateParams
	if err := json.Unmarshal(rawParams, &params); err != nil || len(params.Update) == 0 {
		return
	}
	var update map[string]interface{}
	if err := json.Unmarshal(params.Update, &update); err != nil {
		return
	}
	updateKind, _ := stringField(update, "sessionUpdate", "type")

	switch updateKind {
	case "agent_message_chunk":
		text := extractACPContentText(update["content"])
		if text == "" {
			if t, ok := update["text"].(string); ok {
				text = t
			}
		}
		if text != "" {
			mu.Lock()
			outputBuf.WriteString(text)
			mu.Unlock()
			coalescer.Add("text_delta", text)
		}

	case "agent_thought_chunk":
		text := extractACPContentText(update["content"])
		if text == "" {
			if t, ok := update["text"].(string); ok {
				text = t
			}
		}
		if text != "" {
			coalescer.Add("thought", text)
		}

	case "tool_call":
		coalescer.Flush()
		toolCallID, _ := stringField(update, "toolCallId", "id")
		title, _ := stringField(update, "title", "name")
		kind, _ := stringField(update, "kind")
		status, _ := stringField(update, "status")
		toolName := firstNonEmptyStr(title, kind, "tool")
		rawInput, _ := update["rawInput"].(map[string]interface{})
		payload := buildCompactToolUsePayload(toolName, toolCallID, rawInput)
		payload["stage"] = "tool_call"
		if kind != "" {
			payload["kind"] = kind
		}
		if status != "" {
			payload["status"] = status
		}
		emitEvent("tool_use", payload)

	case "tool_call_update":
		coalescer.Flush()
		toolCallID, _ := stringField(update, "toolCallId", "id")
		title, _ := stringField(update, "title", "name")
		status, _ := stringField(update, "status")
		if strings.EqualFold(status, "failed") || strings.EqualFold(status, "error") {
			errLine := extractACPContentText(update["content"])
			if errLine == "" {
				errLine = extractErrorMessage(update["rawOutput"])
			}
			if errLine == "" {
				errLine = firstNonEmptyStr(title, "tool") + " failed"
			}
			payload := map[string]interface{}{
				"stage": "tool_result",
				"line":  truncateStr(errLine, 512),
			}
			if toolCallID != "" {
				payload["tool_call_id"] = toolCallID
			}
			emitEvent("stderr_warn", payload)
			return
		}
		if status == "" && title == "" {
			return
		}
		payload := map[string]interface{}{"stage": "tool_result"}
		if toolCallID != "" {
			payload["tool_call_id"] = toolCallID
		}
		if title != "" {
			payload["tool"] = title
		}
		if status != "" {
			payload["status"] = status
		}
		emitEvent("status", payload)

	case "plan":
		coalescer.Flush()
		entriesCount := 0
		if entries, ok := update["entries"].([]interface{}); ok {
			entriesCount = len(entries)
		}
		emitEvent("status", map[string]interface{}{
			"stage":   "plan",
			"entries": entriesCount,
		})

	case "current_mode_update":
		coalescer.Flush()
		modeID, _ := stringField(update, "currentModeId", "modeId")
		payload := map[string]interface{}{"stage": "current_mode_update"}
		if modeID != "" {
			payload["mode_id"] = modeID
		}
		emitEvent("status", payload)
	}
}

func extractACPContentText(raw interface{}) string {
	switch v := raw.(type) {
	case string:
		return v
	case map[string]interface{}:
		blockType, _ := stringField(v, "type")
		if blockType != "" && blockType != "text" {
			return ""
		}
		if t, ok := v["text"].(string); ok {
			return t
		}
	case []interface{}:
		var sb strings.Builder
		for _, item := range v {
			if txt := extractACPContentText(item); txt != "" {
				sb.WriteString(txt)
			}
		}
		return sb.String()
	}
	return ""
}

func handleACPPermissionRequest(
	conn *acpStdioConn,
	id json.RawMessage,
	rawParams json.RawMessage,
	sandbox bool,
	emitEvent func(kind string, payload map[string]interface{}),
) {
	var req acpPermissionRequest
	if err := json.Unmarshal(rawParams, &req); err != nil {
		_ = conn.replyResult(id, map[string]interface{}{
			"outcome": map[string]interface{}{"outcome": "cancelled"},
		})
		return
	}

	toolName := ""
	if req.ToolCall != nil {
		toolName, _ = stringField(req.ToolCall, "title", "kind", "toolCallId")
	}

	var chosen string
	if !sandbox {
		chosen = pickACPPermissionOption(req.Options, "allow_once", "allow_always", "allow")
		payload := map[string]interface{}{
			"stage": "permission_auto_approved",
		}
		if toolName != "" {
			payload["tool"] = toolName
		}
		if chosen != "" {
			payload["option_id"] = chosen
		}
		emitEvent("status", payload)
	} else {
		chosen = pickACPPermissionOption(req.Options, "reject_once", "reject_always", "reject")
		payload := map[string]interface{}{
			"stage": "permission_rejected_sandbox",
		}
		if toolName != "" {
			payload["tool"] = toolName
		}
		if chosen != "" {
			payload["option_id"] = chosen
		}
		emitEvent("status", payload)
	}

	if chosen != "" {
		_ = conn.replyResult(id, map[string]interface{}{
			"outcome": map[string]interface{}{
				"outcome":  "selected",
				"optionId": chosen,
			},
		})
		return
	}
	_ = conn.replyResult(id, map[string]interface{}{
		"outcome": map[string]interface{}{
			"outcome": "cancelled",
		},
	})
}

func pickACPPermissionOption(options []acpPermissionOption, primaryKind, secondaryKind, fallbackSubstr string) string {
	for _, opt := range options {
		if strings.EqualFold(strings.TrimSpace(opt.Kind), primaryKind) && strings.TrimSpace(opt.OptionID) != "" {
			return opt.OptionID
		}
	}
	for _, opt := range options {
		if strings.EqualFold(strings.TrimSpace(opt.Kind), secondaryKind) && strings.TrimSpace(opt.OptionID) != "" {
			return opt.OptionID
		}
	}
	for _, opt := range options {
		if strings.TrimSpace(opt.OptionID) == "" {
			continue
		}
		if strings.Contains(strings.ToLower(opt.Kind), fallbackSubstr) || strings.Contains(strings.ToLower(opt.OptionID), fallbackSubstr) {
			return opt.OptionID
		}
	}
	return ""
}
