---
name: ahub
description: Dispatch and continue coding tasks across machines, handle approvals and callbacks, or coordinate handoffs via ahub.
---

Use ahub only. Never include secrets in prompts. If the target is unclear, run `ahub nodes --online --json`. At `AHUB_DEPTH >= 1` work locally unless further delegation is authorized.

Pass prompts on stdin. Use `ahub run -n <node> -d <project> -a <agent> --wait 45s --json -` or `ahub run --thread <id> --wait 45s --json -`. Add `--notify grok` only with a callback. Show the masked prompt and IDs on dispatch. Mask tokens, passwords, keys, and webhook secrets and never call `ahub result` post-run for raw `prompt`.

- Armed webhook or queued without waiting: stop. On exit 24 use `ahub wait <id> --timeout 15m --json`, never poll.
- Exit 20: share the approval link if available. Only after human approval use `ahub resolve <id> --json`. Never disable sandboxing.
- Exit 64: check candidates and arguments. Exit 75: check for an existing run before retrying. Exit 78: stop on permission, depth or cycle errors.
- Report summary, IDs and failures. Use `ahub result <id> --json` before requesting full output. Discover IDs with `ahub runs` or `ahub threads`. Confirm scope before `ahub cancel` with `--cascade`.

For board, plans, retry, scheduling, labels or structured results read [the reference](references/coordination-and-dag.md). Native activity is admin-only. Use `ahub activity` to inspect and `ahub native-emit` for hooks, never on every tool call.
