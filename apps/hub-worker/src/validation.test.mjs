import assert from "node:assert/strict";
import test from "node:test";
import "../test/helpers/ts-loader.mjs";

const {
  parseApprovalCheckpointRequest,
  parseCreateRunRequest,
  parsePatchRunRequest,
  parseResolveRunRequest
} = await import("./domains/runs/schema.ts");
const {
  parseNodeWsFrame,
  parsePatchNodeRequest
} = await import("./domains/nodes/schema.ts");
const {
  parseAckNativeEventRequest,
  parseListNativeEventsQuery,
  parseNativeEventCreateRequest
} = await import("./domains/native-activity/schema.ts");
const {
  parseCreateNotifyChannelRequest,
  parseCreateNotifyRouteRequest,
  parseCreatePushSubscriptionRequest,
  parseIncludeRevokedQuery,
  parsePatchNotifyChannelRequest,
  parsePatchNotifyRouteRequest,
  parsePatchPushSubscriptionRequest,
  parseRedeliverRequest
} = await import("./domains/notifications/schema.ts");

test("parseCreateRunRequest and parsePatchRunRequest accept ultra and auto effort levels", () => {
  const created = parseCreateRunRequest({
    node_id: "macmini",
    workdir: "demo",
    agent: "codex",
    model: "gpt-5.6-sol",
    effort: "ultra",
    prompt: "Check repo"
  });
  assert.equal(created.effort, "ultra");

  const patched = parsePatchRunRequest({ effort: "auto" });
  assert.equal(patched.effort, "auto");

  assert.throws(
    () =>
      parseCreateRunRequest({
        node_id: "macmini",
        workdir: "demo",
        agent: "codex",
        effort: "turbo",
        prompt: "Check repo"
      }),
    /Unsupported effort 'turbo'/
  );
});

test("parseNodeWsFrame validates structured node.hello capabilities and rejects invalid model catalogs", () => {
  const hello = parseNodeWsFrame({
    type: "node.hello",
    conn_nonce: "nonce-12345678",
    version: "0.2.0",
    os: "darwin",
    arch: "arm64",
    max_concurrency: 4,
    capabilities: {
      agents: {
        agy: {
          enabled: true,
          available: true,
          default_model: "gemini-4-hydrogen",
          default_effort: "high",
          catalog_status: "ready",
          models: [
            {
              id: "gemini-4-hydrogen",
              label: "Gemini 4 Hydrogen",
              efforts: ["low", "medium", "high", "xhigh"],
              default_effort: "high"
            },
            {
              id: "gemini-pro-orchestrator",
              label: "Orchestrator (Carbon)",
              efforts: []
            }
          ]
        }
      },
      aliases: { carbon: "gemini-4-carbon-high" }
    },
    workspaces: []
  });
  assert.equal(hello.type, "node.hello");

  assert.throws(
    () =>
      parseNodeWsFrame({
        type: "node.hello",
        conn_nonce: "nonce-12345678",
        capabilities: {
          agents: {
            codex: {
              enabled: true,
              available: true,
              catalog_status: "ready",
              models: [
                {
                  id: "gpt-5.6-sol",
                  label: "GPT-5.6-Sol",
                  efforts: ["ultra", "invalid_tier"]
                }
              ]
            }
          }
        },
        workspaces: []
      }),
    /Invalid effort 'invalid_tier'/
  );

  assert.throws(
    () =>
      parseNodeWsFrame({
        type: "node.hello",
        conn_nonce: "nonce-12345678",
        capabilities: {
          agents: {
            codex: {
              models: [{ id: "gpt-5", label: "GPT-5" }]
            }
          }
        },
        workspaces: []
      }),
    /efforts must be an array/
  );
});

test("parseApprovalCheckpointRequest and parseResolveRunRequest validate payloads cleanly", () => {
  const cp = parseApprovalCheckpointRequest({
    lease_owner: "macmini:nonce-1234",
    remote_control_url: "https://ahub.bobocai.win/rc/abc",
    native_session_id: "conv_123",
    resolved_model: "gemini-4-carbon-high",
    resolved_effort: "high",
    summary: "Waiting for approval",
    output_md: "Partial markdown",
    duration_ms: 1200
  });
  assert.equal(cp.leaseOwner, "macmini:nonce-1234");
  assert.equal(cp.outputBytes, Buffer.byteLength("Partial markdown"));
  assert.throws(
    () => parseApprovalCheckpointRequest({ lease_owner: "", summary: "missing" }),
    /lease_owner/
  );

  assert.deepEqual(parseResolveRunRequest(undefined), {});
  assert.deepEqual(parseResolveRunRequest({ summary: "Approved remotely" }), {
    summary: "Approved remotely"
  });
  assert.throws(() => parseResolveRunRequest({ unknown: true }), /Unexpected field/);
});

test("parsePatchNodeRequest rejects retired default_notify_key_id and parseNativeEventCreateRequest validates native events", () => {
  assert.deepEqual(parsePatchNodeRequest({ display_name: "Mac Mini", max_concurrency: 4 }), {
    displayName: "Mac Mini",
    status: undefined,
    maxConcurrency: 4
  });
  assert.throws(
    () => parsePatchNodeRequest({ default_notify_key_id: "key_01ABCDEF1234" }),
    /Unexpected field 'default_notify_key_id'/
  );
  assert.throws(
    () => parsePatchNodeRequest({ default_notify_events: ["run_failed"] }),
    /Unexpected field 'default_notify_events'/
  );

  const ev = parseNativeEventCreateRequest({
    event_id: "claude:sess_1:Stop:abcdef123456",
    agent: "claude",
    event_kind: "interaction_needed",
    native_session_id: "sess_1",
    workdir: "~/workspace/demo",
    title: "Permission required",
    summary: "Claude needs confirmation",
    source: "claude-hook"
  });
  assert.equal(ev.agent, "claude");
  assert.equal(ev.eventKind, "interaction_needed");
  assert.throws(
    () => parseNativeEventCreateRequest({ event_id: "bad", agent: "claude", event_kind: "turn_summary", summary: "x" }),
    /event_id/
  );
  assert.throws(
    () =>
      parseNativeEventCreateRequest({
        event_id: "evt_valid_1234",
        agent: "claude",
        event_kind: "other",
        summary: "x"
      }),
    /event_kind/
  );

  const grokEv = parseNativeEventCreateRequest({
    event_id: "grok_1234567890abcdef",
    agent: "grok",
    event_kind: "turn_summary",
    native_session_id: "grok_sess_1",
    workdir: "~/workspace/demo",
    title: "Grok 会话总结",
    summary: "Finished Grok turn",
    source: "grok-hook"
  });
  assert.equal(grokEv.agent, "grok");
  assert.equal(grokEv.source, "grok-hook");

  const customRun = parseCreateRunRequest({
    node_id: "macmini",
    workdir: "demo",
    agent: "opencode-acp_1",
    prompt: "Dynamic agent format passes schema boundary; node allowlist enforces admission"
  });
  assert.equal(customRun.agent, "opencode-acp_1");

  for (const badAgent of ["OpenCode", "-leading-dash", "_leading_under", "bad/agent", "a".repeat(33)]) {
    assert.throws(
      () =>
        parseCreateRunRequest({
          node_id: "macmini",
          workdir: "demo",
          agent: badAgent,
          prompt: "Must fail syntax validation"
        }),
      /Invalid agent/
    );
    assert.throws(
      () =>
        parseNativeEventCreateRequest({
          event_id: "evt_valid_1234",
          agent: badAgent,
          event_kind: "turn_summary",
          summary: "Must fail syntax validation"
        }),
      /Invalid agent/
    );
  }

  const acpHello = parseNodeWsFrame({
    type: "node.hello",
    conn_nonce: "nonce-acp-123456",
    capabilities: {
      agents: {
        opencode: {
          enabled: true,
          available: true,
          protocol: "acp",
          default_model: "anthropic/claude-sonnet-4",
          catalog_status: "ready"
        }
      }
    },
    workspaces: []
  });
  assert.equal(acpHello.type, "node.hello");
  assert.equal(acpHello.capabilities.agents?.opencode?.protocol, "acp");

  assert.throws(
    () =>
      parseNodeWsFrame({
        type: "node.hello",
        conn_nonce: "nonce-acp-123456",
        capabilities: {
          agents: {
            OpenCode: { enabled: true, available: true }
          }
        },
        workspaces: []
      }),
    /Invalid agent name/
  );

  assert.throws(
    () =>
      parseNodeWsFrame({
        type: "node.hello",
        conn_nonce: "nonce-acp-123456",
        capabilities: {
          agents: {
            opencode: { enabled: true, available: true, protocol: "grpc" }
          }
        },
        workspaces: []
      }),
    /Unsupported protocol 'grpc'/
  );

  const progressEv = parseNativeEventCreateRequest({
    event_id: "cli:sess_1:progress:1234abcd",
    agent: "claude",
    event_kind: "progress",
    native_session_id: "sess_1",
    workdir: "~/workspace/demo",
    title: "Stage 1/3",
    summary: "Schema check passed",
    source: "cli"
  });
  assert.equal(progressEv.eventKind, "progress");
});

test("M3 admin query, ack, redeliver, and push-subscription parsers enforce contracts", () => {
  const q = parseListNativeEventsQuery(
    new URLSearchParams("node_id=macmini&agent=claude&event_kind=progress&notify_status=partial&unacked_only=true&limit=250&q=deploy")
  );
  assert.equal(q.nodeId, "macmini");
  assert.equal(q.agent, "claude");
  assert.equal(q.eventKind, "progress");
  assert.equal(q.notifyStatus, "partial");
  assert.equal(q.unackedOnly, true);
  assert.equal(q.limit, 100);
  assert.equal(q.q, "deploy");

  assert.throws(
    () => parseListNativeEventsQuery(new URLSearchParams("before_id=evt_01ABC")),
    /requires 'before_ts'/
  );
  assert.throws(
    () => parseListNativeEventsQuery(new URLSearchParams("unacked_only=maybe")),
    /unacked_only/
  );
  assert.throws(
    () => parseListNativeEventsQuery(new URLSearchParams("limit=abc")),
    /limit/
  );

  assert.deepEqual(parseAckNativeEventRequest(undefined), { scope: "single" });
  assert.deepEqual(parseAckNativeEventRequest({ scope: "session" }), { scope: "session" });
  assert.throws(() => parseAckNativeEventRequest({ scope: "all" }), /scope/);

  assert.deepEqual(parseRedeliverRequest(undefined), {});
  assert.deepEqual(parseRedeliverRequest({ delivery_id: "dlv_01ABCDEF" }), { deliveryId: "dlv_01ABCDEF" });
  assert.throws(() => parseRedeliverRequest({ delivery_id: "bad_id" }), /delivery_id/);

  assert.equal(parseIncludeRevokedQuery(new URLSearchParams("")), false);
  assert.equal(parseIncludeRevokedQuery(new URLSearchParams("include_revoked=true")), true);
  assert.throws(() => parseIncludeRevokedQuery(new URLSearchParams("include_revoked=1")), /include_revoked/);

  const validP256dh = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x11)]).toString("base64url");
  const validAuth = Buffer.alloc(16, 0x22).toString("base64url");
  const sub = parseCreatePushSubscriptionRequest(
    {
      label: "MacBook Chrome",
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/sub123",
        keys: { p256dh: validP256dh, auth: validAuth }
      },
      node_filter: ["macmini", "macmini", "mbp"]
    },
    false
  );
  assert.equal(sub.endpointHost, "fcm.googleapis.com");
  assert.deepEqual(sub.nodeFilter, ["macmini", "mbp"]);
  assert.deepEqual(sub.eventFilter, [
    "run_needs_approval",
    "run_failed",
    "native_interaction_needed",
    "board_question_opened"
  ]);

  assert.throws(
    () =>
      parseCreatePushSubscriptionRequest(
        {
          label: "Loopback Blocked",
          subscription: {
            endpoint: "http://127.0.0.1:8080/push",
            keys: { p256dh: validP256dh, auth: validAuth }
          }
        },
        false
      ),
    /https/
  );
  assert.throws(
    () =>
      parseCreatePushSubscriptionRequest(
        {
          label: "Bad Filter",
          subscription: {
            endpoint: "https://fcm.googleapis.com/fcm/send/sub123",
            keys: { p256dh: validP256dh, auth: validAuth }
          },
          event_filter: ["unknown_event"]
        },
        false
      ),
    /Invalid event filter key/
  );

  assert.throws(() => parsePatchPushSubscriptionRequest({}), /at least one field/);
  const patchedSub = parsePatchPushSubscriptionRequest({
    enabled: false,
    event_filter: ["native_interaction_needed", "native_progress"]
  });
  assert.equal(patchedSub.enabled, false);
  assert.deepEqual(patchedSub.eventFilter, ["native_interaction_needed", "native_progress"]);
});

test("parsePatchNodeRequest rejects retired default_notify_events and accepts valid node patch fields", () => {
  const validPatch = parsePatchNodeRequest({ display_name: "Node A", status: "draining" });
  assert.deepEqual(validPatch, {
    displayName: "Node A",
    status: "draining",
    maxConcurrency: undefined
  });

  assert.throws(
    () => parsePatchNodeRequest({ default_notify_events: [] }),
    /Unexpected field 'default_notify_events'/
  );
  assert.throws(
    () => parsePatchNodeRequest({ default_notify_events: "native_turn_summary" }),
    /Unexpected field 'default_notify_events'/
  );
});

test("channel and route parsers validate boundaries", () => {

  const barkAuto = parseCreateNotifyChannelRequest({
    kind: "bark",
    name: "My iPhone",
    server_url: "https://bark.example.com/sub/DEVKEY123/"
  });
  assert.equal(barkAuto.kind, "bark");
  assert.equal(barkAuto.normalized.secret.server_url, "https://bark.example.com/sub");
  assert.equal(barkAuto.normalized.secret.device_key, "DEVKEY123");
  assert.equal(barkAuto.normalized.targetHost, "bark.example.com");

  const discord = parseCreateNotifyChannelRequest({
    kind: "discord",
    name: "Ops Discord",
    webhook_url: "https://discord.com/api/webhooks/12345/abcdef",
    username: "ahub"
  });
  assert.equal(discord.kind, "discord");
  assert.equal(discord.normalized.targetHost, "discord.com");
  assert.equal(discord.normalized.discordUsername, "ahub");

  assert.throws(
    () =>
      parseCreateNotifyChannelRequest({
        kind: "discord",
        name: "Bad Discord",
        webhook_url: "https://discord.com/channels/123/456"
      }),
    /\/api\/webhooks\//
  );

  assert.throws(() => parsePatchNotifyChannelRequest({}), /at least one field/);
  assert.throws(
    () =>
      parsePatchNotifyChannelRequest({
        server_url: "https://bark.example.com",
        webhook_url: "https://discord.com/api/webhooks/1/2"
      }),
    /Cannot mix Bark fields and Discord fields/
  );

  const route = parseCreateNotifyRouteRequest({
    name: "macmini agent-hub",
    node_id: "macmini",
    project_match: "agent-hub/",
    channel_kind: "bark",
    channel_id: "chn_01ABCDEF"
  });
  assert.equal(route.projectMatch, "agent-hub");
  assert.equal(route.enabled, true);
  assert.deepEqual(route.eventFilter, [
    "run_needs_approval",
    "run_failed",
    "native_interaction_needed",
    "board_question_opened"
  ]);

  assert.throws(
    () =>
      parseCreateNotifyRouteRequest({
        channel_kind: "bot_webhook",
        channel_id: "chn_01WRONGPREFIX"
      }),
    /key_\*/
  );
  assert.throws(() => parsePatchNotifyRouteRequest({}), /at least one field/);
});

test("parseCreateRunRequest validates mute and explicit channel notify policies", () => {
  const muted = parseCreateRunRequest({
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "Silent task",
    notify: { target: "mute" }
  });
  assert.deepEqual(muted.notify, { target: "mute" });

  const explicit = parseCreateRunRequest({
    node_id: "macmini",
    workdir: "demo",
    agent: "agy",
    prompt: "Channel task",
    notify: { target: "channel", channel_id: "chn_01M8RRP93EBK02XYT5JTB7CM10", events: ["done"] }
  });
  assert.deepEqual(explicit.notify, {
    target: "channel",
    channel_id: "chn_01M8RRP93EBK02XYT5JTB7CM10",
    events: ["done"]
  });

  assert.throws(
    () =>
      parseCreateRunRequest({
        node_id: "macmini",
        workdir: "demo",
        agent: "agy",
        prompt: "Missing channel_id",
        notify: { target: "channel" }
      }),
    /notify\.channel_id must be a valid external channel ID/
  );

  assert.throws(
    () =>
      parseCreateRunRequest({
        node_id: "macmini",
        workdir: "demo",
        agent: "agy",
        prompt: "Channel id on none",
        notify: { target: "none", channel_id: "chn_01M8RRP93EBK02XYT5JTB7CM10" }
      }),
    /notify\.channel_id is only allowed when notify\.target is 'channel'/
  );
});
