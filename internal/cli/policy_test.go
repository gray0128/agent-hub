package cli

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gray0128/agent-hub/internal/api"
)

func TestCmdAhubHasZeroSQLiteAndHubImports(t *testing.T) {
	cmd := exec.Command("go", "list", "-deps", "github.com/gray0128/agent-hub/cmd/ahub")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list -deps cmd/ahub: %v\n%s", err, string(out))
	}
	for _, pkg := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		pkg = strings.TrimSpace(pkg)
		if strings.Contains(strings.ToLower(pkg), "sqlite") || strings.HasSuffix(pkg, "/internal/hub") {
			t.Fatalf("cmd/ahub depends on forbidden package %q", pkg)
		}
	}
}

func cliStdoutViolations(t *testing.T, name string, src any) []string {
	t.Helper()
	f, err := parser.ParseFile(token.NewFileSet(), name, src, 0)
	if err != nil {
		t.Fatal(err)
	}

	var violations []string
	for _, decl := range f.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil || fn.Name.Name == "writeJSON" {
			continue
		}
		var inspectBlock func(stmts []ast.Stmt, jsonBranch bool)
		inspectBlock = func(stmts []ast.Stmt, jsonBranch bool) {
			for _, st := range stmts {
				switch s := st.(type) {
				case *ast.IfStmt:
					isJSONCond := exprMentionsGJSON(s.Cond)
					inspectBlock(s.Body.List, jsonBranch || isJSONCond)
					switch el := s.Else.(type) {
					case *ast.BlockStmt:
						inspectBlock(el.List, jsonBranch && !isJSONCond)
					case *ast.IfStmt:
						inspectBlock([]ast.Stmt{el}, jsonBranch && !isJSONCond)
					}
				case *ast.SwitchStmt:
					for _, c := range s.Body.List {
						if cc, ok := c.(*ast.CaseClause); ok {
							inspectBlock(cc.Body, jsonBranch)
						}
					}
				case *ast.TypeSwitchStmt:
					for _, c := range s.Body.List {
						if cc, ok := c.(*ast.CaseClause); ok {
							inspectBlock(cc.Body, jsonBranch)
						}
					}
				default:
					ast.Inspect(st, func(n ast.Node) bool {
						if _, ok := n.(*ast.IfStmt); ok {
							return false
						}
						if _, ok := n.(*ast.SwitchStmt); ok {
							return false
						}
						if _, ok := n.(*ast.TypeSwitchStmt); ok {
							return false
						}
						call, ok := n.(*ast.CallExpr)
						if !ok {
							return true
						}
						if isRawStdoutPrint(call) && jsonBranch {
							violations = append(violations, fn.Name.Name+":raw-stdout-in-json-branch")
						}
						return true
					})
				}
			}
		}
		inspectBlock(fn.Body.List, false)
	}
	return violations
}

func exprMentionsGJSON(expr ast.Expr) bool {
	found := false
	negated := false
	ast.Inspect(expr, func(n ast.Node) bool {
		if u, ok := n.(*ast.UnaryExpr); ok && u.Op == token.NOT {
			if sel, ok := u.X.(*ast.SelectorExpr); ok && sel.Sel.Name == "JSON" {
				negated = true
			}
		}
		if sel, ok := n.(*ast.SelectorExpr); ok && sel.Sel.Name == "JSON" {
			found = true
		}
		return true
	})
	return found && !negated
}

func isRawStdoutPrint(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	pkg, ok := sel.X.(*ast.Ident)
	if !ok {
		return false
	}
	if pkg.Name == "fmt" && (sel.Sel.Name == "Print" || sel.Sel.Name == "Printf" || sel.Sel.Name == "Println") {
		return true
	}
	if pkg.Name == "fmt" && strings.HasPrefix(sel.Sel.Name, "Fprint") && len(call.Args) > 0 {
		if argSel, ok := call.Args[0].(*ast.SelectorExpr); ok && argSel.Sel.Name == "Stdout" {
			return true
		}
	}
	if pkg.Name == "os" && sel.Sel.Name == "Stdout" {
		return true
	}
	return false
}

func TestCLIASTRejectsRawStdoutInsideJSONBranches(t *testing.T) {
	bad := `package cli; import "fmt"; func runBad(g globalOpts) { if g.JSON { fmt.Println("oops") } }`
	if got := cliStdoutViolations(t, "bad.go", bad); len(got) != 1 {
		t.Fatalf("expected planted raw-stdout-in-json-branch violation, got %v", got)
	}
	good := `package cli; import "fmt"; func runGood(g globalOpts) { if g.JSON { writeJSON(map[string]bool{"ok":true}) } else { fmt.Println("ok") } }`
	if got := cliStdoutViolations(t, "good.go", good); len(got) != 0 {
		t.Fatalf("unexpected violation on good code: %v", got)
	}

	files, err := filepath.Glob("*.go")
	if err != nil || len(files) == 0 {
		t.Fatalf("glob cli sources: %v", err)
	}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		if got := cliStdoutViolations(t, f, nil); len(got) != 0 {
			t.Errorf("%s: %v", f, got)
		}
	}
}

func TestAllJSONCommandsEmitSingleObjectStdout(t *testing.T) {
	for _, args := range [][]string{
		{"--json", "help"},
		{"--json", "version"},
		{"--json", "skill", "print"},
	} {
		code, out := captureExecute(t, args, "")
		if code != api.ExitOK {
			t.Fatalf("%v exited %d: %s", args, code, out)
		}
		assertSingleJSONObject(t, out)
	}
}

func TestRootUsageMatchesExecuteDispatch(t *testing.T) {
	f, err := parser.ParseFile(token.NewFileSet(), "cli.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	dispatched := map[string]bool{}
	for _, decl := range f.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "Execute" {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			sw, ok := n.(*ast.SwitchStmt)
			if !ok {
				return true
			}
			for _, stmt := range sw.Body.List {
				cc, ok := stmt.(*ast.CaseClause)
				if !ok {
					continue
				}
				for _, expr := range cc.List {
					lit, ok := expr.(*ast.BasicLit)
					if ok && lit.Kind == token.STRING {
						val := strings.Trim(lit.Value, `"`)
						if !strings.HasPrefix(val, "-") && val != "help" && val != "version" {
							dispatched[val] = true
						}
					}
				}
			}
			return false
		})
	}
	if len(dispatched) == 0 {
		t.Fatal("failed to extract Execute subcommands")
	}

	inCommands := false
	usageTop := map[string]bool{}
	for _, line := range strings.Split(rootUsageText, "\n") {
		if strings.TrimSpace(line) == "Commands:" {
			inCommands = true
			continue
		}
		if !inCommands || strings.TrimSpace(line) == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) > 0 {
			usageTop[fields[0]] = true
		}
	}

	for cmd := range usageTop {
		if !dispatched[cmd] {
			t.Errorf("rootUsageText advertises unimplemented command %q", cmd)
		}
	}
	for cmd := range dispatched {
		if !usageTop[cmd] {
			t.Errorf("Execute dispatches %q missing from rootUsageText", cmd)
		}
	}
}

func assertSingleJSONObject(t *testing.T, out string) {
	t.Helper()
	trimmed := strings.TrimSpace(out)
	if !strings.HasPrefix(trimmed, "{") || !strings.HasSuffix(trimmed, "}") {
		t.Fatalf("stdout is not a single JSON object: %q", out)
	}
	if strings.Count(trimmed, "\n") != 0 {
		t.Fatalf("expected single-line JSON object on stdout, got %q", out)
	}
}
