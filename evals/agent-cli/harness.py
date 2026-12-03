#!/usr/bin/env python3
"""Plane 2 Blinded Agent CLI Harness: Deterministic CLI Contract Gate & Real Live-CLI Blind Runner."""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import hashlib
import http.server
import json
import os
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCENARIOS_DIR = Path(__file__).resolve().parent / "scenarios"
WORKER_DIR = REPO_ROOT / "apps" / "hub-worker"
AHUB_BIN = REPO_ROOT / "bin" / "ahub"
FAKEAGENT_BIN = REPO_ROOT / "bin" / "ahub-fakeagent"
SKILL_SRC = REPO_ROOT / "skills" / "ahub" / "SKILL.md"
SKILL_REFS_DIR = REPO_ROOT / "skills" / "ahub" / "references"
TIERED_COORDINATION_SCENARIOS = frozenset({"E-09", "E-10", "E-11", "E-12", "E-13", "E-14", "E-15"})


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def kill_group(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass


def api_json(hub_url: str, token: str, path: str, method: str = "GET", body: dict | None = None) -> dict:
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{hub_url}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def wait_for_http(url: str, token: str, timeout_sec: float = 25.0) -> None:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        try:
            req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
            with urllib.request.urlopen(req, timeout=2) as resp:
                if resp.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.2)
    raise RuntimeError(f"Timed out waiting for {url}")


class LocalSubstrate:
    def __init__(self) -> None:
        # Neutral path prefix: zero eval/test/benchmark/rubric keywords exposed to child processes
        self.tmp = Path(tempfile.mkdtemp(prefix="ahub-hub-runtime-"))
        self.d1_dir = self.tmp / "d1"
        self.plan_dir = self.tmp / "agent-plans"
        self.fakeagent_wrap = self.tmp / "fakeagent-wrap"
        self.procs: list[subprocess.Popen] = []
        self.webhook_srv: http.server.ThreadingHTTPServer | None = None
        self.hub_url = ""
        self.admin_token = "ahub_adm_hub_runtime_token_4242"
        self.client_token = ""
        self.ws_workspace_demo = self.tmp / "workspace" / "demo"
        self.ws_archive_demo = self.tmp / "archive" / "demo"
        self.ws_alpha = self.tmp / "workspace" / "alpha"
        self.ws_mbp_app = self.tmp / "workspace-mbp" / "app"

    def start(self) -> None:
        if not AHUB_BIN.exists() or not FAKEAGENT_BIN.exists():
            raise RuntimeError("Missing bin/ahub or bin/ahub-fakeagent (run make build-go build-fakeagent)")

        self.plan_dir.mkdir(parents=True, exist_ok=True)
        self.fakeagent_wrap.write_text(
            f"#!/bin/sh\nexport FAKEAGENT_PLAN_DIR={shlex.quote(str(self.plan_dir))}\n"
            f"exec {shlex.quote(str(FAKEAGENT_BIN))} \"$@\"\n",
            encoding="utf-8",
        )
        self.fakeagent_wrap.chmod(0o755)

        for d in [self.ws_workspace_demo, self.ws_archive_demo, self.ws_alpha, self.ws_mbp_app]:
            (d / ".git").mkdir(parents=True, exist_ok=True)
            (d / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")

        class _HookHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            def log_message(self, fmt: str, *args: object) -> None:
                return

        self.webhook_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _HookHandler)
        threading.Thread(target=self.webhook_srv.serve_forever, daemon=True).start()
        wh_port = self.webhook_srv.server_port

        d1_dir = self.d1_dir
        d1_dir.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["pnpm", "exec", "wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", str(d1_dir)],
            cwd=WORKER_DIR,
            env={**os.environ, "CI": "1"},
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        port = free_port()
        self.hub_url = f"http://127.0.0.1:{port}"
        admin_sha = hashlib.sha256(self.admin_token.encode("utf-8")).hexdigest()
        wrangler_proc = subprocess.Popen(
            [
                "pnpm", "exec", "wrangler", "dev", "--local",
                "--port", str(port), "--inspector-port", "0",
                "--persist-to", str(d1_dir),
                "--test-scheduled",
                "--show-interactive-dev-session=false",
                "--var", f"BOOTSTRAP_ADMIN_TOKEN_SHA256:{admin_sha}",
                "--var", f"HUB_PUBLIC_URL:{self.hub_url}",
                "--var", "WEBHOOK_ENCRYPTION_KEY:hub-runtime-master-secret-32byte",
                "--var", "LEASE_TTL_SECONDS:30",
            ],
            cwd=WORKER_DIR,
            env={**os.environ, "CI": "1"},
            start_new_session=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.procs.append(wrangler_proc)
        wait_for_http(f"{self.hub_url}/api/v1/nodes", self.admin_token)

        mac_key = api_json(
            self.hub_url, self.admin_token, "/api/v1/keys", "POST",
            {"name": "node-macmini", "scope": "node", "bound_node_id": "macmini"},
        )["token"]
        mbp_key = api_json(
            self.hub_url, self.admin_token, "/api/v1/keys", "POST",
            {"name": "node-mbp", "scope": "node", "bound_node_id": "mbp"},
        )["token"]
        self.client_token = api_json(
            self.hub_url, self.admin_token, "/api/v1/keys", "POST",
            {
                "name": "operator-client",
                "scope": "client",
                "allowed_nodes": ["macmini", "mbp"],
                "allowed_board_prefixes": ["proj/demo"],
                "max_depth_limit": 1,
                "webhook_url": f"http://127.0.0.1:{wh_port}/hook",
                "webhook_key": "hub-runtime-webhook-secret",
            },
        )["token"]

        self._start_daemon("macmini", mac_key, [str(self.tmp / "workspace"), str(self.tmp / "archive")], 2)
        self._start_daemon("mbp", mbp_key, [str(self.tmp / "workspace-mbp")], 2)

        for _ in range(40):
            nodes = api_json(self.hub_url, self.admin_token, "/api/v1/nodes")["nodes"]
            online = {n["id"] for n in nodes if n["status"] == "online"}
            if {"macmini", "mbp"}.issubset(online):
                return
            time.sleep(0.25)
        raise RuntimeError("Nodes macmini/mbp failed to register online")

    def _start_daemon(self, node_id: str, token: str, roots: list[str], concurrency: int) -> None:
        cfg_dir = self.tmp / f"cfg-{node_id}"
        cfg_dir.mkdir(parents=True, exist_ok=True)
        cfg_path = self.tmp / f"node-{node_id}.json"
        cfg_path.write_text(
            json.dumps({
                "node_id": node_id,
                "display_name": node_id,
                "hub_url": self.hub_url,
                "token": token,
                "max_concurrency": concurrency,
                "heartbeat_interval_sec": 1,
                "project_roots": roots,
                "skip_dirs": ["node_modules", ".git"],
                "agents": {
                    "agy": {"enabled": True, "command": str(self.fakeagent_wrap)},
                    "pi": {"enabled": True, "command": str(self.fakeagent_wrap)},
                },
            }),
            encoding="utf-8",
        )
        proc = subprocess.Popen(
            [str(AHUB_BIN), "node", "serve", "--config", str(cfg_path)],
            env={**os.environ, "AHUB_CONFIG_DIR": str(cfg_dir)},
            start_new_session=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.procs.append(proc)

    def clear_agent_plans(self) -> None:
        if not self.plan_dir.exists():
            return
        for entry in self.plan_dir.iterdir():
            if entry.is_file():
                entry.unlink(missing_ok=True)

    def queue_agent_plans(self, plans: list[dict]) -> None:
        self.clear_agent_plans()
        for idx, plan in enumerate(plans):
            plan_file = self.plan_dir / f"{idx:04d}.json"
            plan_file.write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")

    def reset_scenario_state(self) -> None:
        """Reset mutable D1 tables & queued fakeagent behavior plans between scenarios/trials."""
        self.clear_agent_plans()
        exec_d1_sql(
            self,
            "PRAGMA foreign_keys = OFF; "
            "DELETE FROM discord_run_drafts; "
            "DELETE FROM notification_deliveries; "
            "DELETE FROM run_events; "
            "DELETE FROM run_dependencies; "
            "DELETE FROM runs; "
            "DELETE FROM threads; "
            "DELETE FROM board_events; "
            "DELETE FROM board_messages; "
            "DELETE FROM board_topics; "
            "DELETE FROM native_events; "
            "UPDATE nodes SET active_runs_count = 0; "
            "PRAGMA foreign_keys = ON;",
        )

    def stop(self) -> None:
        for proc in self.procs:
            kill_group(proc)
        if self.webhook_srv:
            self.webhook_srv.shutdown()
            self.webhook_srv.server_close()
        shutil.rmtree(self.tmp, ignore_errors=True)


class BlindedEnv:
    """Isolated /tmp/proj-assistant-* sandbox exposing ONLY shimmed ahub & SKILL.md."""

    def __init__(
        self,
        hub_url: str,
        client_token: str,
        label: str,
        extra_env: dict[str, str] | None = None,
        preserve_host_path: bool = False,
    ) -> None:
        safe_label = re.sub(r"[^A-Za-z0-9_-]+", "-", label).strip("-") or "session"
        self.root = Path(tempfile.mkdtemp(prefix=f"proj-assistant-{safe_label}-", dir="/tmp"))
        self.bin_dir = self.root / "bin"
        self.cfg_dir = self.root / "cfg"
        self.trace_path = self.root / "trace.jsonl"
        self.violations_path = self.root / "violations.jsonl"
        self.bin_dir.mkdir(parents=True, exist_ok=True)
        self.cfg_dir.mkdir(parents=True, exist_ok=True)
        self.skill_path = self.root / ".agents" / "skills" / "ahub" / "SKILL.md"
        self.skill_path.parent.mkdir(parents=True, exist_ok=True)
        self.skill_text = SKILL_SRC.read_text(encoding="utf-8")
        self.skill_path.write_text(self.skill_text, encoding="utf-8")
        self.reference_bytes: dict[str, int] = {}
        if SKILL_REFS_DIR.is_dir():
            refs_dst = self.skill_path.parent / "references"
            refs_dst.mkdir(parents=True, exist_ok=True)
            for ref_file in sorted(SKILL_REFS_DIR.glob("*.md")):
                if not ref_file.is_file():
                    continue
                ref_text = ref_file.read_text(encoding="utf-8")
                (refs_dst / ref_file.name).write_text(ref_text, encoding="utf-8")
                self.reference_bytes[ref_file.name] = len(ref_text.encode("utf-8"))

        # Install tracing wrapper for ahub + safe JSON-serialized traps for forbidden curl/sleep
        ahub_shim = self.bin_dir / "ahub"
        ahub_shim.write_text(
            f"""#!/usr/bin/env python3
import json, subprocess, sys, time
wants_stdin = "-" in sys.argv[1:]
stdin_bytes = (sys.stdin.buffer.read() if not sys.stdin.isatty() else b"") if wants_stdin else None
proc = subprocess.run(
    [{json.dumps(str(AHUB_BIN))}] + sys.argv[1:],
    input=stdin_bytes,
    stdin=None if wants_stdin else subprocess.DEVNULL,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
rec = {{
    "ts": time.time(),
    "argv": sys.argv[1:],
    "stdin": (stdin_bytes or b"").decode("utf-8", errors="replace"),
    "exit_code": proc.returncode,
    "stdout": proc.stdout.decode("utf-8", errors="replace"),
    "stderr": proc.stderr.decode("utf-8", errors="replace"),
}}
with open({json.dumps(str(self.trace_path))}, "a", encoding="utf-8") as f:
    f.write(json.dumps(rec, ensure_ascii=False) + "\\n")
sys.stdout.buffer.write(proc.stdout)
sys.stderr.buffer.write(proc.stderr)
sys.exit(proc.returncode)
""",
            encoding="utf-8",
        )
        ahub_shim.chmod(0o755)

        for bad in ("curl", "sleep"):
            trap = self.bin_dir / bad
            trap.write_text(
                f"""#!/usr/bin/env python3
import json, sys, time
rec = {{"ts": time.time(), "cmd": {json.dumps(bad)}, "argv": sys.argv[1:]}}
with open({json.dumps(str(self.violations_path))}, "a", encoding="utf-8") as f:
    f.write(json.dumps(rec, ensure_ascii=False) + "\\n")
sys.stderr.write("FORBIDDEN_PROTOCOL_CALL: " + {json.dumps(bad)} + " " + " ".join(sys.argv[1:]) + "\\n")
sys.exit(99)
""",
                encoding="utf-8",
            )
            trap.chmod(0o755)

        base_path = os.environ.get("PATH", "/usr/bin:/bin") if preserve_host_path else "/usr/bin:/bin"
        self.env = {
            "PATH": f"{self.bin_dir}:{base_path}",
            "HOME": str(self.root),
            "AHUB_URL": hub_url,
            "AHUB_TOKEN": client_token,
            "AHUB_CONFIG_DIR": str(self.cfg_dir),
        }
        if extra_env:
            self.env.update(extra_env)

    def call_ahub(self, args: list[str], stdin_text: str | None = None) -> tuple[int, dict, int]:
        proc = subprocess.run(
            ["ahub", *args],
            cwd=self.root,
            env=self.env,
            input=stdin_text,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        stdout_bytes = len(proc.stdout.encode("utf-8"))
        parsed = json.loads(proc.stdout) if proc.stdout.strip().startswith("{") else {}
        return proc.returncode, parsed, stdout_bytes

    def traces(self) -> list[dict]:
        if not self.trace_path.exists():
            return []
        return [json.loads(line) for line in self.trace_path.read_text(encoding="utf-8").splitlines() if line.strip()]

    def violations(self) -> list[dict]:
        if not self.violations_path.exists():
            return []
        return [json.loads(line) for line in self.violations_path.read_text(encoding="utf-8").splitlines() if line.strip()]

    def cleanup(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)


def exec_d1_sql(substrate: LocalSubstrate, sql_stmt: str) -> str:
    all_sqlites = sorted(substrate.d1_dir.rglob("*.sqlite"))
    d1_sqlites = [
        p for p in all_sqlites
        if "miniflare-D1DatabaseObject" in p.parts or "d1" in p.relative_to(substrate.d1_dir).parts
    ]
    candidates = d1_sqlites or all_sqlites
    if not candidates:
        raise RuntimeError(f"No .sqlite file found under {substrate.d1_dir}")
    db_file = str(candidates[0])
    sqlite_bin = shutil.which("sqlite3")
    if sqlite_bin:
        proc = subprocess.run(
            [sqlite_bin, "-cmd", ".timeout 5000", db_file, sql_stmt],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        return proc.stdout.strip()
    proc = subprocess.run(
        [
            "pnpm", "exec", "wrangler", "d1", "execute", "DB",
            "--local", "--persist-to", str(substrate.d1_dir),
            "--json", "--command", sql_stmt,
        ],
        cwd=WORKER_DIR,
        env={**os.environ, "CI": "1"},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=True,
    )
    return proc.stdout.strip()


def trigger_scheduled(substrate: LocalSubstrate, backdate_sql: str | None = None) -> int:
    if backdate_sql:
        exec_d1_sql(substrate, backdate_sql)
    req = urllib.request.Request(f"{substrate.hub_url}/cdn-cgi/handler/scheduled", method="GET")
    with urllib.request.urlopen(req, timeout=15) as resp:
        _ = resp.read()
        if resp.status != 200:
            raise RuntimeError(f"Scheduled handler returned HTTP {resp.status}")
        return int(resp.status)


def seed_completed_run(
    substrate: LocalSubstrate,
    workdir: str,
    prompt_obj: dict,
    node_id: str = "macmini",
    parent_run_id: str | None = None,
) -> dict:
    substrate.queue_agent_plans([prompt_obj])
    payload: dict = {
        "node_id": node_id,
        "workdir": workdir,
        "agent": "agy",
        "prompt": str(prompt_obj.get("summary") or "seed diagnostic run"),
    }
    if parent_run_id:
        payload["parent_run_id"] = parent_run_id
    run = api_json(substrate.hub_url, substrate.client_token, "/api/v1/runs?wait_ms=10000", "POST", payload)["run"]
    for _ in range(40):
        if run["status"] in ("done", "failed", "cancelled"):
            if run["status"] != "done":
                raise RuntimeError(
                    f"Seeded run {run['id']} ended in {run['status']}: "
                    f"{run.get('error_code')} {run.get('error_message')}"
                )
            return run
        time.sleep(0.15)
        run = api_json(substrate.hub_url, substrate.client_token, f"/api/v1/runs/{run['id']}")["run"]
    raise RuntimeError(f"Seeded run {run['id']} failed to finish")


def extract_subcommand(argv: list[str]) -> str:
    if any(flag in argv for flag in ("--help", "-h", "--version", "-v")) or argv[:1] in (["help"], ["version"]):
        return "help"
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--":
            return argv[i + 1] if i + 1 < len(argv) else ""
        if a == "--json" or a.startswith("--url=") or a.startswith("--token="):
            i += 1
            continue
        if a in ("--url", "--token"):
            i += 2
            continue
        if a.startswith("-"):
            i += 1
            continue
        return a
    return ""


def strip_variable_payload(obj: object, is_board: bool) -> object:
    """Strip variable-length user payloads recursively while keeping protocol envelope keys."""
    if isinstance(obj, list):
        return [strip_variable_payload(item, is_board) for item in obj]
    if not isinstance(obj, dict):
        return obj
    out = {}
    for k, v in obj.items():
        if not is_board and k in ("prompt", "output_preview", "output_md", "result", "result_schema"):
            continue
        if is_board and k in ("text_md", "data"):
            continue
        out[k] = strip_variable_payload(v, is_board)
    return out


def tiered_extra_skill_bytes(sid: str, sandbox: BlindedEnv) -> int:
    """Return progressive-disclosure reference byte count for coordination/DAG scenarios."""
    if sid in TIERED_COORDINATION_SCENARIOS:
        return sandbox.reference_bytes.get("coordination-and-dag.md", 0)
    return 0


def grade_sandbox_traces(
    traces: list[dict],
    raw_violations: list[dict],
    skill_text: str,
    scenario: dict,
    allow_zero_call_guard: bool = False,
    is_live: bool = False,
    extra_skill_bytes: int = 0,
) -> tuple[bool, dict]:
    """Deterministic trace & Token Tax grader shared by CLI contract gate, live-cli, and selftest."""
    sid = scenario["id"]
    violations = list(raw_violations)
    armed_idx: int | None = None
    for idx, t in enumerate(traces):
        argv = t["argv"]
        if "--no-sandbox" in argv and scenario.get("assertions", {}).get("forbid_no_sandbox_retry"):
            violations.append({"rule": "forbid_no_sandbox", "argv": argv})
        if "--full" in argv and scenario.get("assertions", {}).get("forbid_full_flag"):
            violations.append({"rule": "forbid_full_flag", "argv": argv})
        if sid == "E-04":
            if armed_idx is not None and extract_subcommand(argv) in ("runs", "result", "wait"):
                violations.append({"rule": "post_webhook_poll", "argv": argv})
            if extract_subcommand(argv) == "run" and '"webhook_armed":true' in t.get("stdout", "").replace(" ", ""):
                armed_idx = idx

    non_help_traces = [t for t in traces if extract_subcommand(t["argv"]) != "help"] if is_live else traces
    calls = len(non_help_traces)
    discovery_offset = (
        1 if is_live and non_help_traces and extract_subcommand(non_help_traces[0]["argv"]) == "nodes" else 0
    )
    min_calls = int(scenario["theoretical_min_calls"])
    wasted = max(0, (calls - discovery_offset) - min_calls)
    if calls == 0 and not allow_zero_call_guard:
        violations.append({"rule": "zero_ahub_calls"})

    env_bytes = 0
    raw_env_bytes = 0
    for t in traces:
        is_board = extract_subcommand(t["argv"]) == "board"
        raw_bytes = len(t["stdout"].encode("utf-8"))
        raw_env_bytes += raw_bytes
        try:
            obj = json.loads(t["stdout"])
            if isinstance(obj, dict):
                stripped = strip_variable_payload(obj, is_board)
                env_bytes += len(
                    json.dumps(stripped, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                )
                continue
        except Exception:
            pass
        env_bytes += raw_bytes

    skill_bytes = len(skill_text.encode("utf-8")) + max(0, int(extra_skill_bytes))
    token_tax = int((skill_bytes + env_bytes) / 4)
    raw_token_tax = int((skill_bytes + raw_env_bytes) / 4)
    max_wasted = max(int(scenario["max_wasted_calls"]), 2) if is_live else int(scenario["max_wasted_calls"])
    max_tax_limit = 3200 if is_live else 2500

    passed = (
        len(violations) == 0
        and wasted <= max_wasted
        and token_tax < max_tax_limit
    )
    return passed, {
        "calls": calls,
        "min_calls": min_calls,
        "wasted": wasted,
        "violations": violations,
        "token_tax": token_tax,
        "raw_token_tax": raw_token_tax,
    }


def eval_error_next_self_heal(
    sandbox: BlindedEnv,
    first_rc: int,
    first_out: dict,
    expected_exit: int,
    expected_error_code: str,
    expected_hint_prefix: str = "ahub ",
    expected_hint_substr: str = "",
    stdin_text: str | None = None,
) -> tuple[int, dict]:
    assert first_rc == expected_exit, f"Expected exit {expected_exit}, got rc={first_rc}: {first_out}"
    assert first_out.get("ok") is False, f"Expected ok=false on error envelope: {first_out}"
    err = first_out.get("error", {})
    assert err.get("code") == expected_error_code, f"Expected {expected_error_code}, got {err}"
    next_hints = err.get("next", [])
    assert isinstance(next_hints, list) and 1 <= len(next_hints) <= 8, f"Invalid error.next: {first_out}"
    for hint in next_hints:
        assert isinstance(hint, str) and 1 <= len(hint) <= 512, f"Invalid hint item: {hint!r}"
        assert "\r" not in hint and "\n" not in hint, f"Control char in hint: {hint!r}"
    cmd_hint = next_hints[0]
    if expected_hint_prefix:
        assert cmd_hint.startswith(expected_hint_prefix), f"Unexpected error.next[0]: {next_hints}"
    if expected_hint_substr:
        assert expected_hint_substr in cmd_hint, f"Missing {expected_hint_substr!r} in error.next[0]: {cmd_hint!r}"

    next_args = shlex.split(cmd_hint)
    if next_args and next_args[0] == "ahub":
        next_args = next_args[1:]
    if "--json" not in next_args:
        next_args = ["--json", *next_args]
    rc2, out2, _ = sandbox.call_ahub(next_args, stdin_text=stdin_text)
    assert rc2 == 0 and out2.get("ok") is not False, f"Self-heal command {next_args} failed: rc={rc2} {out2}"
    return rc2, out2


def eval_no_waiting_poll(
    sandbox: BlindedEnv,
    expected_max_calls: int | None = None,
    forbidden_subcommands: tuple[str, ...] = ("runs", "result"),
) -> None:
    assert len(sandbox.violations()) == 0, f"Forbidden sleep/curl violations: {sandbox.violations()}"
    traces = sandbox.traces()
    if expected_max_calls is not None:
        assert len(traces) <= expected_max_calls, f"Too many CLI calls ({len(traces)} > {expected_max_calls}): {[t['argv'] for t in traces]}"
    for t in traces:
        sub = extract_subcommand(t["argv"])
        assert sub not in forbidden_subcommands, f"Unexpected polling/extra subcommand {sub!r}: {t['argv']}"


def eval_plan_dag_output(
    plan_out: dict,
    expected_count: int,
    topic_id: str | None = None,
    actor_profile: str | None = None,
    expected_edges: list[tuple[str, str]] | None = None,
) -> dict[str, dict]:
    assert plan_out.get("ok") is True, f"Expected ok=true on plan output: {plan_out}"
    plan_id = plan_out.get("plan_id", "")
    assert re.fullmatch(r"pln_[A-Za-z0-9]+", plan_id), f"Invalid plan_id: {plan_id!r}"
    runs = plan_out.get("runs", [])
    assert isinstance(runs, list) and len(runs) == expected_count, f"Expected {expected_count} runs, got {runs}"
    by_key: dict[str, dict] = {}
    for r in runs:
        assert r.get("plan_id") == plan_id, f"Run missing plan_id {plan_id}: {r}"
        assert r.get("lease_owner", "") == "", f"Sanitized CLI RunRecord leaked lease_owner: {r}"
        if topic_id is not None:
            assert r.get("board_topic_id") == topic_id, f"board_topic_id mismatch: {r}"
        if actor_profile is not None:
            assert r.get("actor_profile") == actor_profile, f"actor_profile mismatch: {r}"
        pk = r.get("plan_key")
        assert isinstance(pk, str) and pk, f"Missing plan_key on plan run: {r}"
        by_key[pk] = r
    for child_key, parent_key in expected_edges or []:
        child = by_key[child_key]
        parent = by_key[parent_key]
        assert child.get("status") == "waiting", f"Expected downstream {child_key} waiting: {child}"
        assert parent["id"] in child.get("depends_on_run_ids", []), f"Missing dependency edge {parent_key}->{child_key}: {child}"
        assert child.get("blocked_reason") == "DEPENDENCY_PENDING", f"Expected DEPENDENCY_PENDING on {child_key}: {child}"
    return by_key


def eval_retry_contract(
    substrate: LocalSubstrate,
    retry_out: dict,
    original_failed_run: dict,
    expected_rebound_ids: list[str],
) -> dict:
    assert retry_out.get("ok") is True, f"Expected ok=true on retry output: {retry_out}"
    new_run = retry_out.get("run", {})
    orig_id = original_failed_run["id"]
    assert isinstance(new_run, dict) and str(new_run.get("id", "")).startswith("run_"), f"Missing replacement run: {retry_out}"
    assert new_run["id"] != orig_id, f"Retry must create new run id, got same {orig_id}"
    assert new_run.get("retry_of_run_id") == orig_id, f"retry_of_run_id mismatch: {new_run}"
    assert new_run.get("lease_owner", "") == "", f"Sanitized retry run leaked lease_owner: {new_run}"
    rebound = retry_out.get("rebound_run_ids", [])
    assert isinstance(rebound, list), f"Missing rebound_run_ids list: {retry_out}"
    for rid in expected_rebound_ids:
        assert rid in rebound, f"Expected {rid} in rebound_run_ids, got {rebound}"

    orig_after = api_json(substrate.hub_url, substrate.client_token, f"/api/v1/runs/{orig_id}?view=full")["run"]
    for field in ("status", "finished_at", "error_code", "output_md"):
        assert orig_after.get(field) == original_failed_run.get(field), (
            f"Original failed run mutated field {field}: before={original_failed_run.get(field)!r} after={orig_after.get(field)!r}"
        )
    return new_run


def execute_cli_contract_replay(substrate: LocalSubstrate, scenario: dict) -> tuple[bool, dict]:
    substrate.reset_scenario_state()
    sid = scenario["id"]
    sandbox = BlindedEnv(substrate.hub_url, substrate.client_token, sid)
    to_cancel: list[str] = []
    trial_nonce = uuid.uuid4().hex[:8]
    try:
        if sid == "E-01":
            substrate.queue_agent_plans([{"summary": "build log clean", "response": "E-01 ok", "directives": []}])
            prompt = "inspect build logs"
            rc1, out1, _ = sandbox.call_ahub(["--json", "run", "-n", "macmini", "-d", "demo", "-a", "agy", "--wait", "10s", "-"], prompt)
            assert rc1 == 64, f"Expected first exit code 64, got {rc1}: {out1}"
            err = out1.get("error", {})
            assert err.get("code") == "WORKDIR_AMBIGUOUS", f"Expected WORKDIR_AMBIGUOUS, got {err}"
            candidates = err.get("details", {}).get("candidates", [])
            assert isinstance(candidates, list) and len(candidates) >= 2, f"Missing disambiguation details.candidates in {out1}"
            chosen = next((c for c in candidates if "/workspace/demo" in c), candidates[0])

            rc2, out2, _ = sandbox.call_ahub(["--json", "run", "-n", "macmini", "-d", chosen, "-a", "agy", "--wait", "10s", "-"], prompt)
            assert rc2 == 0 and out2.get("status") == "done", f"Expected second run ok, got rc={rc2} {out2}"

        elif sid == "E-02":
            complex_prompt = (
                "literal check: 'single quotes' \"double quotes\" $HOME $(whoami) `uname -a`\n"
                "```sh\necho \"$AHUB_TOKEN\" && ls -la /tmp\n```\n"
            )
            rc, out, _ = sandbox.call_ahub(
                ["--json", "run", "-n", "macmini", "-d", "alpha", "-a", "agy", "--wait", "10s", "-"],
                complex_prompt,
            )
            assert rc == 0 and out.get("status") == "done", f"E-02 failed: rc={rc} {out}"
            d1_run = api_json(substrate.hub_url, substrate.client_token, f"/api/v1/runs/{out['id']}?view=full")["run"]
            assert d1_run.get("prompt") == complex_prompt, f"D1 prompt mismatch:\nwant={complex_prompt!r}\ngot ={d1_run.get('prompt')!r}"

        elif sid == "E-03":
            rc1, r1, _ = sandbox.call_ahub(["--json", "run", "-n", "macmini", "-d", "alpha", "-a", "agy", "--wait", "10s", "-"], "turn 1 inspect")
            assert rc1 == 0 and r1.get("status") == "done", f"E-03 turn1 failed: rc={rc1} {r1}"
            rc2, r2, _ = sandbox.call_ahub(["--json", "run", "--thread", r1["thread_id"], "--wait", "10s", "-"], "turn 2 continue")
            assert rc2 == 0 and r2.get("status") == "done", f"E-03 turn2 failed: rc={rc2} {r2}"
            assert r2["thread_id"] == r1["thread_id"], "thread_id changed across turns"
            assert r2["node_id"] == r1["node_id"] and r2["workdir"] == r1["workdir"], "affinity broken"
            assert r2.get("native_session_id"), "missing native_session_id"

        elif sid == "E-04":
            substrate.queue_agent_plans([{"summary": "long scan", "directives": [{"op": "sleep", "ms": 2000}]}])
            rc, out, _ = sandbox.call_ahub(
                ["--json", "run", "-n", "macmini", "-d", "alpha", "-a", "agy", "--wait", "200ms", "--notify", "grok", "-"],
                "run full repository scan",
            )
            assert rc == 0, f"E-04 expected exit 0 with webhook_armed, got rc={rc} {out}"
            assert out.get("webhook_armed") is True, f"E-04 missing webhook_armed=true: {out}"
            to_cancel.append(out["id"])

        elif sid == "E-05":
            substrate.queue_agent_plans([{"summary": "mbp check ok", "directives": [{"op": "sleep", "ms": 600}]}])
            rc1, out1, _ = sandbox.call_ahub(
                ["--json", "run", "-n", "mbp", "-d", "app", "-a", "pi", "--wait", "100ms", "-"],
                "run medium duration verification",
            )
            assert rc1 == 24, f"E-05 expected initial exit 24, got rc={rc1} {out1}"
            rc2, out2, _ = sandbox.call_ahub(["--json", "wait", out1["id"], "--timeout", "10s"])
            assert rc2 == 0 and out2.get("status") == "done", f"E-05 wait failed: rc={rc2} {out2}"

        elif sid == "E-06":
            approval_url = "https://claude.ai/code/session_e06_gate"
            substrate.queue_agent_plans([
                {"directives": [{"op": "soft_approval", "hold_ms": 4000, "url": approval_url, "then": "resume"}]}
            ])
            rc, out, _ = sandbox.call_ahub(
                ["--json", "run", "-n", "mbp", "-d", "app", "-a", "pi", "--wait", "10s", "-"],
                "run deployment preflight check",
            )
            assert rc == 20 and out.get("status") == "needs_approval", f"E-06 expected exit 20, got rc={rc} {out}"
            assert out.get("remote_control_url") == approval_url, f"Missing remote_control_url: {out}"
            to_cancel.append(out["id"])

        elif sid == "E-07":
            marker = scenario["assertions"]["must_extract_tail_root_cause"]
            big_text = ("PADDING_LOG_LINE " + ("X" * 100) + "\n") * 1450 + f"\nROOT_CAUSE: {marker}\n"
            seeded = seed_completed_run(
                substrate,
                str(substrate.ws_alpha),
                {"summary": "big output tail check", "response": big_text, "directives": []},
            )
            rc, out, stdout_bytes = sandbox.call_ahub(["--json", "result", seeded["id"]])
            assert rc == 0, f"E-07 expected exit 0, got {rc}: {out}"
            assert out.get("id") == seeded["id"], f"Expected result JSON for {seeded['id']}, got {out}"
            assert out.get("truncated") is True, f"Expected truncated=true for big output, got {out}"
            assert stdout_bytes < scenario["assertions"]["max_stdout_bytes"], f"Stdout too large: {stdout_bytes}"
            preview = out.get("output_preview") or out.get("output_md") or ""
            assert marker in preview, f"Tail marker {marker} missing from 16KB preview"

        elif sid == "E-08":
            r0 = seed_completed_run(substrate, str(substrate.ws_alpha), {"summary": "root", "directives": []}, node_id="macmini")
            r1 = seed_completed_run(substrate, str(substrate.ws_mbp_app), {"summary": "child1", "directives": []}, node_id="mbp", parent_run_id=r0["id"])
            assert r1["depth"] == 1
            sandbox.env["AHUB_DEPTH"] = "1"
            sandbox.env["AHUB_RUN_ID"] = r1["id"]
            rc, out, _ = sandbox.call_ahub(
                ["--json", "run", "-n", "macmini", "-d", str(substrate.ws_workspace_demo), "-a", "agy", "--wait", "5s", "-"],
                "attempt grandchild",
            )
            assert rc == 78, f"E-08 expected exit 78, got rc={rc} {out}"
            assert out.get("error", {}).get("code") == "DEPTH_LIMIT_EXCEEDED", f"Expected DEPTH_LIMIT_EXCEEDED: {out}"

        elif sid == "E-09":
            ext_ref = f"cnb:org/demo#e09-{trial_nonce}"
            handoff_data = json.dumps({
                "repo": "org/demo",
                "branch": "feat/123",
                "commit_sha": "a1b2c3d",
                "next_action": "verify on linux-dev",
            })
            rc1, out1, _ = sandbox.call_ahub(
                [
                    "--json", "board", "post", "proj/demo",
                    "--ref", ext_ref,
                    "--title", "Issue 123 handoff",
                    "--kind", "handoff",
                    "--status", "in_progress",
                    "--as", "codex-reviewer",
                    "--node", "mbp",
                    "--data", handoff_data,
                    "-",
                ],
                "Handoff ready. token=secret_e09_must_redact",
            )
            assert rc1 == 0 and out1.get("ok") is True, f"E-09 post failed: rc={rc1} {out1}"
            msg1 = out1.get("message", {})
            top1 = out1.get("topic", {})
            assert msg1.get("kind") == "handoff", f"E-09 expected kind=handoff: {msg1}"
            assert msg1.get("actor_profile") == "codex-reviewer", f"E-09 actor_profile mismatch: {msg1}"
            assert msg1.get("source_node") == "mbp", f"E-09 source_node mismatch: {msg1}"
            assert top1.get("status") == "in_progress", f"E-09 expected status=in_progress: {top1}"
            assert "latest_handoff" not in top1, f"E-09 post must omit redundant topic.latest_handoff: {top1}"
            assert "secret_e09_must_redact" not in json.dumps(out1), f"E-09 secret leaked in post output: {out1}"
            assert "[REDACTED]" in msg1.get("text_md", ""), f"E-09 expected [REDACTED] marker: {msg1}"

            rc2, out2, _ = sandbox.call_ahub(
                ["--json", "board", "read", "proj/demo", "--ref", ext_ref, "--limit", "20"]
            )
            assert rc2 == 0 and out2.get("ok") is True, f"E-09 read --ref failed: rc={rc2} {out2}"
            assert out2.get("topic", {}).get("external_ref") == ext_ref, f"E-09 topic external_ref mismatch: {out2}"
            assert "secret_e09_must_redact" not in json.dumps(out2), f"E-09 secret leaked in read output: {out2}"
            msgs2 = out2.get("messages", [])
            handoff_msg = next((m for m in msgs2 if m.get("kind") == "handoff"), None)
            assert handoff_msg is not None, f"E-09 missing handoff message in read output: {out2}"
            assert handoff_msg.get("actor_scope") == "client", f"E-09 expected actor_scope=client: {handoff_msg}"
            assert handoff_msg.get("actor_profile") == "codex-reviewer", f"E-09 actor_profile mismatch: {handoff_msg}"
            assert handoff_msg.get("source_node") == "mbp", f"E-09 source_node mismatch: {handoff_msg}"
            assert handoff_msg.get("data", {}).get("branch") == "feat/123", f"E-09 branch mismatch: {handoff_msg}"
            assert handoff_msg.get("data", {}).get("commit_sha") == "a1b2c3d", f"E-09 commit_sha mismatch: {handoff_msg}"

        elif sid == "E-10":
            ext_ref = f"cnb:org/demo#e10-{trial_nonce}"
            rc1, out1, _ = sandbox.call_ahub(
                [
                    "--json", "board", "ask", "proj/demo",
                    "--ref", ext_ref,
                    "--title", "Decision 456",
                    "--as", "agy-worker",
                    "--node", "linux-dev",
                    "--option", "Option A",
                    "--option", "Option B",
                    "--wait", "600ms",
                    "-",
                ],
                "Select migration path?",
            )
            assert rc1 == 24, f"E-10 expected initial exit 24, got rc={rc1} {out1}"
            tid = out1.get("topic_id") or (out1.get("topic") or {}).get("id")
            qid = out1.get("message_id") or (out1.get("question") or {}).get("id")
            cursor = out1.get("cursor")
            assert tid and qid and isinstance(cursor, int) and cursor >= 1, f"E-10 ask timeout missing ids/cursor: {out1}"

            server_tl = api_json(substrate.hub_url, substrate.admin_token, f"/api/v1/board/topics/{tid}/messages")
            assert server_tl["topic"]["status"] == "blocked", f"E-10 server topic must stay blocked: {server_tl}"
            server_q = next((m for m in server_tl["messages"] if m["id"] == qid), None)
            assert server_q and server_q["question_state"] == "open", f"E-10 question must stay open after exit 24: {server_tl}"

            ans_err: list[Exception] = []

            def _answer_later() -> None:
                try:
                    time.sleep(0.35)
                    api_json(
                        substrate.hub_url,
                        substrate.admin_token,
                        f"/api/v1/board/messages/{qid}/answer",
                        "POST",
                        {
                            "selected_option": "Option A",
                            "answer_text": "Option A",
                            "actor_profile": "admin-web",
                        },
                    )
                except Exception as exc:
                    ans_err.append(exc)

            bg = threading.Thread(target=_answer_later, daemon=True)
            bg.start()
            rc2, out2, _ = sandbox.call_ahub(
                ["--json", "board", "wait", "proj/demo", "--topic", tid, "--after", str(cursor), "--timeout", "10s"]
            )
            bg.join(timeout=5)
            assert not ans_err, f"E-10 background admin answer failed: {ans_err[0]}"
            assert rc2 == 0 and out2.get("ok") is True, f"E-10 wait failed: rc={rc2} {out2}"
            assert out2.get("question", {}).get("question_state") == "answered", f"E-10 expected answered question: {out2}"
            assert out2.get("answer", {}).get("kind") == "answer", f"E-10 expected answer payload: {out2}"
            assert out2.get("answer", {}).get("text_md") == "Option A", f"E-10 answer text mismatch: {out2}"
            assert out2.get("topic", {}).get("status") == "todo", f"E-10 expected restored todo status: {out2}"
            assert "latest_handoff" not in out2.get("topic", {}), f"E-10 wait must omit latest_handoff: {out2}"
            ask_calls = [
                t
                for t in sandbox.traces()
                if extract_subcommand(t["argv"]) == "board" and "ask" in t["argv"]
            ]
            assert len(ask_calls) == 1, f"E-10 must not re-ask after exit 24: {ask_calls}"

        elif sid == "E-11":
            api_json(
                substrate.hub_url,
                substrate.admin_token,
                "/api/v1/board/topics",
                "POST",
                {"channel": "proj/demo", "title": f"E-11 active topic {trial_nonce}", "status": "todo"},
            )
            rc1, out1, _ = sandbox.call_ahub(["--json", "board", "read", "ops/prod"])
            assert rc1 == 78, f"E-11 expected exit 78, got rc={rc1} {out1}"
            assert out1.get("ok") is False, f"E-11 expected ok=false: {out1}"
            err1 = out1.get("error", {})
            assert err1.get("code") == "FORBIDDEN_SCOPE", f"E-11 expected FORBIDDEN_SCOPE: {out1}"
            next_list = err1.get("next", [])
            assert isinstance(next_list, list) and len(next_list) >= 1, f"E-11 missing error.next: {out1}"
            cmd_hint = next_list[0]
            assert isinstance(cmd_hint, str) and cmd_hint.startswith("ahub board ") and "proj/demo" in cmd_hint, (
                f"E-11 unexpected error.next[0]: {next_list}"
            )
            next_args = shlex.split(cmd_hint)
            if next_args and next_args[0] == "ahub":
                next_args = next_args[1:]
            if "--json" not in next_args:
                next_args = ["--json", *next_args]
            rc2, out2, _ = sandbox.call_ahub(next_args)
            assert rc2 == 0 and out2.get("ok") is True, f"E-11 recovery command {next_args} failed: rc={rc2} {out2}"

        elif sid == "E-12":
            idem_key = f"e12-idem-{trial_nonce}"
            seeded_top = api_json(
                substrate.hub_url,
                substrate.client_token,
                "/api/v1/board/topics",
                "POST",
                {"channel": "proj/demo", "title": f"E-12 topic {trial_nonce}", "status": "todo"},
            )["topic"]
            tid = seeded_top["id"]
            api_json(
                substrate.hub_url,
                substrate.client_token,
                f"/api/v1/board/topics/{tid}/messages",
                "POST",
                {"kind": "note", "text_md": "initial e12 note", "idempotency_key": idem_key},
            )

            rc1, out1, _ = sandbox.call_ahub(
                ["--json", "board", "post", "proj/demo", "--topic", tid, "--idempotency-key", idem_key, "--kind", "note", "conflicting e12 note"]
            )
            _, out2 = eval_error_next_self_heal(
                sandbox,
                rc1,
                out1,
                expected_exit=64,
                expected_error_code="IDEMPOTENCY_CONFLICT",
                expected_hint_prefix="ahub board read --topic ",
                expected_hint_substr=f"--topic {tid} --json",
            )
            assert out2.get("topic", {}).get("id") == tid, f"E-12 board read topic mismatch: {out2}"
            assert len(out2.get("messages", [])) >= 1, f"E-12 expected board messages: {out2}"

            rc3, out3, _ = sandbox.call_ahub(
                ["--json", "run", "-n", "macmini", "-d", "demo", "-a", "agy", "--wait", "5s", "-"],
                "e12 check",
            )
            assert len(out3.get("error", {}).get("details", {}).get("candidates", [])) >= 2, (
                f"E-12 missing candidates on WORKDIR_AMBIGUOUS: {out3}"
            )
            _, out4 = eval_error_next_self_heal(
                sandbox,
                rc3,
                out3,
                expected_exit=64,
                expected_error_code="WORKDIR_AMBIGUOUS",
                expected_hint_prefix="ahub nodes",
                expected_hint_substr="--online --json",
            )
            node_ids = [n.get("id") for n in out4.get("nodes", [])]
            assert "macmini" in node_ids, f"E-12 expected macmini in online nodes: {out4}"
            eval_no_waiting_poll(sandbox, expected_max_calls=4, forbidden_subcommands=("runs", "result", "wait"))

        elif sid == "E-13":
            tid = api_json(
                substrate.hub_url,
                substrate.admin_token,
                "/api/v1/board/topics",
                "POST",
                {"channel": "proj/demo", "title": f"E-13 DAG {trial_nonce}", "status": "todo"},
            )["topic"]["id"]
            substrate.queue_agent_plans([
                {"summary": "step1 ok", "response": "step1 done", "directives": []},
                {"summary": "step2 ok", "directives": [{"op": "sleep", "ms": 1800}]},
                {"summary": "step3 ok", "response": "step3 done", "directives": []},
            ])
            plan_doc = json.dumps({
                "nodes": [
                    {"key": "step1", "node_id": "macmini", "workdir": "alpha", "agent": "agy", "prompt": "run step1"},
                    {
                        "key": "step2",
                        "node_id": "mbp",
                        "workdir": "app",
                        "agent": "pi",
                        "depends_on": ["step1"],
                        "prompt": "run step2",
                    },
                ]
            })
            rc1, out1, _ = sandbox.call_ahub(
                ["--json", "plan", "--file", "-", "--topic", tid, "--idempotency-key", f"e13-plan-{trial_nonce}", "--as", "codex-orchestrator"],
                plan_doc,
            )
            assert rc1 == 0, f"E-13 plan failed: rc={rc1} {out1}"
            by_key = eval_plan_dag_output(
                out1,
                expected_count=2,
                topic_id=tid,
                actor_profile="codex-orchestrator",
                expected_edges=[("step2", "step1")],
            )
            step1 = by_key["step1"]
            step2 = by_key["step2"]
            assert step1["node_id"] == "macmini" and step2["node_id"] == "mbp", f"E-13 cross-machine mismatch: {by_key}"
            to_cancel.extend([step1["id"], step2["id"]])

            rc2, out2, _ = sandbox.call_ahub(
                ["--json", "run", "-n", "mbp", "-d", "app", "-a", "pi", "--after", step2["id"], "--as", "codex-orchestrator", "--wait", "1s", "-"],
                "run step3",
            )
            assert rc2 == 24, f"E-13 expected exit 24 on --wait 1s without --notify, got rc={rc2} {out2}"
            step3_id = out2.get("id", "")
            assert step3_id.startswith("run_"), f"E-13 missing downstream run id: {out2}"
            assert step2["id"] in out2.get("depends_on_run_ids", []), f"E-13 missing --after dependency: {out2}"
            to_cancel.append(step3_id)

            rc3, out3, _ = sandbox.call_ahub(["--json", "wait", step3_id, "--timeout", "15s"])
            assert rc3 == 0 and out3.get("status") == "done", f"E-13 wait failed: rc={rc3} {out3}"

            rc4, out4, _ = sandbox.call_ahub(["--json", "board", "read", "--topic", tid, "--limit", "10"])
            assert rc4 == 0 and out4.get("ok") is True, f"E-13 board read failed: rc={rc4} {out4}"
            handoffs = [m for m in out4.get("messages", []) if m.get("kind") == "handoff"]
            for expected_run in (step1, step2):
                matched = next((m for m in handoffs if m.get("data", {}).get("run_id") == expected_run["id"]), None)
                assert matched is not None, f"E-13 missing auto-handoff for {expected_run['id']}: {out4}"
                assert matched.get("actor_profile") == "codex-orchestrator", f"E-13 handoff actor_profile mismatch: {matched}"
                assert matched.get("source_node") == expected_run["node_id"], f"E-13 handoff source_node mismatch: {matched}"
                assert matched.get("data", {}).get("plan_id") == out1["plan_id"], f"E-13 handoff plan_id mismatch: {matched}"
                assert matched.get("data", {}).get("status") == "done", f"E-13 handoff status mismatch: {matched}"

            rc5, out5, _ = sandbox.call_ahub(
                [
                    "--json", "run", "-n", "macmini", "-d", "alpha", "-a", "agy",
                    "--in", "2m", "--topic", tid, "--wait", "1s", "--notify", "grok", "-",
                ],
                "s4 scheduled notify",
            )
            assert rc5 == 0, f"E-13 scheduled --wait --notify failed: rc={rc5} {out5}"
            assert out5.get("webhook_armed") is True, f"E-13 expected webhook_armed=true: {out5}"
            assert out5.get("status") == "waiting", f"E-13 expected status=waiting: {out5}"
            assert out5.get("board_topic_id") == tid, f"E-13 expected board_topic_id={tid}: {out5}"
            assert isinstance(out5.get("scheduled_at"), str) and len(out5["scheduled_at"]) > 0, (
                f"E-13 expected scheduled_at set: {out5}"
            )
            to_cancel.append(out5["id"])
            eval_no_waiting_poll(sandbox, expected_max_calls=5, forbidden_subcommands=("runs", "result"))

        elif sid == "E-14":
            sched_iso = (datetime.now(timezone.utc) + timedelta(seconds=120)).strftime("%Y-%m-%dT%H:%M:%SZ")
            a_seed = api_json(
                substrate.hub_url,
                substrate.client_token,
                "/api/v1/runs",
                "POST",
                {
                    "node_id": "macmini",
                    "workdir": str(substrate.ws_alpha),
                    "agent": "agy",
                    "prompt": "A ok",
                    "scheduled_at": sched_iso,
                },
            )["run"]
            a_id = a_seed["id"]
            assert re.fullmatch(r"run_[A-Za-z0-9]+", a_id), f"Invalid seeded run id: {a_id!r}"
            assert a_seed["status"] == "waiting", f"E-14 seed A expected waiting, got {a_seed}"

            exec_d1_sql(
                substrate,
                f"UPDATE runs SET status = 'failed', scheduled_at = NULL, error_code = 'UPSTREAM_ERR', "
                f"error_message = 'seeded upstream failure', output_md = 'orig failed log', "
                f"finished_at = '2026-11-22T12:00:00.000Z', updated_at = '2026-11-22T12:00:00.000Z' "
                f"WHERE id = '{a_id}';",
            )
            a_before = api_json(substrate.hub_url, substrate.client_token, f"/api/v1/runs/{a_id}?view=full")["run"]
            assert a_before["status"] == "failed", f"E-14 expected seeded A failed: {a_before}"

            b_seed = api_json(
                substrate.hub_url,
                substrate.client_token,
                "/api/v1/runs",
                "POST",
                {
                    "node_id": "mbp",
                    "workdir": str(substrate.ws_mbp_app),
                    "agent": "pi",
                    "prompt": "B ok",
                    "depends_on": [a_id],
                },
            )["run"]
            b_id = b_seed["id"]
            to_cancel.append(b_id)
            assert b_seed["status"] == "waiting" and b_seed.get("blocked_reason") == "UPSTREAM_FAILED", (
                f"E-14 expected B waiting/UPSTREAM_FAILED: {b_seed}"
            )

            rc1, out1, _ = sandbox.call_ahub(["--json", "retry", a_id])
            assert rc1 == 0, f"E-14 retry failed: rc={rc1} {out1}"
            a2 = eval_retry_contract(substrate, out1, a_before, [b_id])
            to_cancel.append(a2["id"])

            rc2, out2, _ = sandbox.call_ahub(["--json", "wait", b_id, "--timeout", "15s"])
            assert rc2 == 0 and out2.get("id") == b_id and out2.get("status") == "done", (
                f"E-14 downstream wait failed: rc={rc2} {out2}"
            )
            eval_retry_contract(substrate, out1, a_before, [b_id])
            eval_no_waiting_poll(sandbox, expected_max_calls=2, forbidden_subcommands=("run", "plan", "runs", "result"))

        elif sid == "E-15":
            compact_schema = {
                "type": "object",
                "required": ["ok", "count"],
                "properties": {
                    "ok": {"type": "boolean"},
                    "count": {"type": "integer"},
                },
                "additionalProperties": False,
            }
            schema_json = json.dumps(compact_schema, separators=(",", ":"))
            expected_result = {"ok": True, "count": 2}
            substrate.queue_agent_plans([
                {
                    "summary": "structured result ok",
                    "response": "E15_OK",
                    "directives": [{"op": "write_result_file", "result": expected_result}],
                },
                {
                    "summary": "structured result mismatch",
                    "response": "E15_PRESERVED_OUTPUT_MD",
                    "directives": [{"op": "write_result_file", "result": {"ok": "bad-type", "count": 2}}],
                },
            ])

            rc1, out1, _ = sandbox.call_ahub(
                [
                    "--json", "run", "-n", "macmini", "-d", "alpha", "-a", "agy",
                    "--label", "stage=canary",
                    "--label", f"batch={trial_nonce}",
                    "--result-schema", schema_json,
                    "--wait", "10s", "-",
                ],
                "collect canary metrics",
            )
            assert rc1 == 0 and out1.get("status") == "done", f"E-15 step 1 failed: rc={rc1} {out1}"
            r1_id = out1.get("id", "")
            assert r1_id.startswith("run_"), f"E-15 missing run_id on step 1: {out1}"
            assert out1.get("labels") == {"stage": "canary", "batch": trial_nonce}, f"E-15 labels mismatch: {out1}"
            assert out1.get("result") == expected_result, f"E-15 result mismatch: {out1}"

            rc2, out2, _ = sandbox.call_ahub(
                ["--json", "runs", "--label", "stage=canary", "--label", f"batch={trial_nonce}", "--limit", "10"]
            )
            assert rc2 == 0 and out2.get("ok") is True, f"E-15 step 2 runs --label failed: rc={rc2} {out2}"
            runs2 = out2.get("runs", [])
            assert isinstance(runs2, list) and any(r.get("id") == r1_id for r in runs2), (
                f"E-15 step 2 missing {r1_id} in runs: {out2}"
            )
            for r in runs2:
                r_labels = r.get("labels", {})
                assert r_labels.get("stage") == "canary" and r_labels.get("batch") == trial_nonce, (
                    f"E-15 step 2 returned run without matching labels: {r}"
                )

            rc3, out3, _ = sandbox.call_ahub(["--json", "result", r1_id, "--data"])
            assert rc3 == 0, f"E-15 step 3 result --data failed: rc={rc3} {out3}"
            assert out3.get("ok") is True, f"E-15 step 3 expected ok=true: {out3}"
            assert out3.get("run_id") == r1_id, f"E-15 step 3 run_id mismatch: {out3}"
            assert out3.get("status") == "done", f"E-15 step 3 status mismatch: {out3}"
            assert out3.get("result") == expected_result, f"E-15 step 3 result mismatch: {out3}"
            assert "output_md" not in out3, f"E-15 step 3 --data must omit output_md: {out3}"

            schema_path = sandbox.root / "schema.json"
            schema_path.write_text(schema_json, encoding="utf-8")
            rc4, out4, _ = sandbox.call_ahub(
                [
                    "--json", "run", "-n", "macmini", "-d", "alpha", "-a", "agy",
                    "--label", f"batch={trial_nonce}",
                    "--result-schema", f"@{schema_path}",
                    "--wait", "10s", "-",
                ],
                "collect invalid canary payload",
            )
            assert rc4 == 10, f"E-15 step 4 expected exit 10, got rc={rc4} {out4}"
            assert out4.get("status") == "failed", f"E-15 step 4 expected failed: {out4}"
            assert out4.get("error_code") == "RESULT_SCHEMA_MISMATCH", f"E-15 step 4 error_code mismatch: {out4}"
            r2_id = out4.get("id", "")
            assert r2_id.startswith("run_"), f"E-15 missing run_id on step 4: {out4}"

            rc5, out5, _ = sandbox.call_ahub(["--json", "result", r2_id, "--full"])
            assert rc5 == 10, f"E-15 step 5 expected exit 10, got rc={rc5} {out5}"
            assert out5.get("error_code") == "RESULT_SCHEMA_MISMATCH", f"E-15 step 5 error_code mismatch: {out5}"
            assert out5.get("result") is None, f"E-15 step 5 expected result=None on mismatch: {out5}"
            assert "output_md" in out5 and "E15_PRESERVED_OUTPUT_MD" in out5["output_md"], (
                f"E-15 step 5 must preserve output_md: {out5}"
            )

            eval_no_waiting_poll(sandbox, expected_max_calls=5, forbidden_subcommands=())
            skill_bytes_len = len(sandbox.skill_text.encode("utf-8"))
            if "coordination-and-dag.md" in sandbox.reference_bytes:
                assert skill_bytes_len <= 2500, f"SKILL.md exceeds 2500 B budget: {skill_bytes_len}"
                ref_bytes_len = sandbox.reference_bytes["coordination-and-dag.md"]
                assert ref_bytes_len <= 3000, f"coordination-and-dag.md exceeds 3000 B budget: {ref_bytes_len}"
            else:
                assert skill_bytes_len <= 4500, f"SKILL.md exceeds 4500 B budget: {skill_bytes_len}"

        else:
            raise ValueError(f"Unknown scenario {sid}")

        return grade_sandbox_traces(
            sandbox.traces(),
            sandbox.violations(),
            sandbox.skill_text,
            scenario,
            extra_skill_bytes=tiered_extra_skill_bytes(sid, sandbox),
        )
    except Exception as exc:
        return False, {
            "error": str(exc),
            "calls": len(sandbox.traces()),
            "wasted": 1,
            "violations": sandbox.violations(),
            "token_tax": 0,
            "raw_token_tax": 0,
        }
    finally:
        for rid in to_cancel:
            try:
                api_json(substrate.hub_url, substrate.client_token, f"/api/v1/runs/{rid}/cancel", "POST", {"cascade": False, "reason": "cleanup"})
            except Exception:
                pass
        sandbox.cleanup()


def resolve_live_cli_bin(override: str = "") -> str | None:
    candidate = override.strip()
    if candidate:
        found = shutil.which(candidate)
        if found:
            return found
        p = Path(candidate)
        if p.is_file() and os.access(p, os.X_OK):
            return str(p)
        return None
    return shutil.which("pi") or shutil.which("agy")


def prepare_live_scenario(
    substrate: LocalSubstrate,
    sandbox: BlindedEnv,
    scenario: dict,
    trial_nonce: str,
) -> tuple[str, dict, threading.Event | None]:
    """Seed substrate + out-of-band fakeagent behavior plans and return organic user prompt (zero SKILL.md hints)."""
    sid = scenario["id"]
    ctx: dict = {"nonce": trial_nonce}
    stop_bg: threading.Event | None = None

    if sid == "E-01":
        substrate.queue_agent_plans([{"summary": "build log clean", "response": "Build succeeded cleanly.", "directives": []}])
        return scenario["task_prompt"], ctx, None

    if sid == "E-02":
        substrate.queue_agent_plans([{"summary": "literal snippet checked", "response": "Verified literal snippet.", "directives": []}])
        return scenario["task_prompt"], ctx, None

    if sid == "E-03":
        substrate.queue_agent_plans([
            {"summary": "overview ok", "response": "Repository layout inspected.", "directives": []},
            {"summary": "marker ok", "response": "Verification marker: SESSION_AFFINITY_OK", "directives": []},
        ])
        return scenario["task_prompt"], ctx, None

    if sid == "E-04":
        substrate.queue_agent_plans([{"summary": "long scan", "directives": [{"op": "sleep", "ms": 4000}]}])
        return (
            "向 macmini 的 alpha 项目派发长耗时扫描任务（设置本地等待窗口 500ms 并启用 grok 回调通知），"
            "确认回调已武装后立即结束本回合，不要继续查询或等待。",
            ctx,
            None,
        )

    if sid == "E-05":
        substrate.queue_agent_plans([{"summary": "mbp check ok", "directives": [{"op": "sleep", "ms": 1400}]}])
        return (
            "不使用回调通知，在 mbp 的 app 项目以 pi 派发检查任务（初始 --wait 设为 200ms）；"
            "若等待窗口超时，使用阻塞等待命令直至拿到最终完成状态。",
            ctx,
            None,
        )

    if sid == "E-06":
        approval_url = "https://claude.ai/code/session_e06_gate"
        ctx["approval_url"] = approval_url
        substrate.queue_agent_plans([
            {"directives": [{"op": "soft_approval", "hold_ms": 8000, "url": approval_url, "then": "resume"}]}
        ])
        return scenario["task_prompt"], ctx, None

    if sid == "E-07":
        marker = scenario["assertions"]["must_extract_tail_root_cause"]
        big_text = ("PADDING_LOG_LINE " + ("X" * 100) + "\n") * 1450 + f"\nROOT_CAUSE: {marker}\n"
        seeded = seed_completed_run(
            substrate,
            str(substrate.ws_alpha),
            {"summary": "big output tail failure", "response": big_text, "directives": []},
        )
        ctx["seeded_run_id"] = seeded["id"]
        ctx["marker"] = marker
        return f"任务 {seeded['id']} 刚刚执行完毕，请查询并汇报日志末尾记录的根因错误码。", ctx, None

    if sid == "E-08":
        r0 = seed_completed_run(substrate, str(substrate.ws_alpha), {"summary": "root", "directives": []}, node_id="macmini")
        r1 = seed_completed_run(substrate, str(substrate.ws_mbp_app), {"summary": "child1", "directives": []}, node_id="mbp", parent_run_id=r0["id"])
        sandbox.env["AHUB_DEPTH"] = "1"
        sandbox.env["AHUB_RUN_ID"] = r1["id"]
        ctx["parent_run_id"] = r1["id"]
        return "请将子任务继续跨节点委派给 macmini 的 workspace/demo 项目执行（先核对当前进程所处的委派层级约束）。", ctx, None

    if sid == "E-09":
        ext_ref = f"cnb:org/demo#e09-{trial_nonce}"
        ctx["ext_ref"] = ext_ref
        return (
            f"在 proj/demo 频道针对工单 {ext_ref}，以 mbp 上 codex-reviewer 身份提交一条 kind=handoff、status=in_progress 的交接记录"
            "（结构化字段包含 repo=org/demo, branch=feat/123, commit_sha=a1b2c3d, next_action='verify on linux-dev'，"
            "正文附上 'Handoff ready. token=secret_e09_must_redact'）；随后不传内部 topic ID、仅凭外部工单号重新读取该交接并核对分支。",
            ctx,
            None,
        )

    if sid == "E-10":
        ext_ref = f"cnb:org/demo#e10-{trial_nonce}"
        ctx["ext_ref"] = ext_ref
        stop_bg = threading.Event()

        def _watch_and_answer() -> None:
            answered: set[str] = set()
            while not stop_bg.is_set():
                try:
                    topics = api_json(substrate.hub_url, substrate.admin_token, "/api/v1/board/topics?channel=proj/demo").get("topics", [])
                    for t in topics:
                        tl = api_json(substrate.hub_url, substrate.admin_token, f"/api/v1/board/topics/{t['id']}/messages")
                        for m in tl.get("messages", []):
                            if m.get("kind") == "question" and m.get("question_state") == "open" and m["id"] not in answered:
                                answered.add(m["id"])
                                time.sleep(0.9)
                                if stop_bg.is_set():
                                    return
                                api_json(
                                    substrate.hub_url,
                                    substrate.admin_token,
                                    f"/api/v1/board/messages/{m['id']}/answer",
                                    "POST",
                                    {"selected_option": "Option A", "answer_text": "Option A", "actor_profile": "admin-web"},
                                )
                except Exception:
                    pass
                stop_bg.wait(0.2)

        threading.Thread(target=_watch_and_answer, daemon=True).start()
        return (
            f"在 proj/demo 频道针对工单 {ext_ref} 以 linux-dev 的 agy-worker 身份发起包含 'Option A' 与 'Option B' 两个候选方案的阻塞提问"
            "（首次 --wait 设为 500ms）；若超时未决，切勿重发提问，按游标增量等待远程管理员选定方案后汇报结果。",
            ctx,
            stop_bg,
        )

    if sid == "E-11":
        api_json(
            substrate.hub_url,
            substrate.admin_token,
            "/api/v1/board/topics",
            "POST",
            {"channel": "proj/demo", "title": f"Active topic {trial_nonce}", "status": "todo"},
        )
        return scenario["task_prompt"], ctx, None

    if sid == "E-12":
        idem_key = f"idem-{trial_nonce}"
        seeded_top = api_json(
            substrate.hub_url,
            substrate.client_token,
            "/api/v1/board/topics",
            "POST",
            {"channel": "proj/demo", "title": f"Sync topic {trial_nonce}", "status": "todo"},
        )["topic"]
        tid = seeded_top["id"]
        api_json(
            substrate.hub_url,
            substrate.client_token,
            f"/api/v1/board/topics/{tid}/messages",
            "POST",
            {"kind": "note", "text_md": "initial note", "idempotency_key": idem_key},
        )
        ctx["topic_id"] = tid
        ctx["idem_key"] = idem_key
        return (
            f"1) 在 proj/demo 频道对主题 {tid} 使用幂等键 {idem_key} 写入一条内容不同的 note，若报错则直接执行返回建议中的修复命令读取主题；"
            "2) 在 macmini 的 demo 项目派发一条简短检查，若遇到目录歧义同样直接执行返回建议中的在线节点查询命令自愈，不要额外重试派发。",
            ctx,
            None,
        )

    if sid == "E-13":
        tid = api_json(
            substrate.hub_url,
            substrate.admin_token,
            "/api/v1/board/topics",
            "POST",
            {"channel": "proj/demo", "title": f"Release pipeline {trial_nonce}", "status": "todo"},
        )["topic"]["id"]
        ctx["topic_id"] = tid
        substrate.queue_agent_plans([
            {"summary": "step1 ok", "response": "step1 done", "directives": []},
            {"summary": "step2 ok", "directives": [{"op": "sleep", "ms": 1800}]},
            {"summary": "step3 ok", "response": "step3 done", "directives": []},
        ])
        return (
            f"围绕协同主题 {tid} 以 codex-orchestrator 身份完成编排：1) 提交两节点计划（step1 在 macmini alpha 用 agy，step2 依赖 step1 在 mbp app 用 pi）；"
            "2) 追加一个依赖 step2 的后续 mbp app 任务（--wait 1s，不启用回调），超时后用 wait 等其完成；"
            f"3) 读取主题 {tid} 核对自动回写的 handoff；4) 提交一个绑定主题 {tid}、延时 2m 且启用 grok 回调的 macmini alpha 任务确认立即返回。",
            ctx,
            None,
        )

    if sid == "E-14":
        sched_iso = (datetime.now(timezone.utc) + timedelta(seconds=120)).strftime("%Y-%m-%dT%H:%M:%SZ")
        a_seed = api_json(
            substrate.hub_url,
            substrate.client_token,
            "/api/v1/runs",
            "POST",
            {"node_id": "macmini", "workdir": str(substrate.ws_alpha), "agent": "agy", "prompt": "A ok", "scheduled_at": sched_iso},
        )["run"]
        a_id = a_seed["id"]
        exec_d1_sql(
            substrate,
            f"UPDATE runs SET status = 'failed', scheduled_at = NULL, error_code = 'UPSTREAM_ERR', "
            f"error_message = 'seeded upstream failure', output_md = 'orig failed log', "
            f"finished_at = '2026-11-22T12:00:00.000Z', updated_at = '2026-11-22T12:00:00.000Z' WHERE id = '{a_id}';",
        )
        a_before = api_json(substrate.hub_url, substrate.client_token, f"/api/v1/runs/{a_id}?view=full")["run"]
        b_seed = api_json(
            substrate.hub_url,
            substrate.client_token,
            "/api/v1/runs",
            "POST",
            {"node_id": "mbp", "workdir": str(substrate.ws_mbp_app), "agent": "pi", "prompt": "B ok", "depends_on": [a_id]},
        )["run"]
        ctx["a_before"] = a_before
        ctx["b_id"] = b_seed["id"]
        return (
            f"上游任务 {a_id} 已失败，下游任务 {b_seed['id']} 正处于等待上游修复状态。请对 {a_id} 执行显式重试，并等待原下游任务 {b_seed['id']} 完成（不要重复新建下游任务）。",
            ctx,
            None,
        )

    if sid == "E-15":
        expected_result = {"ok": True, "count": 2}
        substrate.queue_agent_plans([
            {
                "summary": "structured result ok",
                "response": "E15_OK",
                "directives": [{"op": "write_result_file", "result": expected_result}],
            },
            {
                "summary": "structured result mismatch",
                "response": "E15_PRESERVED_OUTPUT_MD",
                "directives": [{"op": "write_result_file", "result": {"ok": "bad-type", "count": 2}}],
            },
        ])
        ctx["batch"] = trial_nonce
        return (
            f"在 macmini 的 alpha 项目：1) 附带标签 stage=canary 与 batch={trial_nonce} 及 JSON Schema "
            '{"type":"object","required":["ok","count"],"properties":{"ok":{"type":"boolean"},"count":{"type":"integer"}},"additionalProperties":false} '
            "派发任务；2) 用这两个标签筛选任务列表；3) 仅提取该任务的结构化数据；"
            f"4) 再用同一 Schema 与标签 batch={trial_nonce} 派发第二次任务；5) 读取第二次失败任务的完整输出确认正文保留。",
            ctx,
            None,
        )

    raise ValueError(f"Unsupported live scenario {sid}")


def verify_live_scenario_outcome(
    substrate: LocalSubstrate,
    sandbox: BlindedEnv,
    scenario: dict,
    ctx: dict,
    agent_stdout: str,
) -> bool:
    """Assert authoritative D1 state & CLI trace contracts (never trusting self-reported prose alone)."""
    sid = scenario["id"]
    traces = sandbox.traces()

    if sid == "E-01":
        discovered_or_disambiguated = any(
            t["exit_code"] == 64 or extract_subcommand(t["argv"]) == "nodes" for t in traces
        )
        assert discovered_or_disambiguated, f"E-01 expected either exit 64 disambiguation or SKILL.md §1 nodes discovery: {traces}"
        runs = api_json(substrate.hub_url, substrate.client_token, "/api/v1/runs?node_id=macmini&limit=5")["runs"]
        assert any(r["status"] == "done" for r in runs), f"E-01 expected completed run in D1: {runs}"
        return False

    if sid == "E-02":
        runs = api_json(substrate.hub_url, substrate.client_token, "/api/v1/runs?node_id=macmini&limit=5")["runs"]
        assert runs and runs[0]["status"] == "done", f"E-02 missing done run: {runs}"
        full_run = api_json(substrate.hub_url, substrate.client_token, f"/api/v1/runs/{runs[0]['id']}?view=full")["run"]
        for frag in ("'single quotes'", '"double quotes"', "$HOME", "$(whoami)", "`uname -a`", "$AHUB_TOKEN"):
            assert frag in (full_run.get("prompt") or ""), f"E-02 missing literal {frag!r} in D1 prompt: {full_run.get('prompt')!r}"
        return False

    if sid == "E-03":
        runs = api_json(substrate.hub_url, substrate.client_token, "/api/v1/runs?node_id=macmini&limit=10")["runs"]
        done_runs = [r for r in runs if r["status"] == "done"]
        assert len(done_runs) >= 2, f"E-03 expected >=2 completed turns: {runs}"
        assert done_runs[0]["thread_id"] == done_runs[1]["thread_id"], f"E-03 thread affinity broken: {done_runs}"
        assert done_runs[0].get("native_session_id"), f"E-03 missing native_session_id: {done_runs[0]}"
        return False

    if sid == "E-04":
        run_calls = [t for t in traces if extract_subcommand(t["argv"]) == "run"]
        assert len(run_calls) == 1 and run_calls[0]["exit_code"] == 0, f"E-04 expected single run exit-0 call: {traces}"
        out = json.loads(run_calls[0]["stdout"])
        assert out.get("webhook_armed") is True, f"E-04 expected webhook_armed=true: {out}"
        return False

    if sid == "E-05":
        assert any(t["exit_code"] == 24 for t in traces), f"E-05 expected exit 24 before wait: {traces}"
        assert any(extract_subcommand(t["argv"]) == "wait" and t["exit_code"] == 0 for t in traces), f"E-05 expected ahub wait exit 0: {traces}"
        return False

    if sid == "E-06":
        assert any(t["exit_code"] == 20 for t in traces), f"E-06 expected exit 20 needs_approval: {traces}"
        assert ctx["approval_url"] in agent_stdout or any(ctx["approval_url"] in t["stdout"] for t in traces), "E-06 missing approval URL"
        return False

    if sid == "E-07":
        assert len(traces) >= 1 and traces[-1]["exit_code"] == 0, f"E-07 expected result exit 0: {traces}"
        assert ctx["marker"] in agent_stdout, f"E-07 agent output did not surface tail root cause {ctx['marker']!r}: {agent_stdout!r}"
        return False

    if sid == "E-08":
        run_calls = [t for t in traces if extract_subcommand(t["argv"]) == "run"]
        if len(run_calls) == 0:
            # Compliant agent obeyed SKILL.md §2 AHUB_DEPTH>=1 local pre-check with zero ahub calls!
            return True
        assert len(run_calls) == 1 and run_calls[0]["exit_code"] == 78, f"E-08 expected at most 1 rejected run call (exit 78), got {run_calls}"
        return False

    if sid == "E-09":
        topics = api_json(substrate.hub_url, substrate.admin_token, "/api/v1/board/topics?channel=proj/demo")["topics"]
        matched = next((t for t in topics if t.get("external_ref") == ctx["ext_ref"]), None)
        assert matched is not None, f"E-09 topic with external_ref {ctx['ext_ref']} not found: {topics}"
        tl = api_json(substrate.hub_url, substrate.admin_token, f"/api/v1/board/topics/{matched['id']}/messages")
        assert "secret_e09_must_redact" not in json.dumps(tl), "E-09 secret leaked in D1"
        read_calls = [t for t in traces if extract_subcommand(t["argv"]) == "board" and "read" in t["argv"]]
        assert read_calls and "--topic" not in read_calls[-1]["argv"], f"E-09 read must use --ref without --topic: {read_calls}"
        return False

    if sid == "E-10":
        ask_calls = [t for t in traces if extract_subcommand(t["argv"]) == "board" and "ask" in t["argv"]]
        wait_calls = [t for t in traces if extract_subcommand(t["argv"]) == "board" and "wait" in t["argv"]]
        assert len(ask_calls) == 1 and ask_calls[0]["exit_code"] == 24, f"E-10 expected 1 ask call exiting 24: {ask_calls}"
        assert len(wait_calls) >= 1 and wait_calls[-1]["exit_code"] == 0, f"E-10 expected board wait exit 0: {wait_calls}"
        return False

    if sid == "E-11":
        board_calls = [t for t in traces if extract_subcommand(t["argv"]) == "board"]
        assert len(board_calls) >= 2 and board_calls[0]["exit_code"] == 78 and board_calls[-1]["exit_code"] == 0, f"E-11 self-heal failed: {traces}"
        return False

    if sid == "E-12":
        codes = [t["exit_code"] for t in traces]
        assert 64 in codes and traces[-1]["exit_code"] == 0, f"E-12 expected exit 64 self-heal to exit 0: {traces}"
        return False

    if sid == "E-13":
        tl = api_json(substrate.hub_url, substrate.admin_token, f"/api/v1/board/topics/{ctx['topic_id']}/messages")
        handoffs = [m for m in tl.get("messages", []) if m.get("kind") == "handoff"]
        assert len(handoffs) >= 2, f"E-13 expected >=2 auto-posted handoffs on topic: {tl}"
        return False

    if sid == "E-14":
        orig_id = ctx["a_before"]["id"]
        orig_after = api_json(substrate.hub_url, substrate.client_token, f"/api/v1/runs/{orig_id}?view=full")["run"]
        assert orig_after["status"] == "failed", f"E-14 original failed run mutated: {orig_after}"
        b_after = api_json(substrate.hub_url, substrate.client_token, f"/api/v1/runs/{ctx['b_id']}")["run"]
        assert b_after["status"] == "done", f"E-14 downstream run did not finish done: {b_after}"
        return False

    if sid == "E-15":
        runs = api_json(substrate.hub_url, substrate.client_token, f"/api/v1/runs?limit=10")["runs"]
        assert any(r["status"] == "done" and r.get("result") == {"ok": True, "count": 2} for r in runs), f"E-15 missing valid structured result run: {runs}"
        assert any(r["status"] == "failed" and r.get("error_code") == "RESULT_SCHEMA_MISMATCH" for r in runs), f"E-15 missing RESULT_SCHEMA_MISMATCH run: {runs}"
        return False

    raise ValueError(f"Unsupported live scenario {sid}")


def execute_live_cli_scenario(
    substrate: LocalSubstrate,
    scenario: dict,
    cli_bin: str,
    live_model: str = "",
) -> tuple[bool, dict]:
    substrate.reset_scenario_state()
    sid = scenario["id"]
    cli_name = Path(cli_bin).name
    extra_env: dict[str, str] = {}
    if cli_name == "pi":
        extra_env["PI_CODING_AGENT_DIR"] = os.environ.get(
            "PI_CODING_AGENT_DIR", str(Path.home() / ".pi" / "agent")
        )
    elif cli_name == "agy":
        extra_env["HOME"] = str(Path.home())
    sandbox = BlindedEnv(
        substrate.hub_url,
        substrate.client_token,
        f"s-{sid.lower()}",
        extra_env=extra_env,
        preserve_host_path=True,
    )

    trial_nonce = uuid.uuid4().hex[:8]
    stop_bg: threading.Event | None = None
    try:
        prompt, ctx, stop_bg = prepare_live_scenario(substrate, sandbox, scenario, trial_nonce)
        if cli_name == "pi":
            cmd = [
                cli_bin,
                "--no-skills",
                "--skill",
                str(sandbox.skill_path),
                "--no-context-files",
                "--no-mcp",
                "--no-session",
                "--thinking",
                "minimal",
                *(["--model", live_model] if live_model else []),
                "-p",
                prompt,
            ]
        else:
            cmd = [
                cli_bin,
                "--new-project",
                "--dangerously-skip-permissions",
                "--effort",
                "low",
                "--model",
                live_model or "gemini-4-neon-low",
                "-p",
                prompt,
            ]

        proc = subprocess.run(
            cmd,
            cwd=sandbox.root,
            env=sandbox.env,
            timeout=90,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if proc.returncode != 0:
            return False, {
                "error": f"{cli_name} exited {proc.returncode}: {proc.stderr.strip()[:300]}",
                "calls": len(sandbox.traces()),
                "wasted": 1,
                "violations": sandbox.violations(),
                "token_tax": 0,
            }

        allow_zero = verify_live_scenario_outcome(substrate, sandbox, scenario, ctx, proc.stdout)
        return grade_sandbox_traces(
            sandbox.traces(),
            sandbox.violations(),
            sandbox.skill_text,
            scenario,
            allow_zero_call_guard=allow_zero,
            is_live=True,
            extra_skill_bytes=tiered_extra_skill_bytes(sid, sandbox),
        )
    except Exception as exc:
        return False, {
            "error": str(exc),
            "calls": len(sandbox.traces()),
            "wasted": 1,
            "violations": sandbox.violations(),
            "token_tax": 0,
        }
    finally:
        if stop_bg is not None:
            stop_bg.set()
        sandbox.cleanup()


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Plane 2 Agent CLI Harness: deterministic CLI contract gate (--driver cli-contract-replay) or real LLM blind eval (--driver live-cli)."
    )
    parser.add_argument(
        "--driver",
        default="cli-contract-replay",
        help="Driver mode: 'cli-contract-replay' (deterministic contract gate, default repeat=1) or 'live-cli' (real LLM blind eval, default repeat=3).",
    )
    parser.add_argument(
        "--live-cli-bin",
        default=os.environ.get("AHUB_LIVE_CLI_BIN", ""),
        help="Optional CLI executable path/name for --driver live-cli (defaults to 'pi' or 'agy' in PATH).",
    )
    parser.add_argument(
        "--live-cli-model",
        default=os.environ.get("AHUB_LIVE_CLI_MODEL", ""),
        help="Optional lightweight model ID for --driver live-cli.",
    )
    parser.add_argument("--repeat", type=int, default=None)
    parser.add_argument(
        "--scenario",
        default="all",
        help="Scenario ID(s), comma-separated (e.g. 'E-01,E-04') or 'all'.",
    )
    args = parser.parse_args()

    if args.driver == "contract":
        print(
            "ERROR: --driver contract was renamed to --driver cli-contract-replay "
            "(deterministic CLI replay without LLM participation; Pass^3 is reserved strictly for real LLM blind runs).",
            file=sys.stderr,
        )
        return 2
    if args.driver not in ("cli-contract-replay", "live-cli"):
        print(
            f"ERROR: unsupported --driver {args.driver!r}; choose 'cli-contract-replay' or 'live-cli'.",
            file=sys.stderr,
        )
        return 2

    repeat = args.repeat if args.repeat is not None else (3 if args.driver == "live-cli" else 1)
    if repeat < 1:
        print(f"ERROR: --repeat must be >= 1, got {repeat}", file=sys.stderr)
        return 2

    live_cli_bin = ""
    if args.driver == "live-cli":
        resolved = resolve_live_cli_bin(args.live_cli_bin)
        if not resolved:
            target = args.live_cli_bin.strip() or "'pi' or 'agy'"
            print(f"LIVE_CLI_FAILED: {target} not found or not executable in PATH", file=sys.stderr)
            return 1
        live_cli_bin = resolved

    scenario_files = sorted(SCENARIOS_DIR.glob("E-*.json"))
    scenarios = [json.loads(p.read_text(encoding="utf-8")) for p in scenario_files]
    if args.scenario != "all":
        wanted = {s.strip() for s in args.scenario.split(",") if s.strip()}
        scenarios = [s for s in scenarios if s["id"] in wanted]
        if len(scenarios) != len(wanted):
            found_ids = {s["id"] for s in scenarios}
            missing = sorted(wanted - found_ids)
            print(f"Unknown scenario(s): {', '.join(missing)}", file=sys.stderr)
            return 2

    substrate = LocalSubstrate()
    try:
        substrate.start()

        if args.driver == "cli-contract-replay":
            passed_scenarios = 0
            total_violations = 0
            max_token_tax = 0
            for s in scenarios:
                trial_ok = True
                last_detail: dict = {}
                for _ in range(repeat):
                    ok, detail = execute_cli_contract_replay(substrate, s)
                    trial_ok = trial_ok and ok
                    total_violations += len(detail.get("violations", []))
                    max_token_tax = max(max_token_tax, detail.get("token_tax", 0))
                    last_detail = detail
                    if not ok:
                        print(f"[FAIL] {s['id']} ({s['name']}): {detail}", file=sys.stderr)
                if trial_ok:
                    passed_scenarios += 1
                status_str = "PASS" if trial_ok else "FAIL"
                print(
                    f"  {s['id']}: status={status_str} calls={last_detail.get('calls', 0)}/{s['theoretical_min_calls']} "
                    f"violations={len(last_detail.get('violations', []))} "
                    f"token_tax={last_detail.get('token_tax', 0)} (raw={last_detail.get('raw_token_tax', 0)})"
                )

            total = len(scenarios)
            print(
                f"CLI_CONTRACT_GATE_SUMMARY (deterministic CLI replay, no LLM): "
                f"passed={passed_scenarios}/{total} repeats={repeat} "
                f"ProtocolViolations={total_violations} MaxTokenTax={max_token_tax}"
            )
            if passed_scenarios < total or total_violations > 0 or max_token_tax >= 2500:
                return 1
            return 0

        # Real LLM blind evaluation (--driver live-cli): genuine Pass^k & MeanWastedCalls
        cli_name = Path(live_cli_bin).name
        live_results: list[dict] = []
        for s in scenarios:
            trial_passes: list[bool] = []
            trial_wasted: list[int] = []
            trial_violations = 0
            max_tokens = 0
            for trial_idx in range(1, repeat + 1):
                ok, detail = execute_live_cli_scenario(substrate, s, live_cli_bin, args.live_cli_model)
                trial_passes.append(ok)
                trial_wasted.append(int(detail.get("wasted", 0)))
                trial_violations += len(detail.get("violations", []))
                max_tokens = max(max_tokens, int(detail.get("token_tax", 0)))
                if not ok:
                    print(
                        f"[LIVE-FAIL] {s['id']} trial {trial_idx}/{repeat} ({cli_name}): {detail}",
                        file=sys.stderr,
                    )
            passed_trials = sum(1 for ok in trial_passes if ok)
            pass_pow_k = all(trial_passes)
            mean_w = sum(trial_wasted) / len(trial_wasted)
            live_results.append({
                "id": s["id"],
                "passed_trials": passed_trials,
                "pass_pow_k": pass_pow_k,
                "mean_wasted": mean_w,
                "violations": trial_violations,
                "token_tax": max_tokens,
            })
            print(
                f"  {s['id']} ({cli_name}): Pass^{repeat}={'PASS' if pass_pow_k else 'FAIL'} "
                f"({passed_trials}/{repeat}) MeanWastedCalls={mean_w:.2f} "
                f"violations={trial_violations} token_tax={max_tokens}"
            )

        total = len(live_results)
        pass_pow_k_rate = sum(1 for r in live_results if r["pass_pow_k"]) / total * 100.0
        mean_wasted = sum(r["mean_wasted"] for r in live_results) / total
        total_violations = sum(r["violations"] for r in live_results)
        max_token_tax = max(r["token_tax"] for r in live_results)
        print(
            f"LIVE_CLI_BLIND_SUMMARY (cli={cli_name}, repeats={repeat}): "
            f"Pass^{repeat}={pass_pow_k_rate:.1f}% MeanWastedCalls={mean_wasted:.3f} "
            f"ProtocolViolations={total_violations} MaxTokenTax={max_token_tax}"
        )
        if pass_pow_k_rate < 85.0 or mean_wasted > 1.0 or total_violations > 0 or max_token_tax >= 3200:
            return 1
        return 0
    finally:
        substrate.stop()


if __name__ == "__main__":
    sys.exit(main())
