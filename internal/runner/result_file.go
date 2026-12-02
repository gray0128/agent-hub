package runner

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	MaxResultFileBytes        = 65536
	OrphanResultDirPrefix     = "ahub-result-"
	DefaultOrphanResultMaxAge = 1 * time.Hour
)

// prepareRunSandbox prepares the 0700 AHUB_RESULT_FILE sandbox directory (when spec.ResultFile is empty)
// and sanitized child process environment.
func prepareRunSandbox(spec RunSpec) (resultFile string, env []string, cleanup func(), err error) {
	cleanup = func() {}
	resultFile = strings.TrimSpace(spec.ResultFile)
	if resultFile == "" {
		resultDir, mkErr := os.MkdirTemp("", OrphanResultDirPrefix+"*")
		if mkErr != nil {
			return "", nil, cleanup, fmt.Errorf("create result temp dir: %w", mkErr)
		}
		resultFile = filepath.Join(resultDir, "result.json")
		cleanup = func() {
			_ = os.RemoveAll(resultDir)
		}
	}

	if len(spec.Env) > 0 {
		env = append([]string(nil), spec.Env...)
		hasResultEnv := false
		for _, entry := range env {
			if idx := strings.IndexByte(entry, '='); idx > 0 && strings.EqualFold(entry[:idx], "AHUB_RESULT_FILE") {
				hasResultEnv = true
				break
			}
		}
		if !hasResultEnv && resultFile != "" {
			env = append(env, "AHUB_RESULT_FILE="+resultFile)
		}
		return resultFile, env, cleanup, nil
	}

	env = BuildSanitizedEnv(spec.Run, spec.HubURL, spec.DelegationToken, resultFile)
	return resultFile, env, cleanup, nil
}

// CleanupOrphanResultDirs removes stale orphan ahub-result-* temp directories left behind
// by a crashed daemon. Fresh directories younger than maxAge are preserved so concurrent
// runs or parallel tests are never affected.
func CleanupOrphanResultDirs(tempDir string, maxAge time.Duration) (int, error) {
	root := strings.TrimSpace(tempDir)
	if root == "" {
		root = os.TempDir()
	}
	if maxAge < 0 {
		maxAge = DefaultOrphanResultMaxAge
	}

	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}

	cutoff := time.Now().Add(-maxAge)
	removed := 0
	var firstErr error
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, OrphanResultDirPrefix) {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 || !entry.IsDir() {
			continue
		}
		fullPath := filepath.Join(root, name)
		linfo, lerr := os.Lstat(fullPath)
		if lerr != nil {
			continue
		}
		if linfo.Mode()&os.ModeSymlink != 0 || !linfo.IsDir() {
			continue
		}
		if maxAge > 0 && !linfo.ModTime().Before(cutoff) {
			continue
		}
		if rmErr := os.RemoveAll(fullPath); rmErr != nil {
			if firstErr == nil {
				firstErr = rmErr
			}
			continue
		}
		removed++
	}
	return removed, firstErr
}

func readResultFile(path string) (json.RawMessage, string) {
	linfo, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ""
		}
		return nil, truncateStr(fmt.Sprintf("stat AHUB_RESULT_FILE: %v", err), 512)
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		return nil, "AHUB_RESULT_FILE must not be a symlink"
	}
	if linfo.IsDir() {
		return nil, "AHUB_RESULT_FILE must not be a directory"
	}
	if !linfo.Mode().IsRegular() {
		return nil, "AHUB_RESULT_FILE must be a regular file"
	}
	if linfo.Size() > MaxResultFileBytes {
		return nil, fmt.Sprintf("AHUB_RESULT_FILE exceeds %d bytes (%d)", MaxResultFileBytes, linfo.Size())
	}

	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ""
		}
		return nil, truncateStr(fmt.Sprintf("open AHUB_RESULT_FILE: %v", err), 512)
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil {
		return nil, truncateStr(fmt.Sprintf("stat opened AHUB_RESULT_FILE: %v", err), 512)
	}
	if !finfo.Mode().IsRegular() || !os.SameFile(linfo, finfo) {
		return nil, "AHUB_RESULT_FILE changed during read"
	}

	raw, err := io.ReadAll(io.LimitReader(f, MaxResultFileBytes+1))
	if err != nil {
		return nil, truncateStr(fmt.Sprintf("read AHUB_RESULT_FILE: %v", err), 512)
	}
	if len(raw) > MaxResultFileBytes {
		return nil, fmt.Sprintf("AHUB_RESULT_FILE exceeds %d bytes", MaxResultFileBytes)
	}

	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, "AHUB_RESULT_FILE is empty"
	}
	if !utf8.Valid(trimmed) {
		return nil, "AHUB_RESULT_FILE contains invalid UTF-8"
	}

	var compact bytes.Buffer
	if err := json.Compact(&compact, trimmed); err != nil {
		return nil, truncateStr(fmt.Sprintf("AHUB_RESULT_FILE invalid JSON: %v", err), 512)
	}
	return json.RawMessage(compact.Bytes()), ""
}
