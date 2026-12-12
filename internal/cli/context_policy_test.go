package cli

import (
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

const (
	maxRootAgentsBytes   = 1024
	maxTotalContextBytes = 8192
)

var (
	docExtRe     = regexp.MustCompile(`(?i)\.(?:mdx?|mdc|markdown|rst|adoc|cursorrules|windsurfrules)$`)
	docPathRe    = regexp.MustCompile(`(?i)(?:^|/)(?:\.cursor/rules|\.claude/rules|\.github/instructions)/|^docs/.*\.(?:html?|txt)$`)
	archiveDirRe = regexp.MustCompile(`(?i)(?:^|/)(?:plans?|files|archives?|(?:pr[-_])?screenshots?|开发计划|计划|归档)/|^(?:research|reviews|\.audit|docs/(?:rfcs?|spikes?|artifacts?))/`)
	archiveDocRe = regexp.MustCompile(`(?i)(?:^|[/._-])(?:todo|roadmap|plans?|checklist)(?:[._-].*)?\.(?:mdx?|markdown|txt)$|(?:^|/)(?:pr[-_]?\d+|screenshots?)[^/]*\.(?:webp|png|gif|jpe?g)$`)
	mdLinkRe     = regexp.MustCompile(`\[[^\]\n]*\]\(([^\s)]+)\)`)

	realAhubTokenRe = regexp.MustCompile(`\bahub_(?:adm|cli|nod)_[0-9a-f]{48}\b`)
	vendorSecretRe  = regexp.MustCompile(`\b(?:sk-proj-|sk-live-|sk-test-|xai-|ghp_|gho_|ghu_|ghs_|github_pat_|AIza|whsec_|xox[baprs]-)[A-Za-z0-9_-]{12,}`)
	pemKeyHeaderRe  = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)
	privateHostRe   = regexp.MustCompile(`(?i)\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|lan|home\.arpa|tail[a-z0-9-]*\.ts\.net))\b`)
)

func isContextDocument(rel string) bool {
	return docExtRe.MatchString(rel) || docPathRe.MatchString(rel)
}

func isArchivedOrPlanPath(rel string) bool {
	return archiveDirRe.MatchString(rel) || archiveDocRe.MatchString(rel)
}

func checkContextFiles(files map[string]string) []string {
	issueSet := map[string]bool{}
	docs := map[string]bool{}
	totalBytes := 0

	for rel, content := range files {
		if isArchivedOrPlanPath(rel) {
			issueSet["archive: "+rel+" (delete plan/archive/screenshot files from version control; track work in Issues)"] = true
		}
		if !isContextDocument(rel) {
			continue
		}
		docs[rel] = true
		totalBytes += len(content)
		if rel == "AGENTS.md" && len(content) > maxRootAgentsBytes {
			issueSet["root-budget: AGENTS.md exceeds 1024 bytes (keep AGENTS.md as a compact router and encode rules in code/AEL)"] = true
		}
	}
	if totalBytes > maxTotalContextBytes {
		issueSet["context-budget: total markdown/rule context exceeds 8 KiB"] = true
	}

	reachable := map[string]bool{}
	var queue []string
	for _, seed := range []string{"README.md", "AGENTS.md"} {
		if _, ok := files[seed]; !ok {
			issueSet["missing: "+seed] = true
			continue
		}
		reachable[seed] = true
		queue = append(queue, seed)
	}

	hasPrefixDir := func(prefix string) bool {
		want := prefix + "/"
		for f := range files {
			if strings.HasPrefix(f, want) {
				return true
			}
		}
		return false
	}

	allDocLinks := map[string]string{}
	for doc := range docs {
		allDocLinks[doc] = files[doc]
	}
	for doc, text := range allDocLinks {
		for _, m := range mdLinkRe.FindAllStringSubmatch(text, -1) {
			rawTarget := m[1]
			if strings.HasPrefix(rawTarget, "http://") ||
				strings.HasPrefix(rawTarget, "https://") ||
				strings.HasPrefix(rawTarget, "mailto:") ||
				strings.HasPrefix(rawTarget, "#") {
				continue
			}
			cleanTarget := strings.SplitN(rawTarget, "#", 2)[0]
			if decoded, err := url.PathUnescape(cleanTarget); err == nil {
				cleanTarget = decoded
			}
			resolved := strings.TrimSuffix(path.Clean(path.Join(path.Dir(doc), cleanTarget)), "/")
			if docs[resolved] {
				continue
			}
			if _, ok := files[resolved]; !ok && !hasPrefixDir(resolved) {
				issueSet["broken-link: "+doc+" -> "+rawTarget] = true
			}
		}
	}

	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		text := files[cur]
		for _, m := range mdLinkRe.FindAllStringSubmatch(text, -1) {
			rawTarget := m[1]
			if strings.HasPrefix(rawTarget, "http://") ||
				strings.HasPrefix(rawTarget, "https://") ||
				strings.HasPrefix(rawTarget, "mailto:") ||
				strings.HasPrefix(rawTarget, "#") {
				continue
			}
			cleanTarget := strings.SplitN(rawTarget, "#", 2)[0]
			if decoded, err := url.PathUnescape(cleanTarget); err == nil {
				cleanTarget = decoded
			}
			resolved := strings.TrimSuffix(path.Clean(path.Join(path.Dir(cur), cleanTarget)), "/")
			if docs[resolved] && !reachable[resolved] {
				reachable[resolved] = true
				queue = append(queue, resolved)
			}
		}
	}

	for doc := range docs {
		if !reachable[doc] {
			issueSet["orphan: "+doc+" (link from AGENTS.md or README.md, or delete unused prose)"] = true
		}
	}

	out := make([]string, 0, len(issueSet))
	for msg := range issueSet {
		out = append(out, msg)
	}
	sort.Strings(out)
	return out
}

func checkSecretAndHostHygiene(files map[string]string) []string {
	var issues []string
	for rel, content := range files {
		if realAhubTokenRe.MatchString(content) {
			issues = append(issues, "real-ahub-token: "+rel)
		}
		if privateHostRe.MatchString(content) {
			issues = append(issues, "private-host: "+rel)
		}
		if !strings.HasSuffix(rel, "_test.go") {
			if vendorSecretRe.MatchString(content) {
				issues = append(issues, "vendor-secret: "+rel)
			}
			if pemKeyHeaderRe.MatchString(content) && rel != "internal/redact/redact.go" {
				issues = append(issues, "pem-private-key: "+rel)
			}
		}
	}
	sort.Strings(issues)
	return issues
}

func loadRepoFilesForPolicy(t *testing.T) map[string]string {
	t.Helper()
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}

	if _, err := os.Stat(filepath.Join(repoRoot, ".git")); err == nil {
		cmd := exec.Command("git", "-C", repoRoot, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("git ls-files: %v", err)
		}
		for _, rel := range strings.Split(string(out), "\x00") {
			if rel == "" || strings.HasPrefix(rel, ".audit/") {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(repoRoot, filepath.FromSlash(rel)))
			if os.IsNotExist(err) {
				continue
			}
			if err != nil {
				t.Fatalf("read %s: %v", rel, err)
			}
			files[rel] = string(raw)
		}
		return files
	}

	err = filepath.WalkDir(repoRoot, func(abs string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(repoRoot, abs)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "." {
			return nil
		}
		if d.IsDir() {
			base := d.Name()
			if base == ".git" || base == ".audit" || base == "bin" || base == "node_modules" || rel == ".ael/.gen" || rel == ".ael/.cache" {
				return filepath.SkipDir
			}
			return nil
		}
		raw, err := os.ReadFile(abs)
		if err != nil {
			return err
		}
		files[rel] = string(raw)
		return nil
	})
	if err != nil {
		t.Fatalf("walk repo: %v", err)
	}
	return files
}

func TestContextPolicyRejectsPlantedViolations(t *testing.T) {
	clean := map[string]string{
		"README.md": "See [ops](docs/operations.md).\n",
		"AGENTS.md": "Router to [skill](skills/ahub/SKILL.md).\n",
		"docs/operations.md": "Operations boundary.\n",
		"skills/ahub/SKILL.md": "CLI usage.\n",
	}
	if got := checkContextFiles(clean); len(got) != 0 {
		t.Fatalf("expected clean fixture to pass, got %v", got)
	}

	withArchive := map[string]string{
		"README.md":            "ok",
		"AGENTS.md":            "ok",
		"docs/plans/phase1.md": "stale plan",
		"pr-12-screenshot.png": "binary",
	}
	gotArchive := strings.Join(checkContextFiles(withArchive), "\n")
	if !strings.Contains(gotArchive, "archive: docs/plans/phase1.md") || !strings.Contains(gotArchive, "archive: pr-12-screenshot.png") {
		t.Fatalf("expected archive violations, got:\n%s", gotArchive)
	}

	withBrokenAndOrphan := map[string]string{
		"README.md":         "Dead [worker](../apps/hub-worker/wrangler.jsonc).\n",
		"AGENTS.md":         strings.Repeat("x", maxRootAgentsBytes+10),
		"docs/retention.md": "unreferenced doc",
	}
	gotBroken := strings.Join(checkContextFiles(withBrokenAndOrphan), "\n")
	for _, want := range []string{"broken-link: README.md", "root-budget: AGENTS.md", "orphan: docs/retention.md"} {
		if !strings.Contains(gotBroken, want) {
			t.Fatalf("expected %q in violations, got:\n%s", want, gotBroken)
		}
	}

	sampleTok := "ahub_adm_" + strings.Repeat("a1b2c3", 8)
	sampleHost := strings.Join([]string{"192", "168", "1", "50"}, ".")
	sampleKey := "sk-live-" + "1234567890abcdef"
	hygieneBad := map[string]string{
		"docs/operations.md": "token " + sampleTok + " on " + sampleHost + " and " + sampleKey,
	}
	gotHygiene := strings.Join(checkSecretAndHostHygiene(hygieneBad), "\n")
	for _, want := range []string{"real-ahub-token:", "private-host:", "vendor-secret:"} {
		if !strings.Contains(gotHygiene, want) {
			t.Fatalf("expected %q in hygiene violations, got:\n%s", want, gotHygiene)
		}
	}
}

func TestRepositoryContextAndSecretHygiene(t *testing.T) {
	files := loadRepoFilesForPolicy(t)
	if issues := checkContextFiles(files); len(issues) != 0 {
		t.Fatalf("context policy violations:\n%s", strings.Join(issues, "\n"))
	}
	if issues := checkSecretAndHostHygiene(files); len(issues) != 0 {
		t.Fatalf("secret/host hygiene violations:\n%s", strings.Join(issues, "\n"))
	}
}
