package runner

import (
	"os"
	"strconv"
	"strings"

	"github.com/gray0128/agent-hub/internal/api"
)

var envAllowlist = map[string]bool{
	"PATH":              true,
	"HOME":              true,
	"USER":              true,
	"LOGNAME":           true,
	"SHELL":             true,
	"LANG":              true,
	"LC_ALL":            true,
	"TMPDIR":            true,
	"TEMP":              true,
	"TMP":               true,
	"TERM":              true,
	"SSH_AUTH_SOCK":     true,
	"CODEX_HOME":           true,
	"CLAUDE_CONFIG_DIR":    true,
	"CODEBUDDY_CONFIG_DIR": true,
	"PI_CODING_AGENT_DIR":  true,
	"USERPROFILE":          true,
	"APPDATA":           true,
	"LOCALAPPDATA":      true,
	"SYSTEMROOT":        true,
	"COMSPEC":           true,
	"PATHEXT":           true,
}

// BuildBaseSanitizedEnv keeps minimal runtime variables and strips AHUB_TOKEN and secrets.
// Key matching is case-insensitive while preserving original key casing (required on Windows for Path, SystemRoot, ComSpec).
func BuildBaseSanitizedEnv() []string {
	return buildBaseSanitizedEnvFrom(os.Environ())
}

func buildBaseSanitizedEnvFrom(environ []string) []string {
	out := make([]string, 0, 24)
	for _, entry := range environ {
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 {
			continue
		}
		upperKey := strings.ToUpper(entry[:idx])
		if envAllowlist[upperKey] || strings.HasPrefix(upperKey, "XDG_") {
			out = append(out, entry)
		}
	}
	return out
}

func BuildSanitizedEnv(run api.RunRecord, hubURL, delegationToken, resultFile string) []string {
	out := BuildBaseSanitizedEnv()

	if delegationToken != "" {
		out = append(out, "AHUB_TOKEN="+delegationToken)
		if hubURL != "" {
			out = append(out, "AHUB_URL="+hubURL)
		}
	}
	if strings.TrimSpace(resultFile) != "" {
		out = append(out, "AHUB_RESULT_FILE="+resultFile)
	}
	out = append(out,
		"AHUB_RUN_ID="+run.ID,
		"AHUB_THREAD_ID="+run.ThreadID,
		"AHUB_ROOT_RUN_ID="+run.RootRunID,
		"AHUB_DEPTH="+strconv.Itoa(run.Depth),
	)
	return out
}
