package agydesktop

import (
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gray0128/agent-hub/internal/config"
)

const (
	SidecarID               = "ahub-desktop-bridge"
	AgentName               = "agy-desktop"
	DefaultModelSpec        = "gemini-4-hydrogen@high"
	DefaultSuppressCooldown = 60 * time.Second
	maxUnixSocketPathBytes  = 100
)

func DefaultSocketPath() string {
	dir, err := config.ConfigDir()
	if err == nil && strings.TrimSpace(dir) != "" {
		return filepath.Join(dir, "agy-desktop.sock")
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return DefaultSocketPathForHome(home)
}

func DefaultSocketPathForHome(home string) string {
	return filepath.Join(home, ".config", "ahub", "agy-desktop.sock")
}

func DefaultRegistryPath() string {
	dir, err := config.ConfigDir()
	if err == nil && strings.TrimSpace(dir) != "" {
		return filepath.Join(dir, "agy-desktop-managed.json")
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return DefaultRegistryPathForHome(home)
}

func DefaultRegistryPathForHome(home string) string {
	return filepath.Join(home, ".config", "ahub", "agy-desktop-managed.json")
}

func DefaultAntigravityConfigPath() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return DefaultAntigravityConfigPathForHome(home)
}

func DefaultAntigravityConfigPathForHome(home string) string {
	return filepath.Join(home, ".gemini", "config", "config.json")
}

func DefaultAntigravityProjectsDir() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return DefaultAntigravityProjectsDirForHome(home)
}

func DefaultAntigravityProjectsDirForHome(home string) string {
	return filepath.Join(home, ".gemini", "config", "projects")
}

func DefaultSidecarDir() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return DefaultSidecarDirForHome(home)
}

func DefaultSidecarDirForHome(home string) string {
	return filepath.Join(home, ".gemini", "config", "sidecars", SidecarID)
}

func DefaultAppDataDir() string {
	if override := strings.TrimSpace(os.Getenv("ANTIGRAVITY_APP_DATA_DIR")); override != "" {
		return config.ExpandPath(override)
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return DefaultAppDataDirForHome(home)
}

func DefaultAppDataDirForHome(home string) string {
	return filepath.Join(home, ".gemini", "antigravity")
}

func TranscriptPath(appDataDir, convID string) string {
	if strings.TrimSpace(appDataDir) == "" || strings.TrimSpace(convID) == "" {
		return ""
	}
	return filepath.Join(appDataDir, "brain", convID, ".system_generated", "logs", "transcript.jsonl")
}
