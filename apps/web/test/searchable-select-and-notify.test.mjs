import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderClientHtml } from "./helpers/web-test-env.mjs";

const { filterSearchableOptions } = await import("../src/components/ui/searchable-select.tsx");
const { useFleetStore } = await import("../src/stores/fleet-store.ts");
const { useNativeActivityStore } = await import("../src/stores/native-activity-store.ts");
const { useTaskStore } = await import("../src/stores/task-store.ts");
const { useWorkbenchStore } = await import("../src/stores/workbench-store.ts");
const { ConversationPane } = await import("../src/components/workbench/ConversationPane.tsx");

test("filterSearchableOptions performs multi-token keyword matching and ranks exact/prefix/substring", () => {
  const options = [
    {
      value: "/Volumes/fanxiang/github/ClipSummary",
      label: "ClipSummary",
      description: "/Volumes/fanxiang/github/ClipSummary",
      keywords: "ClipSummary /Volumes/fanxiang/github/ClipSummary"
    },
    {
      value: "/Volumes/fanxiang/github/agent-hub",
      label: "agent-hub",
      description: "/Volumes/fanxiang/github/agent-hub",
      keywords: "agent-hub /Volumes/fanxiang/github/agent-hub"
    },
    {
      value: "/Volumes/fanxiang/github/agent-Choreography",
      label: "agent-Choreography",
      description: "/Volumes/fanxiang/github/agent-Choreography",
      keywords: "agent-Choreography /Volumes/fanxiang/github/agent-Choreography"
    },
    {
      value: "deepseek-v4.1-flash",
      label: "DeepSeek-V4.1-Flash (deepseek-v4.1-flash)",
      keywords: "DeepSeek-V4.1-Flash deepseek-v4.1-flash"
    }
  ];

  assert.equal(filterSearchableOptions(options, "").length, 4);
  assert.deepEqual(
    filterSearchableOptions(options, "AGENT").map((o) => o.label),
    ["agent-hub", "agent-Choreography"]
  );
  assert.deepEqual(
    filterSearchableOptions(options, "github agent-hub").map((o) => o.label),
    ["agent-hub"]
  );
  assert.deepEqual(
    filterSearchableOptions(options, "v4.1 flash").map((o) => o.value),
    ["deepseek-v4.1-flash"]
  );
  assert.deepEqual(filterSearchableOptions(options, "nonexistent-kw"), []);
});

test("ConversationPane renders scope-aware notify options and searchable workdir/model triggers", async () => {
  const ts = "2026-12-04T00:00:00.000Z";
  const node = {
    id: "macmini",
    display_name: "Mac mini",
    os: "darwin",
    arch: "arm64",
    version: "0.5.2",
    capabilities: {
      agents: {
        codebuddy: {
          enabled: true,
          available: true,
          protocol: "acp",
          catalog_status: "ready",
          default_model: "deepseek-v4.1-flash",
          models: [
            {
              id: "deepseek-v4.1-flash",
              label: "DeepSeek-V4.1-Flash",
              efforts: ["low", "high", "max"]
            }
          ]
        }
      }
    },
    workspaces: [
      { key: "agent-hub", path: "/Volumes/fanxiang/github/agent-hub" },
      { key: "ClipSummary", path: "/Volumes/fanxiang/github/ClipSummary" }
    ],
    status: "online",
    max_concurrency: 4,
    active_runs_count: 0,
    last_seen_at: ts,
    created_at: ts,
    updated_at: ts
  };

  useFleetStore.setState({ nodes: [node], selectedNodeId: "macmini" });
  useTaskStore.setState({ threads: [], runs: [], selectedThreadId: null, selectedRunId: null });
  useNativeActivityStore.setState({
    notifyChannels: [
      {
        id: "chn_01DISC",
        kind: "discord",
        discord_transport: "bot",
        discord_app_id: "1577291860244701186",
        discord_app_name: "ahub",
        name: "Discord #admin (Bot)",
        target_host: "discord.com",
        has_secret: true,
        enabled: true,
        failure_count: 0,
        last_sent_at: null,
        last_error_code: "",
        last_error_message: "",
        created_at: ts,
        updated_at: ts
      },
      {
        id: "chn_02DISABLED",
        kind: "bark",
        bark_group: "",
        bark_sound: "",
        has_auth_header: false,
        name: "Disabled Bark",
        target_host: "bark.example.com",
        has_secret: true,
        enabled: false,
        failure_count: 0,
        last_sent_at: null,
        last_error_code: "",
        last_error_message: "",
        created_at: ts,
        updated_at: ts
      }
    ]
  });

  // 1) Admin scope: shows 按路由规则, enabled channel, 不通知; never shows Bot Webhook/Grok trap
  useWorkbenchStore.setState({
    authScope: "admin",
    centerMode: "controlled",
    composer: {
      mode: "new",
      nodeId: "macmini",
      workdir: "/Volumes/fanxiang/github/agent-hub",
      agent: "codebuddy",
      model: "",
      effort: "",
      sandbox: true,
      notifyTarget: "channel",
      notifyChannelId: "chn_01DISC",
      boardTopicId: null,
      prompt: ""
    }
  });
  const adminHtml = await renderClientHtml(React.createElement(ConversationPane));
  assert.match(adminHtml, /id="composer-workdir"[^>]*role="combobox"/);
  assert.match(adminHtml, /id="composer-model"[^>]*role="combobox"/);
  assert.match(adminHtml, /通知渠道/);
  assert.match(adminHtml, /Discord · Discord #admin \(Bot\)/);
  assert.doesNotMatch(adminHtml, /Disabled Bark/);
  assert.doesNotMatch(adminHtml, /Bot Webhook/);

  // 2) Client scope: shows 按路由规则, 当前 Key Webhook, 不通知 (no admin channels)
  useWorkbenchStore.setState({
    authScope: "client",
    composer: {
      mode: "new",
      nodeId: "macmini",
      workdir: "/Volumes/fanxiang/github/agent-hub",
      agent: "codebuddy",
      model: "",
      effort: "",
      sandbox: true,
      notifyTarget: "webhook",
      notifyChannelId: "",
      boardTopicId: null,
      prompt: ""
    }
  });
  const clientHtml = await renderClientHtml(React.createElement(ConversationPane));
  assert.match(clientHtml, /当前 Key Webhook/);
  assert.doesNotMatch(clientHtml, /Discord #admin \(Bot\)/);
});
