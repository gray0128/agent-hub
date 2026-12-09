//go:build !windows

package agydesktop

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ListenUDS creates a 0700 parent dir and 0600 Unix domain socket listener, cleaning up stale sockets safely.
func ListenUDS(socketPath string) (net.Listener, func(), error) {
	cleanPath := filepath.Clean(strings.TrimSpace(socketPath))
	if cleanPath == "" || cleanPath == "." {
		return nil, nil, errors.New("socket path is empty")
	}
	if len(cleanPath) > maxUnixSocketPathBytes {
		return nil, nil, fmt.Errorf("socket path %q (%d bytes) exceeds Unix sun_path safety limit (%d bytes)", cleanPath, len(cleanPath), maxUnixSocketPathBytes)
	}
	if err := os.MkdirAll(filepath.Dir(cleanPath), 0o700); err != nil {
		return nil, nil, err
	}

	if fi, err := os.Lstat(cleanPath); err == nil {
		if fi.Mode()&os.ModeSocket == 0 {
			return nil, nil, fmt.Errorf("refusing to remove non-socket path %q", cleanPath)
		}
		conn, dialErr := net.DialTimeout("unix", cleanPath, 300*time.Millisecond)
		if dialErr == nil {
			_ = conn.Close()
			return nil, nil, ErrSocketInUse
		}
		if removeErr := os.Remove(cleanPath); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			return nil, nil, removeErr
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, nil, err
	}

	ln, err := net.Listen("unix", cleanPath)
	if err != nil {
		return nil, nil, err
	}
	if err := os.Chmod(cleanPath, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(cleanPath)
		return nil, nil, err
	}
	origInfo, _ := os.Lstat(cleanPath)

	cleanup := func() {
		_ = ln.Close()
		curInfo, err := os.Lstat(cleanPath)
		if err != nil {
			return
		}
		if curInfo.Mode()&os.ModeSocket == 0 {
			return
		}
		if origInfo == nil || os.SameFile(origInfo, curInfo) {
			_ = os.Remove(cleanPath)
		}
	}
	return ln, cleanup, nil
}

func NewUDSHTTPClient(socketPath string, timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 2 * time.Second}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socketPath)
		},
	}
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	return &http.Client{
		Transport: tr,
		Timeout:   timeout,
	}
}
