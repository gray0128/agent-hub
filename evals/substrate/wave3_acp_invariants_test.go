package substrate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

func startCustomAgentsDaemon(
	t *testing.T,
	h *testHarness,
	nodeID, nodeToken, projectRoot string,
	maxConcurrency int,
	agents map[string]config.AgentConfig,
	extraEnv ...string,
) *exec.Cmd {
	t.Helper()
	cfgPath := filepath.Join(h.tmpDir, fmt.Sprintf("node-%s-%d.json", nodeID, time.Now().UnixNano()))
	cfg := config.NodeConfig{
		NodeID:               nodeID,
		DisplayName:          nodeID,
		HubURL:               h.hubURL,
		Token:                nodeToken,
		MaxConcurrency:       maxConcurrency,
		HeartbeatIntervalSec: 1,
		ProjectRoots:         []string{projectRoot},
		SkipDirs:             []string{"node_modules", ".git"},
		Agents:               agents,
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		t.Fatalf("marshal node config %s: %v", nodeID, err)
	}
	if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
		t.Fatalf("write node config %s: %v", nodeID, err)
	}

	logBuf := &lockedBuffer{}
	cmd := exec.Command(h.ahubBin, "node", "serve", "--config", cfgPath)
	env := append(os.Environ(),
		"AHUB_CONFIG_DIR="+h.configDir,
		"AHUB_FAKEAGENT_LOG="+h.fakeLogPath,
		"AHUB_TOKEN="+nodeToken,
		"AWS_SECRET_ACCESS_KEY=aws_secret_should_be_stripped",
	)
	env = append(env, extraEnv...)
	cmd.Env = env
	cmd.Stdout = logBuf
	cmd.Stderr = logBuf
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start custom daemon %s: %v", nodeID, err)
	}

	h.mu.Lock()
	h.daemons = append(h.daemons, cmd)
	if h.daemonLogs == nil {
		h.daemonLogs = make(map[string]*lockedBuffer)
	}
	h.daemonLogs[nodeID] = logBuf
	h.mu.Unlock()

	client := api.NewClient(h.hubURL, h.adminToken)
	deadline := time.Now().Add(10 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		nodes, err := client.ListNodes(ctx, true)
		cancel()
		if err == nil {
			for _, n := range nodes {
				if n.ID == nodeID && n.Status == "online" {
					return cmd
				}
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("custom node %s did not come online within 10s; log:\n%s", nodeID, logBuf.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func waitNodeAgentCapabilityReady(
	t *testing.T,
	h *testHarness,
	nodeID, agentName, wantProtocol string,
	timeout time.Duration,
) api.AgentCapability {
	t.Helper()
	deadline := time.Now().Add(timeout)
	type nodeCapsSnapshot struct {
		ID           string `json:"id"`
		Capabilities struct {
			Agents map[string]api.AgentCapability `json:"agents"`
		} `json:"capabilities"`
	}
	var lastNodes []nodeCapsSnapshot
	for {
		st, raw := h.doJSON(http.MethodGet, "/api/v1/nodes", h.adminToken, nil)
		if st == http.StatusOK {
			var resp struct {
				OK    bool               `json:"ok"`
				Nodes []nodeCapsSnapshot `json:"nodes"`
			}
			if json.Unmarshal(raw, &resp) == nil && resp.OK {
				lastNodes = resp.Nodes
				for _, n := range resp.Nodes {
					if n.ID != nodeID {
						continue
					}
					if cap, ok := n.Capabilities.Agents[agentName]; ok &&
						cap.Enabled &&
						cap.Available &&
						cap.CatalogStatus == "ready" &&
						cap.Protocol == wantProtocol {
						return cap
					}
				}
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for node %s agent %s (protocol=%s) ready; nodes=%+v", nodeID, agentName, wantProtocol, lastNodes)
		}
		time.Sleep(120 * time.Millisecond)
	}
}

func waitNodeStatus(t *testing.T, h *testHarness, nodeID, wantStatus string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	var lastStatus string
	for {
		st, raw := h.doJSON(http.MethodGet, "/api/v1/nodes", h.adminToken, nil)
		if st == http.StatusOK {
			var resp struct {
				OK    bool             `json:"ok"`
				Nodes []api.NodeRecord `json:"nodes"`
			}
			if json.Unmarshal(raw, &resp) == nil && resp.OK {
				for _, n := range resp.Nodes {
					if n.ID == nodeID {
						lastStatus = n.Status
						if n.Status == wantStatus {
							return
						}
					}
				}
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for node %s status=%s (last=%q)", nodeID, wantStatus, lastStatus)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// TestInvariant_Wave3_CustomAgentAndACPPilot validates RFC-0003 Wave 3 (D4-B / A1 / S1):
// 1. Custom dynamic agent (custom-acp, protocol="acp") registered via node.json alongside CLI agents
// 2. End-to-end ACP execution, streaming session/update events, and session/load thread resume
// 3. Fail-Closed dynamic agent allowlist (online & offline persisted capabilities fallback)
// 4. ACPDriver parity with Substrate I-5 (grandchild kill <= 6s), I-6 (env sanitization), and I-17 (AHUB_RESULT_FILE sandbox & cleanup)
func TestInvariant_Wave3_CustomAgentAndACPPilot(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)

	wsRoot := filepath.Join(h.tmpDir, "workspaces", "acp-root")
	projDir := h.makeWorkspaceDir(filepath.Join("acp-root", "proj-acp"))
	resultTmp := filepath.Join(h.tmpDir, "acp-result-tmp")
	if err := os.MkdirAll(resultTmp, 0o700); err != nil {
		t.Fatalf("mkdir resultTmp: %v", err)
	}

	acpLogPath := filepath.Join(h.tmpDir, "acp-fakeagent.jsonl")
	nodeTok := h.createKey("acp-node-key", "node", "acp-node", []string{"acp-node"}, 0)
	agentsCfg := map[string]config.AgentConfig{
		"agy": {
			Enabled:  true,
			Protocol: config.AgentProtocolCLI,
			Command:  h.fakeAgentBin,
		},
		"custom-acp": {
			Enabled:  true,
			Protocol: config.AgentProtocolACP,
			Command:  h.fakeAgentBin,
			Args:     []string{"--acp", "--log", acpLogPath},
		},
	}

	daemonCmd := startCustomAgentsDaemon(
		t,
		h,
		"acp-node",
		nodeTok,
		wsRoot,
		2,
		agentsCfg,
		"TMPDIR="+resultTmp,
	)

	// 1) Verify GET /api/v1/nodes reports custom-acp with protocol="acp", available=true, catalog_status="ready"
	acpCap := waitNodeAgentCapabilityReady(t, h, "acp-node", "custom-acp", config.AgentProtocolACP, 10*time.Second)
	if acpCap.DefaultModel != "fake-acp/model-default" || len(acpCap.Models) < 2 {
		t.Fatalf("expected custom-acp probed model catalog, got %+v", acpCap)
	}
	cliCap := waitNodeAgentCapabilityReady(t, h, "acp-node", "agy", config.AgentProtocolCLI, 10*time.Second)
	if !cliCap.Available {
		t.Fatalf("expected coexisting CLI agent agy available, got %+v", cliCap)
	}

	// 2) End-to-end custom-acp scheduling + streaming session/update events + session/load thread resume
	t.Run("CustomACP_ExecuteAndSessionLoadResume", func(t *testing.T) {
		r1Prompt := `{"response":"ACP_ROUND_1_DONE","directives":[{"op":"emit_ndjson","count":4,"kind":"tool_use"}]}`
		r1 := h.mustRunCLIJSON(
			r1Prompt,
			"run", "--node", "acp-node", "--dir", "proj-acp", "--agent", "custom-acp", "--model", "fake-acp/model-fast", "--wait", "15s", "-",
		)
		if r1.Status != "done" {
			t.Fatalf("expected custom-acp round 1 done, got %+v", r1)
		}
		if r1.Agent != "custom-acp" {
			t.Fatalf("expected agent=custom-acp, got %q", r1.Agent)
		}
		if r1.NativeSessionID == nil || !strings.HasPrefix(*r1.NativeSessionID, "acp_sess_") {
			t.Fatalf("expected acp_sess_* native_session_id, got %v", r1.NativeSessionID)
		}
		if r1.ResolvedModel != "fake-acp/model-fast" {
			t.Fatalf("expected resolved_model=fake-acp/model-fast via session/set_config_option, got %q", r1.ResolvedModel)
		}
		if !strings.Contains(r1.OutputPreview, "ACP_ROUND_1_DONE") {
			t.Fatalf("expected ACP_ROUND_1_DONE in output preview, got %q", r1.OutputPreview)
		}

		// Verify run_events persisted monotonically from ACP session/update notifications
		st, evRaw := h.doJSON(http.MethodGet, "/api/v1/runs/"+r1.ID+"/events?after_seq=0&limit=50", h.adminToken, nil)
		if st != http.StatusOK {
			t.Fatalf("GET run events failed (%d): %s", st, string(evRaw))
		}
		var evResp struct {
			Events []struct {
				Seq  int    `json:"seq"`
				Kind string `json:"kind"`
			} `json:"events"`
		}
		if err := json.Unmarshal(evRaw, &evResp); err != nil {
			t.Fatalf("decode events: %v", err)
		}
		toolCount := 0
		for i, ev := range evResp.Events {
			if ev.Seq != i+1 {
				t.Fatalf("event seq gap at index %d: got %d want %d", i, ev.Seq, i+1)
			}
			if ev.Kind == "tool_use" {
				toolCount++
			}
		}
		if toolCount < 4 {
			t.Fatalf("expected >=4 tool_use events from ACP session/update, got %d (%+v)", toolCount, evResp.Events)
		}

		// Round 2 in same thread -> must invoke ACP session/load with r1.NativeSessionID
		r2 := h.mustRunCLIJSON("acp round two follow-up", "run", "--thread", r1.ThreadID, "--wait", "15s", "-")
		if r2.Status != "done" {
			t.Fatalf("expected custom-acp round 2 done, got %+v", r2)
		}
		wantPassed := "passed_session=" + *r1.NativeSessionID
		if !strings.Contains(r2.OutputPreview, wantPassed) || !strings.Contains(r2.OutputPreview, "resumed=true") {
			t.Fatalf("expected round 2 ACP session/load resume (%s, resumed=true), got %q", wantPassed, r2.OutputPreview)
		}
		if r2.NativeSessionID == nil || *r2.NativeSessionID != *r1.NativeSessionID {
			t.Fatalf("expected round 2 native_session_id preserved (%s), got %v", *r1.NativeSessionID, r2.NativeSessionID)
		}

		logBytes, err := os.ReadFile(acpLogPath)
		if err != nil {
			t.Fatalf("read ACP fakeagent log: %v", err)
		}
		if !strings.Contains(string(logBytes), `"method":"session/load"`) || !strings.Contains(string(logBytes), *r1.NativeSessionID) {
			t.Fatalf("expected session/load for %s in ACP fakeagent log, got:\n%s", *r1.NativeSessionID, string(logBytes))
		}
	})

	// 3) Fail-Closed allowlist (online & offline persisted capabilities fallback)
	t.Run("FailClosedAllowlist_OnlineAndOfflineFallback", func(t *testing.T) {
		// Undeclared agent rejected with 400 BAD_REQUEST on POST /api/v1/runs
		stUnk, rawUnk := h.doJSON(http.MethodPost, "/api/v1/runs?wait_ms=0", h.adminToken, map[string]interface{}{
			"node_id": "acp-node",
			"workdir": projDir,
			"agent":   "unknown-agent",
			"prompt":  "should be rejected fail-closed",
		})
		s3AssertError(t, stUnk, rawUnk, http.StatusBadRequest, "BAD_REQUEST")

		// Undeclared agent rejected with 400 BAD_REQUEST on POST /api/v1/plans
		stPlanUnk, rawPlanUnk := h.doJSON(http.MethodPost, "/api/v1/plans", h.adminToken, map[string]interface{}{
			"nodes": []map[string]interface{}{
				{
					"key":     "step-bad",
					"node_id": "acp-node",
					"workdir": projDir,
					"agent":   "unknown-agent",
					"prompt":  "should be rejected in plan",
				},
			},
		})
		s3AssertError(t, stPlanUnk, rawPlanUnk, http.StatusBadRequest, "BAD_REQUEST")

		// Invalid agent format rejected with 400 BAD_REQUEST
		stBadFmt, rawBadFmt := h.doJSON(http.MethodPost, "/api/v1/runs?wait_ms=0", h.adminToken, map[string]interface{}{
			"node_id": "acp-node",
			"workdir": projDir,
			"agent":   "BadAgent",
			"prompt":  "invalid uppercase format",
		})
		s3AssertError(t, stBadFmt, rawBadFmt, http.StatusBadRequest, "BAD_REQUEST")

		// Take acp-node offline cleanly and verify offline persisted capabilities fallback
		h.stopDaemon(daemonCmd, syscall.SIGTERM)
		waitNodeStatus(t, h, "acp-node", "offline", 8*time.Second)

		// While offline: undeclared agent is STILL rejected Fail-Closed
		stOffUnk, rawOffUnk := h.doJSON(http.MethodPost, "/api/v1/runs?wait_ms=0", h.adminToken, map[string]interface{}{
			"node_id": "acp-node",
			"workdir": projDir,
			"agent":   "unknown-agent",
			"prompt":  "must stay fail-closed while offline",
		})
		s3AssertError(t, stOffUnk, rawOffUnk, http.StatusBadRequest, "BAD_REQUEST")

		// While offline: declared custom-acp succeeds via last persisted capabilities_json
		offlineRun := s3CreateRun(t, h, h.adminToken, map[string]interface{}{
			"node_id": "acp-node",
			"workdir": projDir,
			"agent":   "custom-acp",
			"prompt":  `{"response":"OFFLINE_QUEUED_ACP_COMPLETED","directives":[{"op":"sleep","ms":15}]}`,
		}, http.StatusAccepted)
		if offlineRun.Status != "queued" {
			t.Fatalf("expected queued status while acp-node offline, got %+v", offlineRun)
		}

		// Restart daemon -> startup claim executes the offline-queued custom-acp run
		daemonCmd = startCustomAgentsDaemon(
			t,
			h,
			"acp-node",
			nodeTok,
			wsRoot,
			2,
			agentsCfg,
			"TMPDIR="+resultTmp,
		)
		waitNodeAgentCapabilityReady(t, h, "acp-node", "custom-acp", config.AgentProtocolACP, 10*time.Second)

		doneOffline := s3WaitRunStatus(t, h, h.adminToken, offlineRun.ID, "done", 15*time.Second)
		if !strings.Contains(doneOffline.OutputPreview, "OFFLINE_QUEUED_ACP_COMPLETED") {
			t.Fatalf("expected OFFLINE_QUEUED_ACP_COMPLETED after reconnect, got %+v", doneOffline)
		}
	})

	// 4) I-5 on ACPDriver: spawn_grandchild + cancel -> 0 orphan grandchildren <= 6s
	t.Run("ACP_I5_CancelKillsGrandchildWithin6s", func(t *testing.T) {
		pidFile := filepath.Join(h.tmpDir, "acp-grandchild.pid")
		prompt := fmt.Sprintf(
			`{"directives":[{"op":"spawn_grandchild","cmd":["sleep","60"],"pid_file":%q},{"op":"sleep","ms":30000}]}`,
			pidFile,
		)
		rec := h.mustRunCLIJSON(prompt, "run", "--node", "acp-node", "--dir", projDir, "--agent", "custom-acp", "--wait", "0s", "-")

		var gcPid int
		deadline := time.Now().Add(8 * time.Second)
		for {
			raw, err := os.ReadFile(pidFile)
			if err == nil {
				gcPid, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
				if gcPid > 0 {
					break
				}
			}
			if time.Now().After(deadline) {
				t.Fatalf("ACP grandchild pid file did not appear for run %s", rec.ID)
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Cleanup(func() {
			if gcPid > 0 {
				_ = syscall.Kill(gcPid, syscall.SIGKILL)
			}
		})

		cancelStarted := time.Now()
		code, stdout, stderr := h.runCLI("", "--json", "cancel", rec.ID)
		if code != 0 {
			t.Fatalf("ahub cancel %s failed (%d): %s %s", rec.ID, code, stdout, stderr)
		}

		deadDeadline := cancelStarted.Add(6 * time.Second)
		for {
			err := syscall.Kill(gcPid, 0)
			if errors.Is(err, syscall.ESRCH) {
				break
			}
			if time.Now().After(deadDeadline) {
				_ = syscall.Kill(gcPid, syscall.SIGKILL)
				t.Fatalf("ACP I-5 violated: grandchild PID %d still alive >6s after cancel", gcPid)
			}
			time.Sleep(50 * time.Millisecond)
		}

		cancelled := s3WaitRunStatus(t, h, h.adminToken, rec.ID, "cancelled", 6*time.Second)
		if cancelled.Status != "cancelled" {
			t.Fatalf("expected cancelled status, got %+v", cancelled)
		}
	})

	// 5) I-6 on ACPDriver: env sanitization strips AHUB_TOKEN & secrets while injecting lineage vars
	t.Run("ACP_I6_EnvSanitizationNoSecretLeak", func(t *testing.T) {
		prompt := `{"directives":[{"op":"dump_env","keys":["AHUB_TOKEN","AWS_SECRET_ACCESS_KEY","AHUB_RUN_ID","AHUB_THREAD_ID","AHUB_ROOT_RUN_ID","AHUB_DEPTH"]}]}`
		rec := h.mustRunCLIJSON(prompt, "run", "--node", "acp-node", "--dir", projDir, "--agent", "custom-acp", "--wait", "15s", "-")
		if rec.Status != "done" {
			t.Fatalf("expected I-6 ACP run done, got %+v", rec)
		}
		if !strings.Contains(rec.OutputPreview, `"AHUB_TOKEN":"__MISSING__"`) {
			t.Fatalf("ACP I-6 violated: AHUB_TOKEN leaked: %s", rec.OutputPreview)
		}
		if !strings.Contains(rec.OutputPreview, `"AWS_SECRET_ACCESS_KEY":"__MISSING__"`) {
			t.Fatalf("ACP I-6 violated: AWS_SECRET_ACCESS_KEY leaked: %s", rec.OutputPreview)
		}
		if !strings.Contains(rec.OutputPreview, `"AHUB_RUN_ID":"`+rec.ID+`"`) ||
			!strings.Contains(rec.OutputPreview, `"AHUB_THREAD_ID":"`+rec.ThreadID+`"`) ||
			!strings.Contains(rec.OutputPreview, `"AHUB_ROOT_RUN_ID":"`+rec.RootRunID+`"`) ||
			!strings.Contains(rec.OutputPreview, `"AHUB_DEPTH":"0"`) {
			t.Fatalf("ACP I-6 lineage env vars missing: %s", rec.OutputPreview)
		}
	})

	// 6) I-17 on ACPDriver: write_result_file -> structured result persisted, redacted, and AHUB_RESULT_FILE temp dir cleaned up
	t.Run("ACP_I17_StructuredResultAndSandboxCleanup", func(t *testing.T) {
		rawSecret := "sk-proj-AcpSubstrateSecret1234567890abcdef"
		schema := map[string]interface{}{
			"type":     "object",
			"required": []string{"ok", "count"},
			"properties": map[string]interface{}{
				"ok":    map[string]interface{}{"type": "boolean"},
				"count": map[string]interface{}{"type": "integer"},
				"note":  map[string]interface{}{"type": "string"},
			},
			"additionalProperties": false,
		}
		okPrompt, _ := json.Marshal(map[string]interface{}{
			"response": "ACP_STRUCTURED_RESULT_OK",
			"directives": []map[string]interface{}{
				{
					"op": "write_result_file",
					"result": map[string]interface{}{
						"ok":    true,
						"count": 42,
						"note":  rawSecret,
					},
				},
			},
		})
		okRun := s3CreateRun(t, h, h.adminToken, map[string]interface{}{
			"node_id":       "acp-node",
			"workdir":       projDir,
			"agent":         "custom-acp",
			"result_schema": schema,
			"prompt":        string(okPrompt),
		}, http.StatusAccepted)
		doneOK := s3WaitRunStatus(t, h, h.adminToken, okRun.ID, "done", 15*time.Second)

		if s3IsNullJSON(doneOK.Result) {
			t.Fatalf("expected non-null structured result in RunRecord, got %+v", doneOK)
		}
		resDataCode, resDataOut, resDataErr := h.runCLI("", "result", doneOK.ID, "--data", "--json")
		if resDataCode != api.ExitOK {
			t.Fatalf("ahub result --data --json failed (exit %d)\nstdout: %s\nstderr: %s", resDataCode, resDataOut, resDataErr)
		}
		var resEnv evalSlice3ResultDataResp
		if err := json.Unmarshal([]byte(resDataOut), &resEnv); err != nil || !resEnv.OK || resEnv.RunID != doneOK.ID || resEnv.Status != "done" {
			t.Fatalf("decode ahub result --data --json: %v (%s)", err, resDataOut)
		}
		var parsed struct {
			OK    bool   `json:"ok"`
			Count int    `json:"count"`
			Note  string `json:"note"`
		}
		if err := json.Unmarshal(resEnv.Result, &parsed); err != nil {
			t.Fatalf("unmarshal structured result: %v (%s)", err, string(resEnv.Result))
		}
		if !parsed.OK || parsed.Count != 42 {
			t.Fatalf("unexpected ACP structured result: %+v", parsed)
		}
		if strings.Contains(resDataOut, rawSecret) || strings.Contains(string(doneOK.Result), rawSecret) || !strings.Contains(parsed.Note, "[REDACTED]") {
			t.Fatalf("expected secret redacted in ACP structured result, got %s", resDataOut)
		}

		// Verify AHUB_RESULT_FILE ahub-result-* temp dir is cleaned up
		s3WaitNoResultTempDirs(t, resultTmp, "ACP I-17 valid structured result", 3*time.Second)

		// Also verify RESULT_SCHEMA_MISMATCH preserves output_md and cleans up temp dir
		badPrompt, _ := json.Marshal(map[string]interface{}{
			"response": "ACP_MISMATCH_OUTPUT_PRESERVED",
			"directives": []map[string]interface{}{
				{
					"op":     "write_result_file",
					"result": map[string]interface{}{"ok": "not-a-bool"},
				},
			},
		})
		badRun := s3CreateRun(t, h, h.adminToken, map[string]interface{}{
			"node_id":       "acp-node",
			"workdir":       projDir,
			"agent":         "custom-acp",
			"result_schema": schema,
			"prompt":        string(badPrompt),
		}, http.StatusAccepted)
		failedBad := s3WaitRunStatus(t, h, h.adminToken, badRun.ID, "failed", 15*time.Second)
		if failedBad.ErrorCode != "RESULT_SCHEMA_MISMATCH" || !s3IsNullJSON(failedBad.Result) {
			t.Fatalf("expected RESULT_SCHEMA_MISMATCH with null result, got %+v", failedBad)
		}
		fullBad := s3GetRun(t, h, h.adminToken, failedBad.ID, true)
		if !strings.Contains(fullBad.OutputMD, "ACP_MISMATCH_OUTPUT_PRESERVED") {
			t.Fatalf("expected output_md preserved on ACP schema mismatch, got %q", fullBad.OutputMD)
		}
		s3WaitNoResultTempDirs(t, resultTmp, "ACP I-17 mismatch cleanup", 3*time.Second)
	})

	// Keep daemonCmd referenced cleanly across subtests (cleanup stops all daemons).
	_ = daemonCmd
}
