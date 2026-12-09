#!/usr/bin/env python3
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
import json
import math
import os
import re
import subprocess
import sys
from typing import Any, Mapping
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

ROUTINE_SCHEMA = "ahub-routine/v1"
MIN_INTERVAL_SECONDS = 300
SUBPROCESS_TIMEOUT_SEC = 4.0
MAX_TOAST_CHARS = 220

ALLOWED_KEYS = (
    "schema",
    "name",
    "cron",
    "enabled",
    "timezone",
    "policy",
    "delivery_mode",
    "target_channel_id",
    "silent_if_noop",
    "respect_quiet_hours",
    "missed_policy",
    "model",
    "thinking_level",
    "pinned_node_id",
    "pinned_workdir",
    "pinned_agent",
)
ALLOWED_KEY_SET = frozenset(ALLOWED_KEYS)
THINKING_LEVELS = frozenset({"off", "minimal", "low", "medium", "high", "xhigh", "max"})
KEY_RE = re.compile(r"^[a-z][a-z0-9_]*$")
SNOWFLAKE_RE = re.compile(r"^[0-9]{17,22}$")
NODE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
AGENT_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
BIDI_CONTROL_CHARS = frozenset(
    chr(cp) for cp in (*range(0x202A, 0x202F), *range(0x2066, 0x206A))
)
LINE_SEPARATOR_CHARS = frozenset(("\r", "\n", "\t", "\u0085", "\u2028", "\u2029"))

MONTH_ALIASES = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}
DOW_ALIASES = {
    "sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6,
}
CRON_MACROS = {
    "@hourly": "0 * * * *",
    "@daily": "0 0 * * *",
    "@midnight": "0 0 * * *",
    "@weekly": "0 0 * * 0",
    "@monthly": "0 0 1 * *",
    "@yearly": "0 0 1 1 *",
    "@annually": "0 0 1 1 *",
}


class RoutinePluginError(Exception):
    pass


@dataclass(frozen=True)
class PluginOptions:
    target_buffer: str
    default_timezone: str
    max_routines: int


@dataclass(frozen=True)
class ParsedRoutine:
    name: str
    cron: str
    timezone: str
    enabled: bool
    policy: str
    delivery_mode: str
    target_channel_id: str
    silent_if_noop: bool
    respect_quiet_hours: bool
    missed_policy: str
    model: str
    thinking_level: str
    pinned_node_id: str
    pinned_workdir: str
    pinned_agent: str
    prompt: str
    next_runs: tuple[datetime, ...]
    schedule_summary: str


def strip_controls(raw: str, max_chars: int | None = None) -> str:
    if not raw:
        return ""
    chars: list[str] = []
    for ch in raw:
        code = ord(ch)
        if ch in LINE_SEPARATOR_CHARS:
            chars.append(" ")
        elif code < 0x20 or (0x7F <= code <= 0x9F) or ch in BIDI_CONTROL_CHARS:
            continue
        else:
            chars.append(ch)
    cleaned = " ".join("".join(chars).split())
    if max_chars is not None and len(cleaned) > max_chars:
        return cleaned[: max(1, max_chars - 3)].rstrip() + "..."
    return cleaned


def has_control_chars(raw: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw)


def parse_buffer_name(raw: Any, default: str) -> str:
    if raw is None:
        val = default
    elif isinstance(raw, str):
        val = raw.strip()
    else:
        raise RoutinePluginError("option 'target_buffer' must be a string")
    if not val or len(val) > 64:
        raise RoutinePluginError("option 'target_buffer' must be 1..=64 characters")
    if val.startswith("-"):
        raise RoutinePluginError("option 'target_buffer' cannot start with '-'")
    if has_control_chars(val) or any(ch in BIDI_CONTROL_CHARS for ch in val):
        raise RoutinePluginError("option 'target_buffer' contains forbidden control characters")
    return val


def parse_options(raw_args: Any) -> tuple[PluginOptions, dict[str, Any]]:
    if raw_args is None:
        args: dict[str, Any] = {}
    elif isinstance(raw_args, dict):
        args = raw_args
    else:
        raise RoutinePluginError("request 'args' must be a JSON object")

    target_buffer = parse_buffer_name(args.get("target_buffer"), "routines")
    raw_tz = args.get("default_timezone")
    default_tz = raw_tz.strip() if isinstance(raw_tz, str) and raw_tz.strip() else "Asia/Shanghai"
    try:
        ZoneInfo(default_tz)
    except ZoneInfoNotFoundError as exc:
        raise RoutinePluginError(f"invalid default_timezone '{default_tz}'") from exc

    raw_max = args.get("max_routines", 20)
    if isinstance(raw_max, bool) or not isinstance(raw_max, (int, float)) or not math.isfinite(float(raw_max)):
        max_routines = 20
    else:
        max_routines = max(1, min(50, int(raw_max)))

    return PluginOptions(
        target_buffer=target_buffer,
        default_timezone=default_tz,
        max_routines=max_routines,
    ), args


def validate_mynote_bin(raw_bin: str) -> str:
    trimmed = raw_bin.strip()
    if not trimmed:
        raise RoutinePluginError("MYNOTE_BIN environment variable is missing or empty")
    if has_control_chars(trimmed):
        raise RoutinePluginError("MYNOTE_BIN contains forbidden control characters")
    leaf = os.path.basename(trimmed.replace("\\", "/")).strip().rstrip(" .").lower()
    if not leaf or leaf.endswith((".bat", ".cmd")) or leaf in ("cmd", "cmd.exe"):
        raise RoutinePluginError(f"MYNOTE_BIN forbids batch scripts and cmd.exe: '{trimmed}'")
    return trimmed


def run_mynote_json(
    environ: Mapping[str, str],
    sub_args: list[str],
    stdin_text: str | None = None,
) -> Any:
    bin_path = validate_mynote_bin(environ.get("MYNOTE_BIN", ""))
    run_kwargs: dict[str, Any] = {}
    if os.name == "nt":
        run_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    stdin_bytes = stdin_text.encode("utf-8") if stdin_text is not None else None
    try:
        completed = subprocess.run(
            [bin_path, *sub_args],
            input=stdin_bytes,
            stdin=None if stdin_bytes is not None else subprocess.DEVNULL,
            capture_output=True,
            env=dict(environ),
            shell=False,
            timeout=SUBPROCESS_TIMEOUT_SEC,
            **run_kwargs,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise RoutinePluginError(f"MYNOTE_BIN {' '.join(sub_args[:2])} failed: {exc}") from exc

    stdout_text = (completed.stdout or b"").decode("utf-8", errors="replace").strip()
    if not stdout_text:
        stderr_tail = strip_controls((completed.stderr or b"").decode("utf-8", errors="replace"), 200)
        raise RoutinePluginError(
            f"MYNOTE_BIN {' '.join(sub_args[:2])} returned empty stdout (exit={completed.returncode}, stderr={stderr_tail})"
        )

    try:
        envelope = json.loads(stdout_text)
    except ValueError as exc:
        raise RoutinePluginError(f"MYNOTE_BIN emitted invalid JSON: {exc}") from exc

    if not isinstance(envelope, dict):
        raise RoutinePluginError("MYNOTE_BIN envelope must be a JSON object")
    if envelope.get("ok") is True:
        return envelope.get("data")

    err_obj = envelope.get("error") if isinstance(envelope.get("error"), dict) else {}
    err_code = str(err_obj.get("code") or "UNKNOWN_ERROR")
    err_msg = strip_controls(str(err_obj.get("message") or "CLI error"), 200)
    raise RoutinePluginError(f"MYNOTE_BIN {' '.join(sub_args[:2])} failed [{err_code}]: {err_msg}")


def parse_cron_field(
    raw: str,
    min_val: int,
    max_val: int,
    aliases: dict[str, int] | None = None,
    wrap_seven_to_zero: bool = False,
) -> tuple[set[int], bool]:
    token = raw.strip().lower()
    if not token:
        raise RoutinePluginError("empty cron field")
    is_wildcard = token == "*"
    out: set[int] = set()

    def parse_atom(s: str) -> int:
        if aliases and s in aliases:
            return aliases[s]
        if not s.isdigit():
            raise RoutinePluginError(f"invalid cron atom '{s}'")
        v = int(s, 10)
        if wrap_seven_to_zero and v == 7:
            return 7
        if v < min_val or v > max_val:
            raise RoutinePluginError(f"cron value {v} out of range {min_val}..{max_val}")
        return v

    for part in token.split(","):
        if not part:
            raise RoutinePluginError(f"empty item in cron field '{raw}'")
        step = 1
        base = part
        if "/" in part:
            pieces = part.split("/")
            if len(pieces) != 2 or not pieces[1].isdigit():
                raise RoutinePluginError(f"invalid cron step in '{part}'")
            base, step_str = pieces
            step = int(step_str, 10)
            if step <= 0:
                raise RoutinePluginError(f"cron step must be > 0 in '{part}'")
        if base == "*":
            start, end = min_val, max_val
        elif "-" in base:
            bounds = base.split("-")
            if len(bounds) != 2:
                raise RoutinePluginError(f"invalid cron range '{base}'")
            start = parse_atom(bounds[0])
            end = parse_atom(bounds[1])
            if start > end:
                raise RoutinePluginError(f"cron range start > end in '{base}'")
        else:
            start = parse_atom(base)
            end = max_val if "/" in part else start

        for v in range(start, end + 1, step):
            out.add(0 if wrap_seven_to_zero and v == 7 else v)

    if not out:
        raise RoutinePluginError(f"cron field '{raw}' matched no values")
    return out, is_wildcard


def compile_cron(expr: str) -> tuple[set[int], set[int], set[int], set[int], set[int], set[int], bool, bool]:
    trimmed = " ".join(expr.strip().split())
    if not trimmed:
        raise RoutinePluginError("cron expression must not be empty")
    if trimmed.lower() in CRON_MACROS:
        trimmed = CRON_MACROS[trimmed.lower()]
    parts = trimmed.split(" ")
    if len(parts) == 5:
        sec_set = {0}
        min_f, hour_f, dom_f, mon_f, dow_f = parts
    elif len(parts) == 6:
        sec_f, min_f, hour_f, dom_f, mon_f, dow_f = parts
        sec_set, _ = parse_cron_field(sec_f, 0, 59)
    else:
        raise RoutinePluginError(f"expected 5-field or 6-field cron expression, got {len(parts)} fields")

    min_set, _ = parse_cron_field(min_f, 0, 59)
    hour_set, _ = parse_cron_field(hour_f, 0, 23)
    dom_set, dom_star = parse_cron_field(dom_f, 1, 31)
    mon_set, _ = parse_cron_field(mon_f, 1, 12, aliases=MONTH_ALIASES)
    dow_set, dow_star = parse_cron_field(dow_f, 0, 7, aliases=DOW_ALIASES, wrap_seven_to_zero=True)
    return sec_set, min_set, hour_set, dom_set, mon_set, dow_set, dom_star, dow_star


def compute_next_runs(expr: str, tz_name: str, count: int = 10, start_dt: datetime | None = None) -> tuple[datetime, ...]:
    try:
        tz = ZoneInfo(tz_name)
    except ZoneInfoNotFoundError as exc:
        raise RoutinePluginError(f"invalid IANA timezone '{tz_name}'") from exc

    sec_set, min_set, hour_set, dom_set, mon_set, dow_set, dom_star, dow_star = compile_cron(expr)
    cur = (start_dt.astimezone(tz) if start_dt else datetime.now(tz)).replace(microsecond=0) + timedelta(seconds=1)
    limit_dt = cur + timedelta(days=366 * 4)
    results: list[datetime] = []

    def day_matches(dt: datetime) -> bool:
        py_dow = (dt.weekday() + 1) % 7  # Sun=0..Sat=6
        dom_ok = dt.day in dom_set
        dow_ok = py_dow in dow_set
        if dom_star and dow_star:
            return True
        if dom_star:
            return dow_ok
        if dow_star:
            return dom_ok
        return dom_ok or dow_ok

    while len(results) < count and cur <= limit_dt:
        if cur.month not in mon_set:
            next_month = cur.month + 1
            next_year = cur.year + (1 if next_month > 12 else 0)
            next_month = 1 if next_month > 12 else next_month
            cur = datetime(next_year, next_month, 1, 0, 0, 0, tzinfo=tz)
            continue
        if not day_matches(cur):
            cur = (cur.replace(hour=0, minute=0, second=0) + timedelta(days=1))
            continue
        if cur.hour not in hour_set:
            cur = cur.replace(minute=0, second=0) + timedelta(hours=1)
            continue
        if cur.minute not in min_set:
            cur = cur.replace(second=0) + timedelta(minutes=1)
            continue
        if cur.second not in sec_set:
            cur = cur + timedelta(seconds=1)
            continue
        results.append(cur)
        cur = cur + timedelta(seconds=1)

    if len(results) < 2:
        raise RoutinePluginError(f"cron '{expr}' must produce recurring runs")
    for idx in range(1, len(results)):
        delta = (results[idx] - results[idx - 1]).total_seconds()
        if delta < MIN_INTERVAL_SECONDS:
            raise RoutinePluginError(
                f"cron interval must be >= 5 minutes (got {int(delta)}s)"
            )
    return tuple(results)


def summarize_cron_zh(expr: str) -> str:
    norm = " ".join(expr.strip().split())
    lower = norm.lower()
    if lower in CRON_MACROS:
        norm = CRON_MACROS[lower]
    parts = norm.split(" ")
    if len(parts) == 5:
        m, h, dom, mon, dow = parts
        if dom == "*" and mon == "*" and dow == "*":
            if m.startswith("*/") and h == "*":
                return f"每 {m[2:]} 分钟"
            if m.isdigit() and h == "*":
                return f"每小时 :{int(m):02d}"
            if m.isdigit() and h.isdigit():
                return f"每天 {int(h):02d}:{int(m):02d}"
        if dom == "*" and mon == "*" and dow == "1-5" and m.isdigit() and h.isdigit():
            return f"工作日 {int(h):02d}:{int(m):02d}"
    return norm


def unquote_yaml_scalar(raw: str) -> str:
    trimmed = raw.strip()
    if trimmed in ("", "null", "~"):
        return ""
    if trimmed.startswith('"'):
        if len(trimmed) < 2 or not trimmed.endswith('"'):
            raise RoutinePluginError("unterminated double-quoted YAML scalar")
        try:
            parsed = json.loads(trimmed)
        except ValueError as exc:
            raise RoutinePluginError(f"invalid double-quoted YAML scalar: {exc}") from exc
        if not isinstance(parsed, str):
            raise RoutinePluginError("YAML scalar must decode to a string")
        return parsed
    if trimmed.startswith("'"):
        if len(trimmed) < 2 or not trimmed.endswith("'"):
            raise RoutinePluginError("unterminated single-quoted YAML scalar")
        return trimmed[1:-1].replace("''", "'")
    return trimmed


def parse_yaml_bool(raw: str, key: str) -> bool:
    low = raw.strip().lower()
    if low == "true":
        return True
    if low == "false":
        return False
    raise RoutinePluginError(f"field '{key}' must be boolean true or false (got '{raw}')")


def parse_routine_block(content: str, opts: PluginOptions) -> tuple[str, ParsedRoutine | None, str | None]:
    clean = content[1:] if content.startswith("\ufeff") else content
    clean = clean.replace("\r\n", "\n").replace("\r", "\n")
    lines = clean.split("\n")

    first = 0
    while first < len(lines) and lines[first].strip() == "":
        first += 1
    if first >= len(lines):
        return "ignored", None, None
    if lines[first].strip() != "---":
        if "ahub-routine/" in clean:
            return "invalid", None, "routine block must start with '---' frontmatter delimiter"
        return "ignored", None, None

    end_idx = -1
    for i in range(first + 1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx == -1:
        return "invalid", None, "frontmatter is missing closing '---' delimiter"

    fields: dict[str, str] = {}
    for idx, raw_line in enumerate(lines[first + 1 : end_idx], start=first + 2):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if raw_line[0].isspace():
            return "invalid", None, f"nested/indented YAML is forbidden (line {idx})"
        if ":" not in raw_line:
            return "invalid", None, f"malformed frontmatter line {idx}"
        k_raw, v_raw = raw_line.split(":", 1)
        key = k_raw.strip()
        if not KEY_RE.match(key):
            return "invalid", None, f"invalid frontmatter key '{key}'"
        if key not in ALLOWED_KEY_SET:
            return "invalid", None, f"unknown frontmatter key '{key}'"
        if key in fields:
            return "invalid", None, f"duplicate frontmatter key '{key}'"
        try:
            fields[key] = unquote_yaml_scalar(v_raw)
        except RoutinePluginError as exc:
            return "invalid", None, f"{key}: {exc}"

    schema = fields.get("schema", "").strip()
    if not schema:
        return "invalid", None, f"missing required key 'schema' (expected '{ROUTINE_SCHEMA}')"
    if schema != ROUTINE_SCHEMA:
        return "invalid", None, f"unsupported schema '{schema}' (expected '{ROUTINE_SCHEMA}')"

    try:
        name = fields.get("name", "").strip()
        if not name or len(name) > 64 or has_control_chars(name):
            raise RoutinePluginError("field 'name' must be 1..64 non-control characters")

        cron_expr = fields.get("cron", "").strip()
        if not cron_expr:
            raise RoutinePluginError("field 'cron' is required")

        timezone = fields.get("timezone", "").strip() or opts.default_timezone
        next_runs = compute_next_runs(cron_expr, timezone, count=10)

        enabled_raw = fields.get("enabled")
        enabled = parse_yaml_bool(enabled_raw, "enabled") if enabled_raw not in (None, "") else True

        policy = fields.get("policy", "").strip() or "read_only"
        if policy not in ("read_only", "pinned_dispatch"):
            raise RoutinePluginError(f"invalid policy '{policy}' (expected read_only|pinned_dispatch)")

        delivery_mode = fields.get("delivery_mode", "").strip() or "thread"
        if delivery_mode not in ("thread", "dm", "channel"):
            raise RoutinePluginError(f"invalid delivery_mode '{delivery_mode}'")

        target_channel_id = fields.get("target_channel_id", "").strip()
        if target_channel_id and not SNOWFLAKE_RE.match(target_channel_id):
            raise RoutinePluginError(f"invalid target_channel_id '{target_channel_id}'")

        silent_raw = fields.get("silent_if_noop")
        silent_if_noop = parse_yaml_bool(silent_raw, "silent_if_noop") if silent_raw not in (None, "") else True

        quiet_raw = fields.get("respect_quiet_hours")
        respect_quiet_hours = parse_yaml_bool(quiet_raw, "respect_quiet_hours") if quiet_raw not in (None, "") else True

        missed_policy = fields.get("missed_policy", "").strip() or "skip"
        if missed_policy not in ("skip", "catch_up_once"):
            raise RoutinePluginError(f"invalid missed_policy '{missed_policy}'")

        model = fields.get("model", "").strip()
        if model:
            if has_control_chars(model) or "/" not in model or model.startswith("/") or model.endswith("/"):
                raise RoutinePluginError(f"invalid model '{model}' (expected <provider>/<modelId>)")

        thinking_level = fields.get("thinking_level", "").strip()
        if thinking_level and thinking_level not in THINKING_LEVELS:
            raise RoutinePluginError(f"invalid thinking_level '{thinking_level}'")

        pinned_node_id = fields.get("pinned_node_id", "").strip()
        pinned_workdir = fields.get("pinned_workdir", "").strip()
        pinned_agent = fields.get("pinned_agent", "").strip()
        if policy == "pinned_dispatch":
            if not pinned_node_id or not pinned_workdir or not pinned_agent:
                raise RoutinePluginError("policy='pinned_dispatch' requires pinned_node_id, pinned_workdir, and pinned_agent")
            if not NODE_ID_RE.match(pinned_node_id):
                raise RoutinePluginError(f"invalid pinned_node_id '{pinned_node_id}'")
            if has_control_chars(pinned_workdir) or len(pinned_workdir) > 512:
                raise RoutinePluginError("invalid pinned_workdir")
            if not AGENT_RE.match(pinned_agent):
                raise RoutinePluginError(f"invalid pinned_agent '{pinned_agent}'")

        prompt = "\n".join(lines[end_idx + 1 :]).strip()
        if not prompt or len(prompt) > 16000:
            raise RoutinePluginError("Markdown prompt body must be 1..16000 characters")

        return (
            "routine",
            ParsedRoutine(
                name=name,
                cron=cron_expr,
                timezone=timezone,
                enabled=enabled,
                policy=policy,
                delivery_mode=delivery_mode,
                target_channel_id=target_channel_id,
                silent_if_noop=silent_if_noop,
                respect_quiet_hours=respect_quiet_hours,
                missed_policy=missed_policy,
                model=model,
                thinking_level=thinking_level,
                pinned_node_id=pinned_node_id,
                pinned_workdir=pinned_workdir,
                pinned_agent=pinned_agent,
                prompt=prompt,
                next_runs=next_runs,
                schedule_summary=summarize_cron_zh(cron_expr),
            ),
            None,
        )
    except RoutinePluginError as exc:
        return "invalid", None, str(exc)


def format_yaml_scalar(val: str) -> str:
    if (
        val in ("", "true", "false", "null", "~")
        or val[0].isspace()
        or val[-1].isspace()
        or any(ch in val for ch in ":#\"'{}[],&*!|>%@`?\n\r\t")
    ):
        return json.dumps(val, ensure_ascii=False)
    return val


def build_template_block(args: dict[str, Any], opts: PluginOptions) -> str:
    name = strip_controls(str(args.get("name") or "new-routine"), 64) or "new-routine"
    cron_expr = strip_controls(str(args.get("cron") or "0 9 * * 1-5"), 128) or "0 9 * * 1-5"
    tz = strip_controls(str(args.get("timezone") or opts.default_timezone), 64) or opts.default_timezone
    policy = strip_controls(str(args.get("policy") or "read_only"), 32) or "read_only"
    if policy not in ("read_only", "pinned_dispatch"):
        policy = "read_only"
    delivery = strip_controls(str(args.get("delivery_mode") or "thread"), 16) or "thread"
    if delivery not in ("thread", "dm", "channel"):
        delivery = "thread"
    enabled = str(args.get("enabled") or "false").strip().lower() == "true"

    lines = [
        "---",
        f"schema: {ROUTINE_SCHEMA}",
        f"name: {format_yaml_scalar(name)}",
        f"enabled: {'true' if enabled else 'false'}",
        f"cron: {json.dumps(cron_expr, ensure_ascii=False)}",
        f"timezone: {format_yaml_scalar(tz)}",
        f"policy: {policy}",
        f"delivery_mode: {delivery}",
        "silent_if_noop: true",
        "respect_quiet_hours: true",
        "missed_policy: skip",
    ]
    if policy == "pinned_dispatch":
        lines.extend([
            "pinned_node_id: macmini",
            "pinned_workdir: ~/workspace/demo",
            "pinned_agent: codex",
        ])
    lines.extend([
        "---",
        "请在这里填写定时任务触发时执行的 Markdown 提示词。",
        "",
    ])
    return "\n".join(lines)


def execute_toggle_routine(content: str, opts: PluginOptions) -> dict[str, Any]:
    kind, parsed, err = parse_routine_block(content, opts)
    if kind != "routine" or parsed is None:
        raise RoutinePluginError(err or "current block is not a valid ahub-routine/v1 block")

    clean = content[1:] if content.startswith("\ufeff") else content
    clean = clean.replace("\r\n", "\n").replace("\r", "\n")
    lines = clean.split("\n")
    first = next(i for i, l in enumerate(lines) if l.strip() == "---")
    end_idx = next(i for i in range(first + 1, len(lines)) if lines[i].strip() == "---")
    next_enabled = not parsed.enabled
    next_val = "true" if next_enabled else "false"
    replaced = False
    for i in range(first + 1, end_idx):
        if re.match(r"^\s*enabled\s*:", lines[i]):
            lines[i] = f"enabled: {next_val}"
            replaced = True
            break
    if not replaced:
        lines.insert(end_idx, f"enabled: {next_val}")
    return {
        "kind": "replace_content",
        "content": "\n".join(lines).rstrip() + "\n",
        "lang": "markdown",
    }


def resolve_buffer_id(environ: Mapping[str, str], target_buffer: str) -> tuple[str | None, str]:
    raw_buffers = run_mynote_json(environ, ["buf", "ls", "--json"])
    buf_list = raw_buffers if isinstance(raw_buffers, list) else (raw_buffers.get("buffers") if isinstance(raw_buffers, dict) else [])
    if not isinstance(buf_list, list):
        return None, target_buffer
    for b in buf_list:
        if not isinstance(b, dict):
            continue
        bid = str(b.get("id") or "").strip()
        bname = str(b.get("name") or "").strip()
        if bid and (bname == target_buffer or bid == target_buffer):
            return bid, bname or target_buffer
    return None, target_buffer


def execute_inspect_routines_table(opts: PluginOptions, environ: Mapping[str, str]) -> dict[str, Any]:
    buf_id, buf_name = resolve_buffer_id(environ, opts.target_buffer)
    columns = ["名称", "状态", "周期", "下次触发", "策略", "投递", "校验"]
    if not buf_id:
        return {
            "kind": "view",
            "title": f"Routines Overview ({opts.target_buffer})",
            "view": {"kind": "table", "columns": columns, "rows": []},
        }

    raw_blocks = run_mynote_json(environ, ["ls", "--buf", buf_name, "--limit", "100", "--json"])
    blk_list = raw_blocks if isinstance(raw_blocks, list) else (raw_blocks.get("blocks") if isinstance(raw_blocks, dict) else [])
    if not isinstance(blk_list, list):
        blk_list = []

    rows_data: list[dict[str, Any]] = []
    name_counts: dict[str, int] = {}

    for item in blk_list:
        if not isinstance(item, dict):
            continue
        bid = str(item.get("id") or "").strip()
        if not bid:
            continue
        heads = item.get("head_op_ids") if isinstance(item.get("head_op_ids"), list) else []
        if item.get("is_locked") is True or item.get("redacted") is True:
            rows_data.append({
                "name": bid,
                "status": "unknown",
                "schedule": "-",
                "next_run": "-",
                "policy": "-",
                "delivery": "-",
                "validation": "ERROR: BLOCK_LOCKED",
                "parsed_name": None,
                "enabled": False,
            })
            continue
        if item.get("has_conflict") is True or len(heads) > 1:
            rows_data.append({
                "name": bid,
                "status": "conflict",
                "schedule": "-",
                "next_run": "-",
                "policy": "-",
                "delivery": "-",
                "validation": "CONFLICT: 多叶编辑冲突",
                "parsed_name": None,
                "enabled": False,
            })
            continue

        detail = run_mynote_json(environ, ["block", "get", bid, "--json"])
        if not isinstance(detail, dict):
            continue
        body = detail.get("content")
        if not isinstance(body, str):
            continue
        kind, parsed, err = parse_routine_block(body, opts)
        if kind == "ignored":
            continue
        if kind == "invalid" or parsed is None:
            rows_data.append({
                "name": bid,
                "status": "invalid",
                "schedule": "-",
                "next_run": "-",
                "policy": "-",
                "delivery": "-",
                "validation": f"ERROR: {strip_controls(err or 'invalid', 120)}",
                "parsed_name": None,
                "enabled": False,
            })
            continue

        name_counts[parsed.name] = name_counts.get(parsed.name, 0) + 1
        note_tag = "ok (pinned 变更需在 Discord 确认)" if parsed.policy == "pinned_dispatch" and parsed.enabled else "ok"
        rows_data.append({
            "name": parsed.name,
            "status": "enabled" if parsed.enabled else "paused",
            "schedule": f"{parsed.schedule_summary} ({parsed.cron})",
            "next_run": parsed.next_runs[0].strftime("%Y-%m-%d %H:%M %Z") if parsed.enabled else "-",
            "policy": parsed.policy,
            "delivery": parsed.delivery_mode,
            "validation": note_tag,
            "parsed_name": parsed.name,
            "enabled": parsed.enabled,
        })

    enabled_total = sum(1 for r in rows_data if r["enabled"])
    table_rows: list[list[str]] = []
    for r in rows_data:
        validation = r["validation"]
        pname = r["parsed_name"]
        if pname and name_counts.get(pname, 0) > 1:
            validation = f"ERROR: 重名任务 '{pname}'"
        elif r["enabled"] and enabled_total > opts.max_routines:
            validation = f"WARN: 超过上限 max_routines={opts.max_routines}"
        table_rows.append([
            r["name"],
            r["status"],
            r["schedule"],
            r["next_run"],
            r["policy"],
            r["delivery"],
            validation,
        ])

    return {
        "kind": "view",
        "title": f"Agent Hub Routines ({buf_name}, {len(table_rows)})",
        "view": {"kind": "table", "columns": columns, "rows": table_rows},
    }


def execute_inspect_routine_kv(content: str, opts: PluginOptions) -> dict[str, Any]:
    kind, parsed, err = parse_routine_block(content, opts)
    if kind == "ignored":
        return {
            "kind": "view",
            "title": "Routine Validation",
            "view": {
                "kind": "kv",
                "items": [
                    {"key": "status", "value": "ignored (普通说明块，非 ahub-routine/v1)"},
                ],
            },
        }
    if kind == "invalid" or parsed is None:
        return {
            "kind": "view",
            "title": "Routine Validation (Invalid)",
            "view": {
                "kind": "kv",
                "items": [
                    {"key": "valid", "value": "false"},
                    {"key": "error", "value": strip_controls(err or "invalid", 300)},
                ],
            },
        }

    items = [
        {"key": "valid", "value": "true"},
        {"key": "name", "value": parsed.name},
        {"key": "enabled", "value": "true" if parsed.enabled else "false"},
        {"key": "schedule", "value": f"{parsed.schedule_summary} ({parsed.cron})"},
        {"key": "timezone", "value": parsed.timezone},
        {"key": "policy", "value": parsed.policy},
        {"key": "delivery_mode", "value": parsed.delivery_mode},
        {"key": "target_channel_id", "value": parsed.target_channel_id or "(bot default)"},
        {"key": "silent_if_noop", "value": "true" if parsed.silent_if_noop else "false"},
        {"key": "respect_quiet_hours", "value": "true" if parsed.respect_quiet_hours else "false"},
        {"key": "missed_policy", "value": parsed.missed_policy},
        {"key": "model", "value": parsed.model or "(default)"},
        {"key": "thinking_level", "value": parsed.thinking_level or "(default)"},
    ]
    if parsed.policy == "pinned_dispatch":
        items.append({
            "key": "pinned_target",
            "value": f"{parsed.pinned_node_id} · {parsed.pinned_workdir} · {parsed.pinned_agent}",
        })
        items.append({
            "key": "security_note",
            "value": "pinned_dispatch 新增或变更后需在 Discord 点击批准按钮方能激活",
        })
    for idx, dt in enumerate(parsed.next_runs[:3], start=1):
        items.append({"key": f"next_run_{idx}", "value": dt.strftime("%Y-%m-%d %H:%M:%S %Z")})

    return {
        "kind": "view",
        "title": f"Routine: {parsed.name}",
        "view": {"kind": "kv", "items": items},
    }


def execute_on_routine_saved(
    req: dict[str, Any],
    content: str,
    opts: PluginOptions,
    environ: Mapping[str, str],
) -> dict[str, Any]:
    raw_event = req.get("event")
    if raw_event is not None:
        if not isinstance(raw_event, dict) or raw_event.get("event") != "block.saved":
            return {"kind": "noop"}
        actor = str(raw_event.get("actor") or "").strip()
        if actor.startswith("plugin:"):
            return {"kind": "noop"}
        payload = raw_event.get("payload")
        if not isinstance(payload, dict) or payload.get("is_locked") is True:
            return {"kind": "noop"}
        ev_buffer_id = str(payload.get("buffer_id") or "").strip()
        if not ev_buffer_id:
            return {"kind": "noop"}
        ev_block_id = str(payload.get("block_id") or req.get("block_id") or "").strip()
        effective_content = content if content else (payload.get("content") if isinstance(payload.get("content"), str) else "")
    else:
        ev_buffer_id = str(req.get("buffer_id") or "").strip()
        if not ev_buffer_id:
            return {"kind": "noop"}
        ev_block_id = str(req.get("block_id") or "").strip()
        effective_content = content

    buf_id, buf_name = resolve_buffer_id(environ, opts.target_buffer)
    if not buf_id or ev_buffer_id != buf_id:
        return {"kind": "noop"}

    kind, parsed, err = parse_routine_block(effective_content, opts)
    if kind == "ignored":
        return {"kind": "noop"}
    if kind == "invalid" or parsed is None:
        return {
            "kind": "toast",
            "level": "error",
            "message": strip_controls(f"[ahub-routines] 校验失败：{err}", MAX_TOAST_CHARS),
        }

    # Best-effort duplicate name check against sibling blocks in target_buffer
    try:
        raw_blocks = run_mynote_json(environ, ["ls", "--buf", buf_name, "--limit", "100", "--json"])
        blk_list = raw_blocks if isinstance(raw_blocks, list) else (raw_blocks.get("blocks") if isinstance(raw_blocks, dict) else [])
        if isinstance(blk_list, list):
            for item in blk_list:
                if not isinstance(item, dict):
                    continue
                other_id = str(item.get("id") or "").strip()
                if not other_id or other_id == ev_block_id or item.get("is_locked") is True:
                    continue
                detail = run_mynote_json(environ, ["block", "get", other_id, "--json"])
                if isinstance(detail, dict) and isinstance(detail.get("content"), str):
                    o_kind, o_parsed, _ = parse_routine_block(detail["content"], opts)
                    if o_kind == "routine" and o_parsed and o_parsed.name == parsed.name:
                        return {
                            "kind": "toast",
                            "level": "error",
                            "message": strip_controls(
                                f"[ahub-routines] 任务名 '{parsed.name}' 与块 {other_id} 重复",
                                MAX_TOAST_CHARS,
                            ),
                        }
    except RoutinePluginError:
        pass

    next_str = parsed.next_runs[0].strftime("%m-%d %H:%M") if parsed.enabled else "已暂停"
    pinned_note = "；pinned_dispatch 变更需 Discord 点确认" if parsed.policy == "pinned_dispatch" and parsed.enabled else ""
    return {
        "kind": "toast",
        "level": "success",
        "message": strip_controls(
            f"[ahub-routines] {parsed.name} 有效 ({parsed.schedule_summary} · 下次 {next_str}){pinned_note}",
            MAX_TOAST_CHARS,
        ),
    }


def handle_request(req: dict[str, Any], environ: Mapping[str, str]) -> dict[str, Any]:
    opts, args = parse_options(req.get("args"))
    slot = str(req.get("slot") or "command").strip().lower()
    action = str(req.get("action") or "").strip()
    content = req.get("content")
    if not isinstance(content, str):
        raise RoutinePluginError("request 'content' must be a string")

    if action == "new-routine":
        if slot != "command":
            raise RoutinePluginError(f"action 'new-routine' cannot run on '{slot}' slot")
        return {
            "kind": "insert_block",
            "buffer": opts.target_buffer,
            "lang": "markdown",
            "content": build_template_block(args, opts),
        }

    if action == "toggle-routine":
        if slot != "command":
            raise RoutinePluginError(f"action 'toggle-routine' cannot run on '{slot}' slot")
        return execute_toggle_routine(content, opts)

    if action == "inspect-routines-table":
        if slot not in ("inspector", "command"):
            raise RoutinePluginError(f"action 'inspect-routines-table' cannot run on '{slot}' slot")
        return execute_inspect_routines_table(opts, environ)

    if action == "inspect-routine-kv":
        if slot not in ("inspector", "command"):
            raise RoutinePluginError(f"action 'inspect-routine-kv' cannot run on '{slot}' slot")
        return execute_inspect_routine_kv(content, opts)

    if action == "on-routine-saved":
        if slot != "reactor":
            raise RoutinePluginError(f"action 'on-routine-saved' requires 'reactor' slot, got '{slot}'")
        return execute_on_routine_saved(req, content, opts, environ)

    raise RoutinePluginError(f"unknown ahub-routines action '{action}'")


def main() -> int:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            payload = json.loads(line)
            if not isinstance(payload, dict):
                raise RoutinePluginError("worker request line must be a JSON object")
            result = handle_request(payload, os.environ)
            sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except Exception as exc:
            err_msg = strip_controls(str(exc) or exc.__class__.__name__, max_chars=400)
            sys.stderr.write(f"ahub-routines error: {err_msg}\n")
            sys.stderr.flush()
            sys.stdout.write(json.dumps({"kind": "error", "error": err_msg}, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
