package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestKeyCreateValidatesBeforeOpeningStore(t *testing.T) {
	db := filepath.Join(t.TempDir(), "absent", "hub.db")
	for _, tc := range []struct{ name, scope, want string }{
		{"web-admin", "admi", "scope"},
		{" ", "admin", "name"},
		{"workstation", "node", "--node"},
	} {
		err := runKey([]string{"create", "--db", db, "--name", tc.name, "--scope", tc.scope})
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("expected %q, got %v", tc.want, err)
		}
		if _, err := os.Stat(filepath.Dir(db)); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("invalid key arguments touched database directory")
		}
	}
}

func TestKeyCreateDatabaseAccessError(t *testing.T) {
	// A directory in the database slot deterministically produces SQLITE_CANTOPEN even as root.
	err := runKey([]string{"create", "--db", t.TempDir(), "--name", "web-admin", "--scope", "admin"})
	if err == nil || !strings.Contains(err.Error(), "SQLITE_CANTOPEN") || !strings.Contains(err.Error(), "directory") || strings.Contains(err.Error(), "out of memory") {
		t.Fatalf("unexpected error: %v", err)
	}
}
