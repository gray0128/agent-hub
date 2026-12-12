package runner

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

var agyLabelTierRe = regexp.MustCompile(`(?i)\s*\((low|medium|high|xhigh|max)\)\s*$`)

const defaultCLIProjectID = "default-cli-project"

type agyProjectFile struct {
	ID               string          `json:"id"`
	Name             string          `json:"name"`
	IsWorkspaceOnly  bool            `json:"isWorkspaceOnly"`
	PermissionGrants json.RawMessage `json:"permissionGrants"`
	Settings         json.RawMessage `json:"settings"`
	ProjectResources struct {
		Resources []struct {
			FolderURI string `json:"folderUri"`
			GitFolder *struct {
				FolderURI string `json:"folderUri"`
			} `json:"gitFolder"`
		} `json:"resources"`
	} `json:"projectResources"`
}

type agyProjectCandidate struct {
	id            string
	exact         bool
	matchLen      int
	workspaceOnly bool
	hasPolicy     bool
}

// AgyProjectMatch describes a matched Antigravity Desktop project for a workdir.
type AgyProjectMatch struct {
	ID    string
	Exact bool
}

// ResolveAgyProject finds the Antigravity project UUID bound to workdir under ~/.gemini/config/projects
// and reports whether the match was exact or an ancestor folder match.
func ResolveAgyProject(workdir string) (AgyProjectMatch, bool) {
	trimmed := strings.TrimSpace(workdir)
	if trimmed == "" {
		return AgyProjectMatch{}, false
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return AgyProjectMatch{}, false
	}
	return ResolveAgyProjectFromDir(trimmed, filepath.Join(home, ".gemini", "config", "projects"))
}

// ResolveAgyProjectID finds the Antigravity project UUID bound to workdir under ~/.gemini/config/projects.
func ResolveAgyProjectID(workdir string) string {
	m, ok := ResolveAgyProject(workdir)
	if !ok {
		return ""
	}
	return m.ID
}

func resolveAgyProjectIDFromDir(workdir, projectsDir string) string {
	m, ok := ResolveAgyProjectFromDir(workdir, projectsDir)
	if !ok {
		return ""
	}
	return m.ID
}

// ResolveAgyProjectFromDir finds the best Antigravity project match for workdir in projectsDir.
func ResolveAgyProjectFromDir(workdir, projectsDir string) (AgyProjectMatch, bool) {
	targetPaths := canonicalPathVariants(workdir)
	if len(targetPaths) == 0 {
		return AgyProjectMatch{}, false
	}

	entries, err := os.ReadDir(projectsDir)
	if err != nil {
		return AgyProjectMatch{}, false
	}

	var best *agyProjectCandidate
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasSuffix(name, ".json") || name == defaultCLIProjectID+".json" {
			continue
		}

		data, err := os.ReadFile(filepath.Join(projectsDir, name))
		if err != nil {
			continue
		}
		var proj agyProjectFile
		if err := json.Unmarshal(data, &proj); err != nil {
			continue
		}
		projID := strings.TrimSpace(proj.ID)
		if projID == "" || projID == defaultCLIProjectID {
			continue
		}

		cand, ok := matchAgyProject(projID, proj, targetPaths)
		if !ok {
			continue
		}
		if best == nil || isBetterAgyProjectCandidate(cand, *best) {
			copyCand := cand
			best = &copyCand
		}
	}

	if best == nil {
		return AgyProjectMatch{}, false
	}
	return AgyProjectMatch{
		ID:    best.id,
		Exact: best.exact,
	}, true
}

func matchAgyProject(projID string, proj agyProjectFile, targetPaths []string) (agyProjectCandidate, bool) {
	hasPolicy := hasNonEmptyJSONObject(proj.PermissionGrants) || hasNonEmptyJSONObject(proj.Settings)
	var best *agyProjectCandidate

	for _, res := range proj.ProjectResources.Resources {
		uris := make([]string, 0, 2)
		if u := strings.TrimSpace(res.FolderURI); u != "" {
			uris = append(uris, u)
		}
		if res.GitFolder != nil {
			if u := strings.TrimSpace(res.GitFolder.FolderURI); u != "" {
				uris = append(uris, u)
			}
		}

		for _, rawURI := range uris {
			localPath, ok := fileURIToLocalPath(rawURI)
			if !ok {
				continue
			}
			for _, fp := range canonicalPathVariants(localPath) {
				for _, tp := range targetPaths {
					exact := tp == fp
					ancestor := !exact && !isFilesystemRoot(fp) && strings.HasPrefix(tp, fp+string(filepath.Separator))
					if !exact && !ancestor {
						continue
					}
					cand := agyProjectCandidate{
						id:            projID,
						exact:         exact,
						matchLen:      len(fp),
						workspaceOnly: proj.IsWorkspaceOnly,
						hasPolicy:     hasPolicy,
					}
					if best == nil || isBetterAgyProjectCandidate(cand, *best) {
						copyCand := cand
						best = &copyCand
					}
				}
			}
		}
	}

	if best == nil {
		return agyProjectCandidate{}, false
	}
	return *best, true
}

func isBetterAgyProjectCandidate(cand, best agyProjectCandidate) bool {
	if cand.exact != best.exact {
		return cand.exact
	}
	if !cand.exact && cand.matchLen != best.matchLen {
		return cand.matchLen > best.matchLen
	}
	if cand.workspaceOnly != best.workspaceOnly {
		return !cand.workspaceOnly
	}
	if cand.hasPolicy != best.hasPolicy {
		return cand.hasPolicy
	}
	return cand.id < best.id
}

func canonicalPathVariants(raw string) []string {
	expanded := config.ExpandPath(raw)
	if expanded == "" {
		return nil
	}
	absPath, err := filepath.Abs(expanded)
	if err != nil {
		absPath = filepath.Clean(expanded)
	} else {
		absPath = filepath.Clean(absPath)
	}

	variants := []string{absPath}
	// Resolve symlinks when available so macOS /tmp and /private/tmp match equivalently.
	if resolved, err := filepath.EvalSymlinks(absPath); err == nil {
		resolved = filepath.Clean(resolved)
		if resolved != "" && resolved != absPath {
			variants = append(variants, resolved)
		}
	}
	return variants
}

func fileURIToLocalPath(rawURI string) (string, bool) {
	trimmed := strings.TrimSpace(rawURI)
	if !strings.HasPrefix(trimmed, "file://") {
		return "", false
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", false
	}
	if u.Host != "" && u.Host != "localhost" {
		return "", false
	}
	p := u.Path
	if len(p) >= 3 && p[0] == '/' && ((p[1] >= 'A' && p[1] <= 'Z') || (p[1] >= 'a' && p[1] <= 'z')) && p[2] == ':' {
		p = p[1:]
	}
	local := filepath.FromSlash(p)
	if strings.TrimSpace(local) == "" {
		return "", false
	}
	return local, true
}

func isFilesystemRoot(p string) bool {
	if p == "" {
		return true
	}
	clean := filepath.Clean(p)
	return clean == string(filepath.Separator) || filepath.Dir(clean) == clean
}

func hasNonEmptyJSONObject(raw json.RawMessage) bool {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" || trimmed == "{}" {
		return false
	}
	var obj map[string]json.RawMessage
	return json.Unmarshal(raw, &obj) == nil && len(obj) > 0
}

func hasAgyProjectFlag(args []string) bool {
	for _, a := range args {
		if a == "--project" || a == "--new-project" ||
			strings.HasPrefix(a, "--project=") || strings.HasPrefix(a, "--new-project=") {
			return true
		}
	}
	return false
}

// ParseAgyModelsOutput parses `agy models` stdout into grouped capability entries.
func ParseAgyModelsOutput(raw string) []api.ModelCapability {
	lines := strings.Split(raw, "\n")
	order := []string{}
	grouped := make(map[string]*api.ModelCapability)

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(strings.ToLower(trimmed), "fetching ") {
			continue
		}

		var rawID, rawLabel string
		if strings.Contains(trimmed, "\t") {
			parts := strings.SplitN(trimmed, "\t", 2)
			rawID = strings.TrimSpace(parts[0])
			if len(parts) > 1 {
				rawLabel = strings.TrimSpace(parts[1])
			}
		} else {
			fields := strings.Fields(trimmed)
			if len(fields) == 0 {
				continue
			}
			rawID = fields[0]
			if len(fields) > 1 {
				rawLabel = strings.Join(fields[1:], " ")
			}
		}
		if rawID == "" || strings.ContainsAny(rawID, " \t") {
			continue
		}

		stem, effort, hasSuffix := SplitAgyEffortSuffix(rawID)
		if !hasSuffix {
			if _, exists := grouped[rawID]; !exists {
				label := strings.TrimSpace(rawLabel)
				if label == "" {
					label = rawID
				}
				order = append(order, rawID)
				grouped[rawID] = &api.ModelCapability{
					ID:      rawID,
					Label:   label,
					Efforts: []string{},
				}
			}
			continue
		}

		entry, exists := grouped[stem]
		if !exists {
			label := cleanAgyGroupLabel(rawLabel, stem)
			order = append(order, stem)
			entry = &api.ModelCapability{
				ID:      stem,
				Label:   label,
				Efforts: []string{},
			}
			grouped[stem] = entry
		}
		if !sliceContains(entry.Efforts, effort) {
			entry.Efforts = append(entry.Efforts, effort)
		}
	}

	out := make([]api.ModelCapability, 0, len(order))
	for _, id := range order {
		entry := grouped[id]
		if len(entry.Efforts) > 0 {
			sortCapabilityEfforts(entry.Efforts)
			entry.DefaultEffort = pickPreferredEffort(entry.Efforts, "high", "medium")
		}
		out = append(out, *entry)
	}
	return SanitizeModelCapabilities(out)
}

func cleanAgyGroupLabel(rawLabel, fallbackStem string) string {
	cleaned := strings.TrimSpace(agyLabelTierRe.ReplaceAllString(rawLabel, ""))
	if cleaned == "" {
		return fallbackStem
	}
	return cleaned
}
