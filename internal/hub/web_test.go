package hub_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/hub"
)

// TestWebDispatch uses Chromium's DOM, the embedded page and a disposable Hub.
// No node connects, so even a broken test cannot launch a coding agent.
func TestWebDispatch(t *testing.T) {
	chrome := os.Getenv("AHUB_TEST_CHROME")
	if chrome == "" {
		t.Skip("set AHUB_TEST_CHROME to headless Chromium")
	}
	e := startTestHub(t, time.Minute)
	e.registerNodeHello(2)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	r, err := e.store.CreateRun(ctx, hub.CreateRunInput{NodeID: e.nodeID, Workdir: "demo", Agent: "pi", Model: "model-x", Effort: "high", TimeoutSec: 123, Prompt: "check", Labels: map[string]string{"discord.source": "assistant", "discord.thread_id": "12345"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = e.store.CancelRun(ctx, r.ID, "eval"); err != nil {
		t.Fatal(err)
	}
	var events []api.RunEventItem
	for i := 1; i <= 101; i++ {
		events = append(events, api.RunEventItem{Seq: i, Kind: "output", Payload: map[string]interface{}{"text": "<b>plain</b>"}})
	}
	if err = e.store.AppendRunEvents(ctx, r.ID, events); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	mux.Handle("/", e.srv.Handler())
	mux.HandleFunc("/eval", func(w http.ResponseWriter, req *http.Request) {
		fmt.Fprintf(w, `<!doctype html><script>sessionStorage.setItem("ahub_token",%q)</script>
 <iframe src="/?run=%s"></iframe><output></output>
 <script>
 const page=document.querySelector("iframe"), log=document.querySelector("output");
 const el=id=>page.contentDocument.getElementById(id);
 async function until(test,step){
   log.textContent=step;
   while(!test()) await new Promise(resolve=>setTimeout(resolve,20));
 }
 page.onload=async()=>{
   await until(()=>el("events")?.querySelectorAll("details").length===100,"load events");
   el("events").querySelector("button").click();
   await until(()=>el("events").querySelectorAll("details").length===101 && !el("events").querySelector("b"),"event pagination");
   el("byStatus").value="failed";
   el("byStatus").dispatchEvent(new Event("input"));
   await until(()=>!el("runList").querySelector(".row-item"),"filter");
   el("byStatus").value="cancelled";
   el("bySource").value="assistant";
   el("search").value="12345";
   el("search").dispatchEvent(new Event("input"));
   await until(()=>el("runList").querySelector(".row-item"),"source");
   el("retry").click();
   await until(()=>el("btnCancelRun"),"retry");
   el("btnNew").click();
   el("project").value="/tmp/demo";
   el("project").dispatchEvent(new Event("change"));
   el("fAgent").value="pi";
   el("fPrompt").value="another";
   el("runForm").requestSubmit();
   await until(()=>el("runDetail").textContent.includes("another"),"project selection");
   log.textContent="passed";
 };
 </script>`, e.adminToken, r.ID)
	})
	testServer := httptest.NewServer(mux)
	defer testServer.Close()
	cmd := exec.CommandContext(ctx, chrome, "--headless", "--user-data-dir="+t.TempDir(), "--virtual-time-budget=8000", "--dump-dom", testServer.URL+"/eval")
	dom, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(dom), "<output>passed</output>") {
		_, tail, _ := strings.Cut(string(dom), "<output>")
		step, _, _ := strings.Cut(tail, "</output>")
		t.Fatalf("browser stopped at %q", step)
	}
	runs, err := e.store.ListRuns(ctx, hub.ListRunsFilter{})
	if err != nil || len(runs) != 3 {
		t.Fatal(err, len(runs))
	}
	retry := runs[1]
	if runs[0].Workdir != "/tmp/demo" || runs[0].Prompt != "another" || retry.ThreadID != r.ThreadID || retry.Model != r.Model || retry.Effort != r.Effort || retry.TimeoutSec != 123 || retry.Sandbox != r.Sandbox || retry.Labels["retry_of"] != r.ID || runs[2].Status != "cancelled" {
		t.Fatal(runs)
	}
}
