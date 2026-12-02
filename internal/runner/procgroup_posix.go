//go:build unix

package runner

import (
	"errors"
	"os/exec"
	"syscall"
	"time"
)

type managedProc struct {
	cmd *exec.Cmd
}

func startManagedProcess(cmd *exec.Cmd) (*managedProc, error) {
	configureProcGroup(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &managedProc{cmd: cmd}, nil
}

func (p *managedProc) Kill(grace time.Duration) {
	if p == nil {
		return
	}
	killProcessGroup(p.cmd, grace)
}

func (p *managedProc) Close() {}

func killProcessGroup(cmd *exec.Cmd, grace time.Duration) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	if pid <= 0 {
		return
	}
	pgid, err := syscall.Getpgid(pid)
	if err != nil || pgid <= 0 {
		pgid = pid
	}
	if !processGroupAlive(pgid) {
		return
	}

	_ = syscall.Kill(-pgid, syscall.SIGTERM)

	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		if !processGroupAlive(pgid) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}

	_ = syscall.Kill(-pgid, syscall.SIGKILL)
	killDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(killDeadline) {
		if !processGroupAlive(pgid) {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func processGroupAlive(pgid int) bool {
	err := syscall.Kill(-pgid, 0)
	if err == nil {
		return true
	}
	return !errors.Is(err, syscall.ESRCH)
}

func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	if err == nil {
		return true
	}
	return !errors.Is(err, syscall.ESRCH)
}
