import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderClientHtml } from "./helpers/web-test-env.mjs";

const utilsMod = await import("../src/lib/utils.ts");
const { useFleetStore } = await import("../src/stores/fleet-store.ts");
const { useTaskStore } = await import("../src/stores/task-store.ts");
const { ConversationPane } = await import("../src/components/workbench/ConversationPane.tsx");
const { FleetThreadsPane } = await import("../src/components/workbench/FleetThreadsPane.tsx");

const { formatTimestamp } = utilsMod;

test("formatTimestamp outputs deterministic local YYYY-MM-DD HH:mm:ss", () => {
  const sample = new Date(2026, 11, 2, 22, 48, 32);
  assert.equal(formatTimestamp(sample.toISOString()), "2026-12-02 22:48:32");

  const midnightSingleDigits = new Date(2026, 0, 5, 0, 4, 9);
  assert.equal(
    formatTimestamp(midnightSingleDigits.toISOString()),
    "2026-01-05 00:04:09",
    "midnight must zero-pad to 00:xx:xx (never 24:xx:xx) and pad single-digit date fields"
  );

  assert.equal(formatTimestamp(undefined), "--");
  assert.equal(formatTimestamp(null), "--");
  assert.equal(formatTimestamp(""), "--");
  assert.equal(formatTimestamp("not-a-timestamp"), "--");
});

test("legacy short timestamp helpers are retired from utils.ts", () => {
  assert.equal("formatShortTime" in utilsMod, false, "formatShortTime must be removed");
  assert.equal("formatShortDateTime" in utilsMod, false, "formatShortDateTime must be removed");
});

test("FleetThreadsPane and ConversationPane render full YYYY-MM-DD HH:mm:ss timestamps", async () => {
  const created = new Date(2026, 11, 2, 22, 48, 32).toISOString();
  const scheduled = new Date(2026, 11, 3, 9, 5, 7).toISOString();

  useFleetStore.setState({
    nodes: [
      {
        id: "macmini",
        display_name: "Mac mini",
        os: "darwin",
        arch: "arm64",
        version: "0.4.0",
        capabilities: { agents: { agy: { available: true, protocol: "cli" } } },
        workspaces: [{ key: "agent-hub", path: "~/workspace/agent-hub" }],
        status: "online",
        max_concurrency: 2,
        active_runs_count: 0,
        last_seen_at: created,
        created_at: created,
        updated_at: created
      }
    ],
    selectedNodeId: "macmini",
    selectedWorkdir: "~/workspace/agent-hub"
  });

  useTaskStore.setState({
    threads: [
      {
        id: "thr_ts_01",
        title: "完整时间验证会话",
        node_id: "macmini",
        workdir: "~/workspace/agent-hub",
        project_key: "agent-hub",
        agent: "agy",
        native_session_id: null,
        pinned: false,
        sort_order: 1,
        created_at: created,
        updated_at: created
      }
    ],
    runs: [
      {
        id: "run_ts_01",
        thread_id: "thr_ts_01",
        parent_run_id: null,
        root_run_id: "run_ts_01",
        depth: 0,
        node_id: "macmini",
        workdir: "~/workspace/agent-hub",
        agent: "agy",
        prompt: "verify full timestamp",
        model: null,
        effort: null,
        resolved_model: null,
        resolved_effort: null,
        sandbox: true,
        timeout_sec: 300,
        status: "waiting",
        blocked_reason: "SCHEDULED",
        scheduled_at: scheduled,
        depends_on_run_ids: [],
        plan_id: null,
        plan_key: null,
        board_topic_id: null,
        actor_profile: null,
        retry_of_run_id: null,
        labels: {},
        result: null,
        result_schema: null,
        priority: 0,
        lease_owner: null,
        lease_expires_at: null,
        native_session_id: null,
        remote_control_url: null,
        output_bytes: 0,
        output_preview: "",
        summary: "",
        error_code: null,
        error_message: null,
        notify_target: "none",
        notify_status: "none",
        duration_ms: 0,
        created_at: created,
        started_at: null,
        finished_at: null,
        updated_at: created
      }
    ],
    selectedThreadId: "thr_ts_01",
    selectedRunId: "run_ts_01",
    activeLabelFilters: [],
    eventsByRunId: {},
    fullOutputByRunId: {},
    fullOutputLoading: {}
  });

  const threadsHtml = await renderClientHtml(React.createElement(FleetThreadsPane));
  assert.match(threadsHtml, /2026-12-02 22:48:32/, "thread sidebar item must render full timestamp");

  const convHtml = await renderClientHtml(React.createElement(ConversationPane));
  assert.match(convHtml, /2026-12-02 22:48:32/, "run header must render full created_at timestamp");
  assert.match(convHtml, /2026-12-03 09:05:07/, "waiting scheduled_at must render full timestamp");
});
