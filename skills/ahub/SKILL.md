---
name: ahub
description: Dispatch, schedule, DAG-plan, retry, monitor, and cancel coding tasks across machines (macmini, mbp, linux-dev), and coordinate handoffs or Q&A via ahub CLI.
---

# ahub Dispatch

Use `ahub` CLI only; never hand-craft HTTP.

1. **Discover**: `ahub nodes --online --json` (if target unclear).
2. **Pre-check**: If `AHUB_DEPTH >= 1`, finish locally; do not dispatch (`ahub run`/`plan`) unless authorized. No secrets in prompts.
3. **Dispatch** (`-` reads stdin):
   - New: `ahub run -n <n> -d <proj> -a <a> [-m <m@e>] [--wait 45s] --json - <<'EOF'`
   - Continue: `ahub run --thread <thr_id> [--wait 45s] --json - <<'EOF'`
   - Act: `ahub runs`, `ahub threads`, `ahub result <id> --json` (16KB tail; no `--full` unless tail misses context), `ahub resolve <id> --json`, `ahub cancel <id> [--cascade] [--json]`.
   - Use `--notify grok` if callback exists. Show masked prompt + `run_id`/`thread_id` on dispatch; never call `ahub result` post-run for raw `prompt`.
4. **Exit codes**:
   - `0` (`done`/`waiting` w/o `--wait`): read `summary` & `output_preview`.
   - `0` (`running` + `webhook_armed: true`): share `run_id`/`thread_id` & masked prompt; stop (no polling).
   - `24`: `ahub wait <id> --timeout 15m --json` via WS (no `sleep`/polling).
   - `20` (`needs_approval`): show `remote_control_url`; never `--no-sandbox`; `ahub resolve <id> --json` post-approval.
   - `64`: check `error.details.candidates` (`WORKDIR_AMBIGUOUS`) or fix args.
   - `10`: check `error_code`/`error_message`.
   - `75`: transient; safe to retry.
   - `78`: check `error.code`; never retry `DEPTH_LIMIT_EXCEEDED`, `DELEGATION_CYCLE_DETECTED`, `FORBIDDEN_SCOPE`.
5. **Redact**: Report `thread_id`/`run_id` & `summary` (or `remote_control_url`). Mask tokens, passwords, keys, and webhook secrets.
6. **Native** (`admin`; `client` exits `78`):
   - `ahub activity [--node <n>] [--agent <a>] [--kind interaction_needed|turn_summary|progress] [--unacked] [--json]`
   - `ahub native-emit --agent <a> --kind progress --session-id <sid> --dir "$PWD" --title "<t>" --summary -` (no `PostToolUse`; 60s quiet + 300s cooldown)

## Extended Reference

Read `references/coordination-and-dag.md` in this skill dir for `ahub board`, `ahub plan`, `ahub retry`, `--after`, `--in`, `--topic`, `--as`, `--label`, `--result-schema`, `AHUB_RESULT_FILE`, or `ahub result --data`.
