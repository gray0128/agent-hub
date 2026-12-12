package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gray0128/agent-hub/internal/hub"
)

var version = "dev"

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}

	switch os.Args[1] {
	case "serve":
		if err := runServe(os.Args[2:]); err != nil {
			fmt.Fprintf(os.Stderr, "ahub-hub serve: %v\n", err)
			os.Exit(1)
		}
	case "key":
		if err := runKey(os.Args[2:]); err != nil {
			fmt.Fprintf(os.Stderr, "ahub-hub key: %v\n", err)
			os.Exit(1)
		}
	case "backup":
		if err := runBackup(os.Args[2:]); err != nil {
			fmt.Fprintf(os.Stderr, "ahub-hub backup: %v\n", err)
			os.Exit(1)
		}
	case "version", "--version", "-v":
		fmt.Println(version)
	case "-h", "--help", "help":
		usage()
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n", os.Args[1])
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, `ahub-hub - single-binary control plane for agent-hub

Usage:
  ahub-hub serve [--listen 127.0.0.1:8787] [--db /var/lib/ahub-hub/hub.db] [--lease-ttl 90s]
  ahub-hub key create [--db ...] --name <name> --scope <admin|client|node> [--node <node_id>] [--allow-unsandboxed] [--json]
  ahub-hub key list   [--db ...] [--json]
  ahub-hub key revoke [--db ...] <key_id>
  ahub-hub backup     [--db ...] --out <snapshot.db>
  ahub-hub version`)
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envDurationSec(key string, fallback time.Duration) time.Duration {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	if sec, err := strconv.Atoi(raw); err == nil && sec > 0 {
		return time.Duration(sec) * time.Second
	}
	if d, err := time.ParseDuration(raw); err == nil && d > 0 {
		return d
	}
	return fallback
}

func runServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	listen := fs.String("listen", envOr("AHUB_HUB_LISTEN", "127.0.0.1:8787"), "HTTP listen address")
	dbPath := fs.String("db", envOr("AHUB_HUB_DB", "/var/lib/ahub-hub/hub.db"), "SQLite database path")
	leaseTTL := fs.Duration("lease-ttl", envDurationSec("AHUB_LEASE_TTL_SEC", 90*time.Second), "Run lease TTL")
	staleAfter := fs.Duration("node-stale", envDurationSec("AHUB_NODE_STALE_SEC", 90*time.Second), "Node offline timeout")
	if err := fs.Parse(args); err != nil {
		return err
	}

	store, err := hub.OpenStore(*dbPath, *leaseTTL)
	if err != nil {
		return err
	}
	defer store.Close()

	logger := log.New(os.Stderr, "", log.LstdFlags)
	srv := hub.NewServer(store, hub.Config{
		ListenAddr:     *listen,
		DBPath:         *dbPath,
		AdminToken:     strings.TrimSpace(os.Getenv("AHUB_ADMIN_TOKEN")),
		LeaseTTL:       *leaseTTL,
		NodeStaleAfter: *staleAfter,
		Logger:         logger,
	})

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	srv.StartReaper(ctx)

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return fmt.Errorf("listen %s: %w", *listen, err)
	}

	httpSrv := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Printf("[ahub-hub] version=%s listening on http://%s db=%s", version, ln.Addr().String(), *dbPath)
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case <-ctx.Done():
		logger.Printf("[ahub-hub] shutting down...")
		srv.Close()
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return httpSrv.Shutdown(shutCtx)
	case err := <-errCh:
		return err
	}
}

func runKey(args []string) error {
	if len(args) < 1 {
		return errors.New("expected subcommand: create | list | revoke")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "create":
		fs := flag.NewFlagSet("key create", flag.ContinueOnError)
		dbPath := fs.String("db", envOr("AHUB_HUB_DB", "/var/lib/ahub-hub/hub.db"), "SQLite database path")
		name := fs.String("name", "", "Key display name")
		scope := fs.String("scope", "client", "Scope: admin | client | node")
		nodeID := fs.String("node", "", "Bound node_id (required for scope=node)")
		allowUnsandboxed := fs.Bool("allow-unsandboxed", false, "Allow sandbox=false runs")
		asJSON := fs.Bool("json", false, "Output JSON")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		store, err := hub.OpenStore(*dbPath, 90*time.Second)
		if err != nil {
			return err
		}
		defer store.Close()

		rec, token, err := store.CreateAPIKey(context.Background(), *name, *scope, *nodeID, *allowUnsandboxed)
		if err != nil {
			return err
		}
		if *asJSON {
			return json.NewEncoder(os.Stdout).Encode(map[string]interface{}{
				"ok":    true,
				"key":   rec,
				"token": token,
			})
		}
		fmt.Printf("id=%s name=%s scope=%s\ntoken=%s\n", rec.ID, rec.Name, rec.Scope, token)
		return nil

	case "list":
		fs := flag.NewFlagSet("key list", flag.ContinueOnError)
		dbPath := fs.String("db", envOr("AHUB_HUB_DB", "/var/lib/ahub-hub/hub.db"), "SQLite database path")
		asJSON := fs.Bool("json", false, "Output JSON")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		store, err := hub.OpenStore(*dbPath, 90*time.Second)
		if err != nil {
			return err
		}
		defer store.Close()

		keys, err := store.ListAPIKeys(context.Background())
		if err != nil {
			return err
		}
		if *asJSON {
			return json.NewEncoder(os.Stdout).Encode(map[string]interface{}{
				"ok":   true,
				"keys": keys,
			})
		}
		for _, k := range keys {
			status := "active"
			if k.RevokedAt != nil {
				status = "revoked"
			}
			bound := "-"
			if k.BoundNodeID != nil {
				bound = *k.BoundNodeID
			}
			fmt.Printf("%s\t%s\t%s\tnode=%s\tunsandboxed=%v\t%s\n", k.ID, k.Name, k.Scope, bound, k.AllowUnsandboxed, status)
		}
		return nil

	case "revoke":
		fs := flag.NewFlagSet("key revoke", flag.ContinueOnError)
		dbPath := fs.String("db", envOr("AHUB_HUB_DB", "/var/lib/ahub-hub/hub.db"), "SQLite database path")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if fs.NArg() != 1 {
			return errors.New("usage: ahub-hub key revoke [--db ...] <key_id>")
		}
		store, err := hub.OpenStore(*dbPath, 90*time.Second)
		if err != nil {
			return err
		}
		defer store.Close()
		if err := store.RevokeAPIKey(context.Background(), fs.Arg(0)); err != nil {
			return err
		}
		fmt.Printf("revoked %s\n", fs.Arg(0))
		return nil

	default:
		return fmt.Errorf("unknown key subcommand %q", sub)
	}
}

func runBackup(args []string) error {
	fs := flag.NewFlagSet("backup", flag.ContinueOnError)
	dbPath := fs.String("db", envOr("AHUB_HUB_DB", "/var/lib/ahub-hub/hub.db"), "SQLite database path")
	outPath := fs.String("out", "", "Destination snapshot path")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if strings.TrimSpace(*outPath) == "" {
		return errors.New("--out is required")
	}
	store, err := hub.OpenStore(*dbPath, 90*time.Second)
	if err != nil {
		return err
	}
	defer store.Close()
	return store.Backup(context.Background(), *outPath)
}
