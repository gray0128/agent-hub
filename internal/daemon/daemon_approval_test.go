package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

func TestDaemonRedactsSummaryAndOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script test skipped on windows")
	}

	tmpDir := t.TempDir()
	workdir := filepath.Join(tmpDir, "repo")
	if err := os.MkdirAll(workdir, 0o755); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(tmpDir, "fake-agent.sh")
	const secA = "sk-proj-AGENTSECRET12345678"
	const secB = "ahub_adm_AGENTSECRET99999"
	script := "#!/usr/bin/env bash\n" +
		`printf 'done with ` + secA + `\nfull output ` + secB + `\n'` + "\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var completeReqs []api.CompleteRunRequest
	completed := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/heartbeat"):
			_ = json.NewEncoder(w).Encode(api.HeartbeatResponse{OK: true, Status: "running"})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/complete"):
			var body api.CompleteRunRequest
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
			mu.Lock()
			completeReqs = append(completeReqs, body)
			mu.Unlock()
			select {
			case completed <- struct{}{}:
			default:
			}
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"ok":  true,
				"run": api.RunRecord{ID: "run_red_1", Status: body.Status},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cfg := &config.NodeConfig{
		NodeID:               "macmini",
		HubURL:               srv.URL,
		MaxConcurrency:       2,
		HeartbeatIntervalSec: 30,
		Agents: map[string]config.AgentConfig{
			"custom-sh": {Enabled: true, Command: bin},
		},
	}
	d := New(cfg, "node_tok", "0.2.0")
	defer d.batcher.Close()

	parentCtx, cancelParent := context.WithCancel(context.Background())
	defer cancelParent()

	d.trySpawnRun(parentCtx, api.RunRecord{
		ID:         "run_red_1",
		ThreadID:   "thr_red_1",
		RootRunID:  "run_red_1",
		NodeID:     "macmini",
		Agent:      "custom-sh",
		Workdir:    workdir,
		Prompt:     "test",
		TimeoutSec: 30,
		LeaseOwner: "macmini:n1",
	})

	select {
	case <-completed:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for /complete")
	}
	d.runWaitGroup.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(completeReqs) != 1 {
		t.Fatalf("expected 1 /complete request, got %d", len(completeReqs))
	}
	req := completeReqs[0]
	if strings.Contains(req.Summary, secA) || !strings.Contains(req.Summary, "[REDACTED]") {
		t.Fatalf("expected Summary redacted, got %q", req.Summary)
	}
	if strings.Contains(req.OutputMD, secB) || !strings.Contains(req.OutputMD, "ahub_adm_[REDACTED]") {
		t.Fatalf("expected OutputMD redacted, got %q", req.OutputMD)
	}
}
