package runner

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// Inspect even the drivers excluded by the host's build tags.
func processViolations(t *testing.T, name string, src any) []string {
	t.Helper()
	f, err := parser.ParseFile(token.NewFileSet(), name, src, 0)
	if err != nil {
		t.Fatal(err)
	}
	var violations []string
	imports := map[string]string{}
	for _, imp := range f.Imports {
		pkg, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			t.Fatal(err)
		}
		if pkg != "os" && pkg != "os/exec" {
			continue
		}
		alias := filepath.Base(pkg)
		if imp.Name != nil {
			alias = imp.Name.Name
		}
		if alias == "." {
			violations = append(violations, "dot-import")
		}
		imports[alias] = pkg
	}
	isCommand := func(expr ast.Expr) bool {
		call, ok := expr.(*ast.CallExpr)
		if !ok {
			return false
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || (sel.Sel.Name != "Command" && sel.Sel.Name != "CommandContext") {
			return false
		}
		pkg, ok := sel.X.(*ast.Ident)
		return ok && imports[pkg.Name] == "os/exec"
	}
	commands := map[*ast.Object]bool{}
	ast.Inspect(f, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.AssignStmt:
			if len(x.Rhs) == 1 && isCommand(x.Rhs[0]) {
				if id, ok := x.Lhs[0].(*ast.Ident); ok && id.Obj != nil {
					commands[id.Obj] = true
				}
			}
		case *ast.SelectorExpr:
			id, ident := x.X.(*ast.Ident)
			if x.Sel.Name == "Environ" && ident && imports[id.Name] == "os" && name != "env.go" {
				violations = append(violations, "ambient-env")
			}
			if x.Sel.Name == "Start" && (isCommand(x.X) || ident && commands[id.Obj]) {
				violations = append(violations, "unmanaged-start")
			}
		}
		return true
	})
	return violations
}

func TestProcessBoundaries(t *testing.T) {
	for code, rule := range map[string]string{
		`import sys "os"; func bad(){_ = sys.Environ()}`:                          "ambient-env",
		`import proc "os/exec"; func bad(){p := proc.Command("tool"); p.Start()}`: "unmanaged-start",
		`import "os/exec"; func bad(){exec.CommandContext(ctx,"tool").Start()}`:   "unmanaged-start",
		`import . "os/exec"`: "dot-import",
	} {
		if got := processViolations(t, "driver.go", "package runner; "+code); len(got) != 1 || got[0] != rule {
			t.Fatalf("expected %s for %s, got %v", rule, code, got)
		}
	}
	if got := processViolations(t, "driver.go", "package runner; func ok(){timer.Start()}"); len(got) != 0 {
		t.Fatalf("unrelated method: %v", got)
	}
	files, err := filepath.Glob("*.go")
	if err != nil || len(files) == 0 {
		t.Fatalf("runner sources: %v", err)
	}
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		for _, rule := range processViolations(t, name, nil) {
			t.Errorf("%s: %s (use BuildSanitizedEnv and startManagedProcess)", name, rule)
		}
	}
}
