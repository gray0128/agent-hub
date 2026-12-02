import { runAccessAuthPhase } from "./access-auth.mjs";
import { runBoardPhase } from "./board.mjs";
import { runClientScopePhase } from "./client-scope.mjs";
import { runDiscordPhase } from "./discord.mjs";
import { runInboxPhase } from "./inbox.mjs";
import { runKanbanPhase } from "./kanban.mjs";
import { runMobilePhase } from "./mobile.mjs";
import { runRunsPhase } from "./runs.mjs";
import { runSlice2Phase } from "./slice2.mjs";
import { runSlice3Phase } from "./slice3.mjs";
import { runSmokePhase } from "./smoke.mjs";

export const FULL_PHASES = [
  "board",
  "inbox",
  "runs",
  "mobile",
  "kanban",
  "slice2",
  "slice3",
  "discord",
  "client-scope",
  "access-auth"
];

export const PHASE_ALIASES = {
  auth: "access-auth"
};

export const PHASE_REGISTRY = {
  smoke: {
    id: "smoke",
    description: "Fast PR/Push CI core smoke path (login, workbench, Board, Inbox, Runs, Mobile, CF Access cookie)",
    run: runSmokePhase,
    needsBaseThreads: true,
    needsHydrationThreads: false,
    needsBaseBoard: true
  },
  board: {
    id: "board",
    description: "Phase 1: Default Board landing, channel tree, timeline, handoff snapshot & D1 parity",
    run: runBoardPhase,
    needsBaseThreads: false,
    needsHydrationThreads: false,
    needsBaseBoard: true
  },
  inbox: {
    id: "inbox",
    description: "Phase 2: Unified Inbox 3-domain aggregation (3->2->1->0) & T6f filter sync",
    run: runInboxPhase,
    needsBaseThreads: false,
    needsHydrationThreads: false,
    needsBaseBoard: true
  },
  runs: {
    id: "runs",
    description: "Phase 3: Runs, multi-turn hydration, Composer, WS 2000-event flood, DnD queue, Web Push, Native, External Notify & Mobile drawers",
    run: runRunsPhase,
    needsBaseThreads: true,
    needsHydrationThreads: true,
    needsBaseBoard: true
  },
  mobile: {
    id: "mobile",
    description: "Phase 4: Mobile 360x780 & 390x844 Board/Inbox sticky --safe-bottom Q&A, deep link & draft submit",
    run: runMobilePhase,
    needsBaseThreads: false,
    needsHydrationThreads: false,
    needsBaseBoard: true
  },
  kanban: {
    id: "kanban",
    description: "Phase 4b: Slice 1b 3-view switcher, 4-col @dnd-kit Kanban, mobile pills, Recent Topics & keyboard navigation",
    run: runKanbanPhase,
    needsBaseThreads: false,
    needsHydrationThreads: false,
    needsBaseBoard: true
  },
  slice2: {
    id: "slice2",
    description: "Phase 4c: Slice 2 DAG lineage, waiting badges, Retry, cascade cancel, Cron wake, MG-7 runStatusRank & quick dispatch",
    run: runSlice2Phase,
    needsBaseThreads: false,
    needsHydrationThreads: false,
    needsBaseBoard: true
  },
  slice3: {
    id: "slice3",
    description: "Phase 4d: Slice 3 Run labels chips, ?label=k=v parity, structured result viewer & RESULT_SCHEMA_MISMATCH",
    run: runSlice3Phase,
    needsBaseThreads: false,
    needsHydrationThreads: false,
    needsBaseBoard: true
  },
  discord: {
    id: "discord",
    description: "Phase 4e: RFC-0002 Discord Bot registry, command sync, Bot-transport channel/route & signed interaction ack",
    run: runDiscordPhase,
    needsBaseThreads: false,
    needsHydrationThreads: false,
    needsBaseBoard: true
  },
  "client-scope": {
    id: "client-scope",
    description: "Phase 5: Client-scope Board + Runs + Slice 3 isolation (prefix-scoped & empty-prefix) with 0 403/console errors",
    run: runClientScopePhase,
    needsBaseThreads: false,
    needsHydrationThreads: false,
    needsBaseBoard: true
  },
  "access-auth": {
    id: "access-auth",
    description: "Phase 6: Zero-token Cloudflare Access cookie login verification & KeysDialog check",
    run: runAccessAuthPhase,
    needsBaseThreads: false,
    needsHydrationThreads: false,
    needsBaseBoard: true
  }
};

export function parsePhaseSpec(rawSpec) {
  const spec = (rawSpec ?? "all").trim();
  if (!spec || spec === "all") {
    return { mode: "all", phases: [...FULL_PHASES] };
  }
  const tokens = spec
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error("Empty --phase value; use --phase=all, --phase=smoke, or a comma-separated domain list");
  }
  const seen = new Set();
  const resolved = [];
  for (const raw of tokens) {
    if (raw === "all") {
      for (const p of FULL_PHASES) {
        if (!seen.has(p)) {
          seen.add(p);
          resolved.push(p);
        }
      }
      continue;
    }
    const canonical = PHASE_ALIASES[raw] ?? raw;
    if (!PHASE_REGISTRY[canonical]) {
      const valid = ["all", "smoke", ...FULL_PHASES].join(", ");
      throw new Error(`Unknown phase "${raw}". Valid phases: ${valid}`);
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      resolved.push(canonical);
    }
  }
  const mode =
    resolved.length === 1 && resolved[0] === "smoke"
      ? "smoke"
      : resolved.length === FULL_PHASES.length && FULL_PHASES.every((p, idx) => resolved[idx] === p)
        ? "all"
        : "custom";
  return { mode, phases: resolved };
}

export function parseCliArgs(argv) {
  let rawPhase = null;
  let help = false;
  let listPhases = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--list-phases") {
      listPhases = true;
    } else if (arg.startsWith("--phase=")) {
      rawPhase = arg.slice("--phase=".length);
    } else if (arg === "--phase") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --phase");
      }
      rawPhase = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg} (use --help for usage)`);
    }
  }

  if (help || listPhases) {
    return { help, listPhases, mode: null, phases: [] };
  }

  const parsed = parsePhaseSpec(rawPhase ?? "all");
  return { help: false, listPhases: false, ...parsed };
}

export function formatPhaseList() {
  const lines = [
    "  all           Run the full Phase 1–6 suite (default)",
    ...["smoke", ...FULL_PHASES].map(
      (id) => `  ${id.padEnd(13)} ${PHASE_REGISTRY[id].description}`
    )
  ];
  return lines.join("\n");
}

export function formatUsage() {
  return [
    "Usage: node evals/web/cdp-runtime-eval.mjs [--phase=<spec>] [--list-phases] [--help]",
    "",
    "Options:",
    "  --phase=<spec>   Phase preset or comma-separated list of domain phases (default: all)",
    "  --list-phases    List all available phases and exit",
    "  -h, --help       Show this help message and exit",
    "",
    "Phases:",
    formatPhaseList(),
    "",
    "Examples:",
    "  node evals/web/cdp-runtime-eval.mjs",
    "  node evals/web/cdp-runtime-eval.mjs --phase=smoke",
    "  node evals/web/cdp-runtime-eval.mjs --phase=board,inbox",
    "  node evals/web/cdp-runtime-eval.mjs --phase=discord"
  ].join("\n");
}
