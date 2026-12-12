---
name: ahub
description: Dispatch and continue coding tasks across machines, handle approvals, or inspect run outcomes via ahub CLI.
---

Use `ahub` only and never put secrets in prompts. Discover online targets with `ahub nodes --online --json`. At `AHUB_DEPTH >= 1`, execute locally unless deeper delegation is explicitly authorized.

Pass prompts via stdin (`-`):
- New run: `ahub run -n <node> -d <project> -a <agent> --wait 45s --json -`
- Continue thread: `ahub run --thread <id> --wait 45s --json -`
- Optional metadata: `--label k=v` (repeatable, `ahub.*` reserved), `--idempotency-key <key>`.

Handle exit codes deterministically:
- `24` (wait timeout): call `ahub wait <id> --timeout 15m --json` (WebSocket stream; never poll in a loop).
- `20` (`needs_approval`): surface `remote_control_url` if present; run `ahub resolve <id> --json` only after human confirmation; never add `--no-sandbox`.
- `64` / `75` / `78`: fix invalid flags (`64`), check existing runs via `ahub runs --json` before retrying (`75`), or stop on policy denial (`78`).

Fetch summaries with `ahub result <id> --json` (or `--full` when needed). Admin-only native hook activity uses `ahub activity --json`; emit hook notifications via `ahub native-emit` only at turn boundaries.
