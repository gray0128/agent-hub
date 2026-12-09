package cli

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/gray0128/agent-hub/internal/agydesktop"
	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
)

func runNodeAgyDesktop(g globalOpts, args []string, version string) int {
	if len(args) == 0 {
		return failUsage(g.JSON, "usage: ahub node agy-desktop install|status|uninstall|sidecar|acp ...")
	}
	sub := args[0]
	subArgs := args[1:]

	switch sub {
	case "sidecar":
		fs := flag.NewFlagSet("node agy-desktop sidecar", flag.ContinueOnError)
		fs.SetOutput(os.Stderr)
		var socketPath, registryPath string
		fs.StringVar(&socketPath, "socket", "", "Unix domain socket path")
		fs.StringVar(&registryPath, "registry", "", "managed conversations registry JSON path")
		if err := parseFlagsFlexible(fs, subArgs, map[string]bool{"--socket": true, "--registry": true}); err != nil {
			return failFlagParse(g.JSON, err)
		}
		if strings.TrimSpace(socketPath) != "" {
			socketPath = config.ExpandPath(socketPath)
		}
		if strings.TrimSpace(registryPath) != "" {
			registryPath = config.ExpandPath(registryPath)
		}
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		if err := agydesktop.RunSidecar(ctx, agydesktop.SidecarOptions{
			SocketPath:   socketPath,
			RegistryPath: registryPath,
			Stderr:       os.Stderr,
		}); err != nil {
			return failErr(g.JSON, err)
		}
		return api.ExitOK

	case "acp":
		fs := flag.NewFlagSet("node agy-desktop acp", flag.ContinueOnError)
		fs.SetOutput(os.Stderr)
		var socketPath string
		var allowSandboxPolicy bool
		fs.StringVar(&socketPath, "socket", "", "Unix domain socket path")
		fs.BoolVar(&allowSandboxPolicy, "allow-desktop-policy-on-sandbox", false, "allow sandbox=true runs using Desktop Project policy")
		if err := parseFlagsFlexible(fs, subArgs, map[string]bool{"--socket": true}); err != nil {
			return failFlagParse(g.JSON, err)
		}
		if strings.TrimSpace(socketPath) != "" {
			socketPath = config.ExpandPath(socketPath)
		} else {
			socketPath = agydesktop.DefaultSocketPath()
		}
		srv := agydesktop.NewACPServer(agydesktop.ACPServerOptions{
			Bridge:                      agydesktop.NewUDSBridgeClient(socketPath),
			Version:                     version,
			AllowDesktopPolicyOnSandbox: allowSandboxPolicy,
			Stderr:                      os.Stderr,
		})
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		if err := srv.Serve(ctx, os.Stdin, os.Stdout); err != nil {
			return failErr(g.JSON, err)
		}
		return api.ExitOK

	case "install":
		fs := flag.NewFlagSet("node agy-desktop install", flag.ContinueOnError)
		fs.SetOutput(os.Stderr)
		var projectID, binPath, cfgPath, socketPath, registryPath string
		var allowSandboxPolicy bool
		fs.StringVar(&projectID, "project-id", "", "placeholder Antigravity project UUID for sidecar registration")
		fs.StringVar(&binPath, "bin", "", "override ahub binary path")
		fs.StringVar(&cfgPath, "config", "", "node.json config path")
		fs.StringVar(&socketPath, "socket", "", "override UDS socket path")
		fs.StringVar(&registryPath, "registry", "", "override managed registry JSON path")
		fs.BoolVar(&allowSandboxPolicy, "allow-desktop-policy-on-sandbox", false, "register --allow-desktop-policy-on-sandbox on agents.agy-desktop")
		valFlags := map[string]bool{
			"--project-id": true, "--bin": true, "--config": true,
			"--socket": true, "--registry": true,
		}
		if err := parseFlagsFlexible(fs, subArgs, valFlags); err != nil {
			return failFlagParse(g.JSON, err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		res, err := agydesktop.Install(ctx, agydesktop.InstallOptions{
			ProjectID:                   projectID,
			BinPath:                     binPath,
			ConfigPath:                  cfgPath,
			SocketPath:                  socketPath,
			RegistryPath:                registryPath,
			AllowDesktopPolicyOnSandbox: allowSandboxPolicy,
		})
		if err != nil {
			return failErr(g.JSON, err)
		}
		if g.JSON {
			writeJSON(res)
		} else {
			fmt.Printf("Installed agy-desktop bridge (placeholder_project=%s, sidecar_ready=%v, ls_reachable=%v)\n",
				res.PlaceholderProj, res.SidecarReady, res.LSReachable)
			fmt.Printf("  sidecar.json: %s\n", res.SidecarJSONPath)
			fmt.Printf("  node.json:    %s\n", res.NodeConfigPath)
			fmt.Printf("  socket:       %s\n", res.SocketPath)
		}
		return api.ExitOK

	case "status":
		fs := flag.NewFlagSet("node agy-desktop status", flag.ContinueOnError)
		fs.SetOutput(os.Stderr)
		var cfgPath, socketPath, registryPath string
		fs.StringVar(&cfgPath, "config", "", "node.json config path")
		fs.StringVar(&socketPath, "socket", "", "override UDS socket path")
		fs.StringVar(&registryPath, "registry", "", "override managed registry JSON path")
		valFlags := map[string]bool{"--config": true, "--socket": true, "--registry": true}
		if err := parseFlagsFlexible(fs, subArgs, valFlags); err != nil {
			return failFlagParse(g.JSON, err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		res, err := agydesktop.Status(ctx, agydesktop.StatusOptions{
			ConfigPath:   cfgPath,
			SocketPath:   socketPath,
			RegistryPath: registryPath,
		})
		if err != nil {
			return failErr(g.JSON, err)
		}
		if g.JSON {
			writeJSON(res)
		} else {
			fmt.Printf("sidecar_installed=%v sidecar_enabled=%v agent_registered=%v sidecar_ready=%v ls_reachable=%v pid=%d active=%d cooling=%d\n",
				res.SidecarInstalled, res.SidecarEnabled, res.AgentRegistered, res.SidecarReady, res.LSReachable,
				res.SidecarPID, res.ManagedStats.ActiveCount, res.ManagedStats.CoolingCount)
		}
		return api.ExitOK

	case "uninstall":
		fs := flag.NewFlagSet("node agy-desktop uninstall", flag.ContinueOnError)
		fs.SetOutput(os.Stderr)
		var cfgPath, socketPath, registryPath string
		fs.StringVar(&cfgPath, "config", "", "node.json config path")
		fs.StringVar(&socketPath, "socket", "", "override UDS socket path")
		fs.StringVar(&registryPath, "registry", "", "override managed registry JSON path")
		valFlags := map[string]bool{"--config": true, "--socket": true, "--registry": true}
		if err := parseFlagsFlexible(fs, subArgs, valFlags); err != nil {
			return failFlagParse(g.JSON, err)
		}
		res, err := agydesktop.Uninstall(agydesktop.UninstallOptions{
			ConfigPath:   cfgPath,
			SocketPath:   socketPath,
			RegistryPath: registryPath,
		})
		if err != nil {
			return failErr(g.JSON, err)
		}
		if g.JSON {
			writeJSON(res)
		} else {
			fmt.Printf("Uninstalled agy-desktop bridge (removed_sidecar=%v, updated_gemini_config=%v, updated_node_config=%v)\n",
				res.RemovedSidecar, res.UpdatedGeminiCfg, res.UpdatedNodeCfg)
		}
		return api.ExitOK

	default:
		return failUsage(g.JSON, "usage: ahub node agy-desktop install|status|uninstall|sidecar|acp ...")
	}
}
