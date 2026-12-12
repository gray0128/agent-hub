package agydesktop

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func agyDesktopPolicyViolations(t *testing.T, name string, src any) []string {
	t.Helper()
	f, err := parser.ParseFile(token.NewFileSet(), name, src, 0)
	if err != nil {
		t.Fatal(err)
	}

	var violations []string
	for _, decl := range f.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			// Active desktop sessions are shared with the user's Antigravity Desktop UI:
			// cancellation or prompt handling must only Detach (or DeletePlaceholder for unsent rollbacks),
			// never kill host desktop processes or call destructive conversation deletion.
			switch sel.Sel.Name {
			case "Kill", "Signal":
				if pkg, ok := sel.X.(*ast.Ident); ok && (pkg.Name == "syscall" || pkg.Name == "Process") {
					violations = append(violations, fn.Name.Name+":destructive-host-signal:"+sel.Sel.Name)
				}
			case "DeleteConversation":
				if fn.Name.Name != "handleDeletePlaceholder" {
					violations = append(violations, fn.Name.Name+":destructive-desktop-call:"+sel.Sel.Name)
				}
			case "TerminateConversation", "KillDesktop":
				violations = append(violations, fn.Name.Name+":destructive-desktop-call:"+sel.Sel.Name)
			}
			return true
		})
	}
	return violations
}

func TestAgyDesktopNonDestructiveAndNoSandboxBoundary(t *testing.T) {
	bad := `package agydesktop; import "syscall"; func cancelBad(pid int) { _ = syscall.Kill(pid, syscall.SIGKILL) }`
	if got := agyDesktopPolicyViolations(t, "bad.go", bad); len(got) != 1 {
		t.Fatalf("expected planted destructive-host-signal violation, got %v", got)
	}
	badDel := `package agydesktop; func handleSessionCancel(b DesktopBackend, id string) { _ = b.DeleteConversation(nil, id) }`
	if got := agyDesktopPolicyViolations(t, "bad_del.go", badDel); len(got) != 1 {
		t.Fatalf("expected planted DeleteConversation violation outside handleDeletePlaceholder, got %v", got)
	}

	files, err := filepath.Glob("*.go")
	if err != nil || len(files) == 0 {
		t.Fatalf("glob agydesktop sources: %v", err)
	}
	hasNoSandboxTruth := false
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		if got := agyDesktopPolicyViolations(t, f, nil); len(got) != 0 {
			t.Errorf("%s: %v", f, got)
		}
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), "cannot enforce per-run sandbox isolation") {
			hasNoSandboxTruth = true
		}
	}
	if !hasNoSandboxTruth {
		t.Fatal("acp_server.go must explicitly guard and state that agy-desktop cannot enforce per-run sandbox isolation")
	}
}

func TestNUCSystemdUnitsEnforceCoHostedRouterHeadroom(t *testing.T) {
	mainUnit, err := os.ReadFile(filepath.Join("..", "..", "deploy", "nuc", "ahub-hub.service"))
	if err != nil {
		t.Fatalf("read ahub-hub.service: %v", err)
	}
	text := string(mainUnit)
	for _, required := range []*regexp.Regexp{
		regexp.MustCompile(`(?m)^OOMScoreAdjust=[1-9]\d{2,}$`),
		regexp.MustCompile(`(?m)^MemoryMax=\d+[MG]$`),
		regexp.MustCompile(`(?m)^CPUQuota=\d+%$`),
		regexp.MustCompile(`(?m)^ProtectSystem=strict$`),
	} {
		if !required.MatchString(text) {
			t.Errorf("deploy/nuc/ahub-hub.service missing co-hosted router safety directive matching %s", required.String())
		}
	}

	backupUnit, err := os.ReadFile(filepath.Join("..", "..", "deploy", "nuc", "ahub-hub-backup.service"))
	if err != nil {
		t.Fatalf("read ahub-hub-backup.service: %v", err)
	}
	if !strings.Contains(string(backupUnit), "ahub-hub backup") {
		t.Errorf("deploy/nuc/ahub-hub-backup.service must invoke 'ahub-hub backup' (VACUUM INTO hot backup)")
	}
}
