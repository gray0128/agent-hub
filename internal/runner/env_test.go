package runner

import (
	"strings"
	"testing"

	"github.com/gray0128/agent-hub/internal/api"
)

func TestBuildSanitizedEnvStripsSecretsAndInjectsLineage(t *testing.T) {
	t.Setenv("AHUB_TOKEN", "ahub_adm_supersecret_should_never_leak")
	t.Setenv("AHUB_RESULT_FILE", "/tmp/inherited-result-should-be-stripped.json")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "secret-aws-key")
	t.Setenv("XDG_CONFIG_HOME", "/tmp/xdg-cfg")

	run := api.RunRecord{
		ID:        "run_01JTEST",
		ThreadID:  "thr_01JTEST",
		RootRunID: "run_01JROOT",
		Depth:     1,
	}

	baseEnv := BuildBaseSanitizedEnv()
	for _, entry := range baseEnv {
		if strings.HasPrefix(entry, "AHUB_TOKEN=") || strings.HasPrefix(entry, "AHUB_RESULT_FILE=") {
			t.Fatalf("BuildBaseSanitizedEnv must strip AHUB_TOKEN and AHUB_RESULT_FILE, got %q", entry)
		}
	}

	env := BuildSanitizedEnv(run, "http://127.0.0.1:8787", "", "")
	kv := make(map[string]string, len(env))
	for _, item := range env {
		idx := strings.IndexByte(item, '=')
		if idx > 0 {
			kv[item[:idx]] = item[idx+1:]
		}
	}

	if _, ok := kv["AHUB_TOKEN"]; ok {
		t.Fatalf("expected AHUB_TOKEN to be stripped when delegationToken is empty")
	}
	if _, ok := kv["AHUB_RESULT_FILE"]; ok {
		t.Fatalf("expected inherited AHUB_RESULT_FILE to be stripped when resultFile is empty")
	}
	if _, ok := kv["AWS_SECRET_ACCESS_KEY"]; ok {
		t.Fatalf("expected AWS_SECRET_ACCESS_KEY to be stripped")
	}
	if kv["XDG_CONFIG_HOME"] != "/tmp/xdg-cfg" {
		t.Fatalf("expected XDG_CONFIG_HOME preserved, got %q", kv["XDG_CONFIG_HOME"])
	}
	if kv["AHUB_RUN_ID"] != run.ID || kv["AHUB_THREAD_ID"] != run.ThreadID || kv["AHUB_ROOT_RUN_ID"] != run.RootRunID || kv["AHUB_DEPTH"] != "1" {
		t.Fatalf("lineage vars mismatch: %+v", kv)
	}

	envWithResult := BuildSanitizedEnv(run, "http://127.0.0.1:8787", "", "/tmp/ahub-result-123/result.json")
	kvRes := make(map[string]string, len(envWithResult))
	for _, item := range envWithResult {
		idx := strings.IndexByte(item, '=')
		if idx > 0 {
			kvRes[item[:idx]] = item[idx+1:]
		}
	}
	if _, ok := kvRes["AHUB_TOKEN"]; ok {
		t.Fatalf("expected AHUB_TOKEN stripped even when AHUB_RESULT_FILE is injected")
	}
	if kvRes["AHUB_RESULT_FILE"] != "/tmp/ahub-result-123/result.json" {
		t.Fatalf("expected AHUB_RESULT_FILE injected, got %q", kvRes["AHUB_RESULT_FILE"])
	}

	envWithDelegation := BuildSanitizedEnv(run, "http://127.0.0.1:8787", "ahub_del_ephemeral", "/tmp/ahub-result-456/result.json")
	kv2 := make(map[string]string, len(envWithDelegation))
	for _, item := range envWithDelegation {
		idx := strings.IndexByte(item, '=')
		if idx > 0 {
			kv2[item[:idx]] = item[idx+1:]
		}
	}
	if kv2["AHUB_TOKEN"] != "ahub_del_ephemeral" || kv2["AHUB_URL"] != "http://127.0.0.1:8787" || kv2["AHUB_RESULT_FILE"] != "/tmp/ahub-result-456/result.json" {
		t.Fatalf("expected ephemeral delegation token, URL, and AHUB_RESULT_FILE, got %+v", kv2)
	}
}

func TestBuildBaseSanitizedEnvCaseInsensitiveAndClaudeConfigDir(t *testing.T) {
	t.Setenv("Path", `C:\Windows\System32`)
	t.Setenv("SystemRoot", `C:\Windows`)
	t.Setenv("ComSpec", `C:\Windows\System32\cmd.exe`)
	t.Setenv("CLAUDE_CONFIG_DIR", "/tmp/custom-claude-dir")
	t.Setenv("CODEBUDDY_CONFIG_DIR", "/tmp/custom-codebuddy-dir")
	t.Setenv("PI_CODING_AGENT_DIR", "/tmp/custom-pi-dir")
	t.Setenv("CODEBUDDY_API_KEY", "cb-secret-key-must-be-stripped")
	t.Setenv("CODEBUDDY_AUTH_TOKEN", "cb-secret-token-must-be-stripped")
	t.Setenv("CODEBUDDY_IS_SANDBOX", "1")
	t.Setenv("xdg_cache_home", "/tmp/xdg-cache")
	t.Setenv("ahub_token", "ahub_nod_lowercase_secret")
	t.Setenv("Ahub_Result_File", "/tmp/mixed-case-result.json")

	env := BuildBaseSanitizedEnv()
	exact := make(map[string]string, len(env))
	lower := make(map[string]string, len(env))
	for _, entry := range env {
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 {
			continue
		}
		k, v := entry[:idx], entry[idx+1:]
		exact[k] = v
		lower[strings.ToLower(k)] = v
	}

	if exact["Path"] != `C:\Windows\System32` {
		t.Fatalf("expected mixed-case Path preserved with original key casing, got exact=%q (lower=%q)", exact["Path"], lower["path"])
	}
	if exact["SystemRoot"] != `C:\Windows` {
		t.Fatalf("expected mixed-case SystemRoot preserved with original key casing, got %q", exact["SystemRoot"])
	}
	if exact["ComSpec"] != `C:\Windows\System32\cmd.exe` {
		t.Fatalf("expected mixed-case ComSpec preserved with original key casing, got %q", exact["ComSpec"])
	}
	if exact["CLAUDE_CONFIG_DIR"] != "/tmp/custom-claude-dir" {
		t.Fatalf("expected CLAUDE_CONFIG_DIR preserved, got %q", exact["CLAUDE_CONFIG_DIR"])
	}
	if exact["CODEBUDDY_CONFIG_DIR"] != "/tmp/custom-codebuddy-dir" {
		t.Fatalf("expected CODEBUDDY_CONFIG_DIR preserved, got %q", exact["CODEBUDDY_CONFIG_DIR"])
	}
	if exact["PI_CODING_AGENT_DIR"] != "/tmp/custom-pi-dir" {
		t.Fatalf("expected PI_CODING_AGENT_DIR preserved, got %q", exact["PI_CODING_AGENT_DIR"])
	}
	for _, secretKey := range []string{"codebuddy_api_key", "codebuddy_auth_token", "codebuddy_is_sandbox"} {
		if _, leaked := lower[secretKey]; leaked {
			t.Fatalf("expected %s stripped from base sanitized env", secretKey)
		}
	}
	if exact["xdg_cache_home"] != "/tmp/xdg-cache" {
		t.Fatalf("expected case-insensitive XDG_* prefix preserved, got %q", exact["xdg_cache_home"])
	}
	if _, leaked := lower["ahub_token"]; leaked {
		t.Fatalf("expected ahub_token stripped case-insensitively")
	}
	if _, leaked := lower["ahub_result_file"]; leaked {
		t.Fatalf("expected Ahub_Result_File stripped case-insensitively")
	}
}
