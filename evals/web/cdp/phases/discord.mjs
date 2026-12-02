import { ensureWorkspaceMode } from "../client.mjs";
import {
  apiJson,
  createDiscordSigningKey,
  execD1,
  postSignedDiscordInteraction,
  sleep,
  waitUntil as baseWaitUntil
} from "../helpers.mjs";

// Phase 4e: RFC-0002 Slice A–D — Discord Bot registry in API Keys, Bot-transport Discord channel + route,
// interactive card delivery to mock Discord REST, signed button interaction & M1 cross-entry async card sync.
export async function runDiscordPhase(ctx) {
  const { cdpClient, hubUrl, adminToken, macKey, d1Dir, wsAlpha, mockDiscordServer } = ctx;

  const waitUntil = (label, probe, tries = 40, intervalMs = 150) =>
    baseWaitUntil(`Phase 4e ${label}`, probe, tries, intervalMs);

  await cdpClient.setViewport(1440, 900, false);

  // Placeholder IDs and secrets only (RFC-0002 §8); the Ed25519 key pairs are generated per run.
  const adminAppId = "100000000000000101";
  const clientAppId = "100000000000000102";
  const operatorUserId = "100000000000000201";
  const adminChannelId = "100000000000000301";
  const clientChannelId = "100000000000000302";
  const adminBotToken = "cdp-eval-discord-bot-token-admin-0001";
  const clientBotToken = "cdp-eval-discord-bot-token-client-0002";
  const adminSigner = await createDiscordSigningKey();
  const clientSigner = await createDiscordSigningKey();
  const strangerSigner = await createDiscordSigningKey();
  mockDiscordServer.registerApp({
    id: adminAppId,
    token: adminBotToken,
    verifyKey: adminSigner.publicHex,
    name: "CDP Eval Admin Bot"
  });
  mockDiscordServer.registerApp({
    id: clientAppId,
    token: clientBotToken,
    verifyKey: clientSigner.publicHex,
    name: "CDP Eval Client Bot"
  });

  const ownerKey = await apiJson(hubUrl, adminToken, "/api/v1/keys", {
    method: "POST",
    body: JSON.stringify({ name: "discord-owner", scope: "admin" })
  });
  const discordClientKey = await apiJson(hubUrl, adminToken, "/api/v1/keys", {
    method: "POST",
    body: JSON.stringify({ name: "discord-client-eval", scope: "client", allowed_nodes: ["macmini"] })
  });

  // 1) Register the admin Bot through「API Keys -> 添加 Discord Bot」
  await cdpClient.clickSelector('[data-testid="open-keys-btn"]');
  await waitUntil("keys dialog add-discord-bot button", async () => ({
    ok: await cdpClient.evalJS(
      `Boolean(document.querySelector('[data-testid="add-discord-bot-${ownerKey.key.id}"]'))`
    )
  }));
  const nodeKeyHasDiscordBtn = await cdpClient.evalJS(
    `Boolean(document.querySelector('[data-testid="add-discord-bot-${macKey.key.id}"]'))`
  );
  if (nodeKeyHasDiscordBtn) {
    throw new Error("Phase 4e: node-scope key must not offer「添加 Discord Bot」");
  }
  await cdpClient.clickSelector(`[data-testid="add-discord-bot-${ownerKey.key.id}"]`);
  await waitUntil("discord app form", async () => ({
    ok: await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="discord-app-form"]'))`)
  }));
  await cdpClient.fillInput('[data-testid="discord-app-id-input"]', adminAppId);
  await cdpClient.fillInput('[data-testid="discord-public-key-input"]', adminSigner.publicHex);
  await cdpClient.fillInput('[data-testid="discord-bot-token-input"]', adminBotToken);
  await cdpClient.fillInput('[data-testid="discord-allowed-users-input"]', operatorUserId);
  await cdpClient.clickSelector('[data-testid="discord-app-submit-btn"]');
  await waitUntil(
    "admin bot row render",
    async () => {
      const dom = await cdpClient.evalJS(`({
        hasRow: Boolean(document.querySelector('[data-testid="discord-app-row-${adminAppId}"]')),
        formOpen: Boolean(document.querySelector('[data-testid="discord-app-form"]')),
        formError: document.querySelector('[data-testid="discord-app-form-error"]')?.textContent ?? ""
      })`);
      return { ok: dom.hasRow && !dom.formOpen, ...dom };
    },
    50
  );

  const appsApiRaw = JSON.stringify(await apiJson(hubUrl, adminToken, "/api/v1/discord/apps"));
  const adminAppApi = JSON.parse(appsApiRaw).apps.find((a) => a.application_id === adminAppId);
  const expectedInteractionsUrl = `${hubUrl}/api/v1/discord/interactions/${adminAppId}`;
  if (
    !adminAppApi ||
    adminAppApi.key_id !== ownerKey.key.id ||
    adminAppApi.key_scope !== "admin" ||
    adminAppApi.name !== "CDP Eval Admin Bot" ||
    adminAppApi.valid !== true ||
    adminAppApi.interactions_url !== expectedInteractionsUrl ||
    JSON.stringify(adminAppApi.allowed_user_ids) !== JSON.stringify([operatorUserId])
  ) {
    throw new Error(`Phase 4e GET /api/v1/discord/apps parity failed: ${appsApiRaw}`);
  }
  if (appsApiRaw.includes(adminBotToken) || appsApiRaw.includes(adminSigner.publicHex)) {
    throw new Error("Phase 4e GET /api/v1/discord/apps leaked the Bot Token or Public Key");
  }
  const meCalls = mockDiscordServer.requests.filter(
    (r) => r.method === "GET" && r.path === "/applications/@me" && r.auth === `Bot ${adminBotToken}`
  );
  if (meCalls.length !== 1) {
    throw new Error(`Phase 4e expected exactly 1 GET /applications/@me registration check, got ${meCalls.length}`);
  }

  const adminRowDom = await cdpClient.evalJS(`({
    text: document.querySelector('[data-testid="discord-app-row-${adminAppId}"]')?.textContent ?? "",
    valid: document.querySelector('[data-testid="discord-app-row-${adminAppId}"]')?.getAttribute("data-app-valid"),
    url: document.querySelector('[data-testid="discord-app-url-${adminAppId}"]')?.textContent ?? ""
  })`);
  if (
    adminRowDom.valid !== "true" ||
    adminRowDom.url !== expectedInteractionsUrl ||
    !adminRowDom.text.includes("CDP Eval Admin Bot") ||
    !adminRowDom.text.includes("discord-owner · admin") ||
    !adminRowDom.text.includes("/ahub") ||
    !adminRowDom.text.includes("白名单 1 人")
  ) {
    throw new Error(`Phase 4e admin bot row UI check failed: ${JSON.stringify(adminRowDom)}`);
  }

  // Copy the interactions URL and read it back from the clipboard
  // Browser.grantPermissions replaces the origin's grants, so keep the notifications grant from setup.
  await cdpClient.send("Browser.grantPermissions", {
    origin: hubUrl,
    permissions: ["notifications", "clipboardReadWrite", "clipboardSanitizedWrite"]
  });
  await cdpClient.clickSelector(`[data-testid="copy-discord-url-${adminAppId}"]`);
  await waitUntil("copy interactions url", async () => {
    const label = await cdpClient.evalJS(
      `document.querySelector('[data-testid="copy-discord-url-${adminAppId}"]')?.textContent ?? ""`
    );
    const clip = await cdpClient.evalJS(`navigator.clipboard.readText().catch((e) => "ERR:" + e.name)`);
    return { ok: label.includes("已复制") && clip === expectedInteractionsUrl, label, clip };
  });

  // Sync commands -> mock PUT /applications/:id/commands (guild-only contexts)
  await cdpClient.clickSelector(`[data-testid="sync-discord-commands-${adminAppId}"]`);
  await waitUntil("sync commands result", async () => {
    const text = await cdpClient.evalJS(
      `document.querySelector('[data-testid="discord-sync-result-${adminAppId}"]')?.textContent ?? ""`
    );
    return { ok: text === "已同步 1 条命令", text };
  });
  const syncReq = mockDiscordServer.requests.find(
    (r) => r.method === "PUT" && r.path === `/applications/${adminAppId}/commands`
  );
  const syncedCmd = Array.isArray(syncReq?.body) ? syncReq.body[0] : null;
  if (
    !syncReq ||
    syncReq.auth !== `Bot ${adminBotToken}` ||
    syncReq.body.length !== 1 ||
    syncedCmd?.name !== "ahub" ||
    JSON.stringify(syncedCmd?.integration_types) !== "[0]" ||
    JSON.stringify(syncedCmd?.contexts) !== "[0]"
  ) {
    throw new Error(`Phase 4e command sync request mismatch: ${JSON.stringify(syncReq)}`);
  }

  // The client-scope Bot is registered through the API; it only feeds the routes permission hint.
  await apiJson(hubUrl, adminToken, "/api/v1/discord/apps", {
    method: "POST",
    body: JSON.stringify({
      application_id: clientAppId,
      public_key: clientSigner.publicHex,
      bot_token: clientBotToken,
      key_id: discordClientKey.key.id,
      allowed_user_ids: [operatorUserId]
    })
  });

  const keysDomLeak = await cdpClient.evalJS(`
    (() => {
      const secrets = [${JSON.stringify(adminBotToken)}, ${JSON.stringify(clientBotToken)}, ${JSON.stringify(adminSigner.publicHex)}];
      const html = document.body.innerHTML;
      const inputVals = Array.from(document.querySelectorAll("input, textarea")).map((el) => el.value || "").join("\\n");
      return secrets.filter((s) => html.includes(s) || inputVals.includes(s));
    })()
  `);
  if (keysDomLeak.length > 0) {
    throw new Error(`Phase 4e KeysDialog DOM leaked Discord secrets: ${JSON.stringify(keysDomLeak)}`);
  }
  await cdpClient.clickSelector('[data-testid="keys-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();

  // 2) Create two Bot-transport Discord channels through「外部渠道」
  await cdpClient.clickSelector('[data-testid="open-browser-notify-btn"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="notify-tab-channels"]');
  await waitUntil("external channels panel", async () => ({
    ok: await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="external-channels-panel"]'))`)
  }));

  async function createBotChannelViaUi(channelName, appId, channelId) {
    await cdpClient.clickSelector('[data-testid="channel-kind-discord"]');
    await cdpClient.nextFrame();
    await cdpClient.clickSelector('[data-testid="channel-discord-transport-bot"]');
    await waitUntil("bot select mounted", async () => ({
      ok: await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="channel-discord-bot-select"]'))`)
    }));
    await cdpClient.fillInput('[data-testid="channel-name-input"]', channelName);
    await cdpClient.clickSelector('[data-testid="channel-discord-bot-select"]');
    await cdpClient.nextFrame();
    await cdpClient.clickSelector(`[data-testid="channel-discord-bot-option-${appId}"]`);
    await cdpClient.nextFrame();
    await cdpClient.fillInput('[data-testid="channel-discord-channel-id-input"]', channelId);
    await cdpClient.clickSelector('[data-testid="channel-submit-btn"]');
    const found = await waitUntil(`bot channel ${channelName}`, async () => {
      const ch = (await apiJson(hubUrl, adminToken, "/api/v1/notify-channels")).channels.find(
        (c) => c.name === channelName
      );
      const rendered = ch
        ? await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="notify-channel-row-${ch.id}"]'))`)
        : false;
      return { ok: Boolean(ch && rendered), ch };
    });
    return found.ch;
  }

  const adminBotChannel = await createBotChannelViaUi("CDP Discord Bot Card", adminAppId, adminChannelId);
  const clientBotChannel = await createBotChannelViaUi("CDP Discord Client Bot Card", clientAppId, clientChannelId);
  if (
    adminBotChannel.kind !== "discord" ||
    adminBotChannel.discord_transport !== "bot" ||
    adminBotChannel.discord_app_id !== adminAppId ||
    adminBotChannel.discord_app_name !== "CDP Eval Admin Bot" ||
    clientBotChannel.discord_app_id !== clientAppId
  ) {
    throw new Error(
      `Phase 4e bot channel API parity failed: admin=${JSON.stringify(adminBotChannel)} client=${JSON.stringify(clientBotChannel)}`
    );
  }
  const adminChannelRow = await cdpClient.evalJS(`({
    transport: document.querySelector('[data-testid="notify-channel-row-${adminBotChannel.id}"]')?.getAttribute("data-discord-transport"),
    valid: document.querySelector('[data-testid="notify-channel-row-${adminBotChannel.id}"]')?.getAttribute("data-channel-valid"),
    badge: document.querySelector('[data-testid="channel-transport-badge-${adminBotChannel.id}"]')?.textContent ?? "",
    invalidBadge: Boolean(document.querySelector('[data-testid="channel-invalid-badge-${adminBotChannel.id}"]'))
  })`);
  if (
    adminChannelRow.transport !== "bot" ||
    adminChannelRow.valid !== "true" ||
    adminChannelRow.badge !== "Bot: CDP Eval Admin Bot" ||
    adminChannelRow.invalidBadge
  ) {
    throw new Error(`Phase 4e bot channel row UI check failed: ${JSON.stringify(adminChannelRow)}`);
  }
  const channelsDiscordRaw = JSON.stringify(await apiJson(hubUrl, adminToken, "/api/v1/notify-channels"));
  if (channelsDiscordRaw.includes(adminBotToken) || channelsDiscordRaw.includes(adminChannelId)) {
    throw new Error("Phase 4e GET /api/v1/notify-channels leaked a Bot Token or encrypted channel ID");
  }

  // 3) Routes: the client Bot target shows the admin-only action hint; create the admin Bot route
  await cdpClient.clickSelector('[data-testid="notify-tab-routes"]');
  await waitUntil("notify routes panel", async () => ({
    ok: await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="notify-routes-panel"]'))`)
  }));
  await cdpClient.clickSelector('[data-testid="route-node-select"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-node-option-macmini"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-project-chip-repo-alpha"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="route-target-select"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="route-target-option-discord-${clientBotChannel.id}"]`);
  await waitUntil("client bot permission hint", async () => {
    const text = await cdpClient.evalJS(
      `document.querySelector('[data-testid="route-bot-permission-hint"]')?.textContent ?? ""`
    );
    return { ok: text === "目标 Bot 的 Key 无权执行此类动作，卡片将只包含查看链接", text };
  });
  await cdpClient.clickSelector('[data-testid="route-target-select"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="route-target-option-discord-${adminBotChannel.id}"]`);
  await waitUntil("admin bot hint hidden", async () => ({
    ok: await cdpClient.evalJS(`!document.querySelector('[data-testid="route-bot-permission-hint"]')`)
  }));
  await cdpClient.fillInput('[data-testid="route-name-input"]', "Alpha Discord Bot Rule");
  await cdpClient.clickSelector('[data-testid="route-submit-btn"]');
  const botRoute = (
    await waitUntil("bot route render", async () => {
      const route = (await apiJson(hubUrl, adminToken, "/api/v1/notify-routes")).routes.find(
        (r) => r.channel_id === adminBotChannel.id
      );
      const valid = route
        ? await cdpClient.evalJS(
            `document.querySelector('[data-testid="notify-route-row-${route.id}"]')?.getAttribute("data-channel-valid")`
          )
        : null;
      return { ok: Boolean(route && route.channel_valid && valid === "true"), route };
    })
  ).route;
  if (!botRoute.event_filter.includes("native_interaction_needed") || botRoute.node_id !== "macmini") {
    throw new Error(`Phase 4e bot route parity failed: ${JSON.stringify(botRoute)}`);
  }
  await cdpClient.clickSelector('[data-testid="browser-notify-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();

  // 4) Matching native interaction_needed -> interactive card with an ack button on the admin Bot channel
  const cardEventRes = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
    method: "POST",
    body: JSON.stringify({
      event_id: "cdp-native-discord-bot-card",
      agent: "claude",
      event_kind: "interaction_needed",
      native_session_id: "sess_cdp_discord_bot",
      workdir: wsAlpha,
      title: "Discord 卡片待确认",
      summary: "命中 (macmini, repo-alpha) 规则，经 Discord Bot 发送带按钮的交互卡片。",
      source: "hook:Notification"
    })
  });
  const cardEventId = cardEventRes.event.id;
  const ackCustomId = `ahub:v1:ack:${cardEventId}`;
  const cardReq = (
    await waitUntil(
      "bot card delivery",
      async () => {
        const req = mockDiscordServer.requests.find(
          (r) =>
            r.method === "POST" &&
            r.path === `/channels/${adminChannelId}/messages` &&
            JSON.stringify(r.body?.components ?? []).includes(ackCustomId)
        );
        return { ok: Boolean(req), req, seen: mockDiscordServer.requests.map((r) => `${r.method} ${r.path}`) };
      },
      60,
      200
    )
  ).req;
  const ackButton = (cardReq.body.components ?? [])
    .flatMap((row) => row.components ?? [])
    .find((c) => c.custom_id === ackCustomId);
  if (
    cardReq.auth !== `Bot ${adminBotToken}` ||
    !ackButton ||
    ackButton.type !== 2 ||
    JSON.stringify(cardReq.body.allowed_mentions?.parse) !== "[]" ||
    !Array.isArray(cardReq.body.embeds) ||
    cardReq.body.embeds.length !== 1
  ) {
    throw new Error(`Phase 4e bot card structure mismatch: ${JSON.stringify(cardReq)}`);
  }
  const cardDelivery = (
    await waitUntil("bot card delivery ledger", async () => {
      const detail = await apiJson(hubUrl, adminToken, `/api/v1/native-events/${cardEventId}`);
      const dlv = detail.deliveries.find((d) => d.channel_kind === "discord" && d.channel_id === adminBotChannel.id);
      return { ok: dlv?.status === "sent", dlv, raw: detail };
    })
  ).raw;
  if (JSON.stringify(cardDelivery).includes(cardReq.messageId)) {
    throw new Error("Phase 4e external_message_id must not appear in API output");
  }
  const externalMessageId = execD1(
    d1Dir,
    `SELECT external_message_id FROM notification_deliveries WHERE source_id = '${cardEventId}' AND channel_id = '${adminBotChannel.id}';`
  );
  if (!externalMessageId.includes(cardReq.messageId)) {
    throw new Error(
      `Phase 4e expected external_message_id=${cardReq.messageId} in D1, got ${JSON.stringify(externalMessageId)}`
    );
  }

  // 5) Signed button click against the real local Worker: forged key -> 401, valid signature -> type 6 + ack
  const clickInteraction = {
    id: "100000000000000401",
    application_id: adminAppId,
    type: 3,
    token: "cdp-eval-interaction-token-0001",
    member: { user: { id: operatorUserId } },
    data: { custom_id: ackCustomId, component_type: 2 },
    message: { id: cardReq.messageId, embeds: cardReq.body.embeds, components: cardReq.body.components }
  };
  const forged = await postSignedDiscordInteraction(hubUrl, adminAppId, strangerSigner.privateKey, clickInteraction);
  if (forged.status !== 401 || forged.json?.error?.code !== "DISCORD_SIGNATURE_INVALID") {
    throw new Error(`Phase 4e forged interaction must return 401, got ${JSON.stringify(forged)}`);
  }
  const preClickAck = (await apiJson(hubUrl, adminToken, `/api/v1/native-events/${cardEventId}`)).event.ack_at;
  if (preClickAck) {
    throw new Error("Phase 4e forged interaction must not ack the native event");
  }
  const clicked = await postSignedDiscordInteraction(hubUrl, adminAppId, adminSigner.privateKey, clickInteraction);
  if (clicked.status !== 200 || clicked.json?.type !== 6) {
    throw new Error(`Phase 4e signed ack click must return deferred update type 6, got ${JSON.stringify(clicked)}`);
  }
  await waitUntil("ack in D1 + UI", async () => {
    const d1Ack = execD1(d1Dir, `SELECT ack_at FROM native_events WHERE id = '${cardEventId}';`);
    const uiAck = await cdpClient.evalJS(
      `window.__AHUB_EVAL__.getState().nativeEvents.find((e) => e.id === ${JSON.stringify(cardEventId)})?.ack_at ?? null`
    );
    const apiAck = (await apiJson(hubUrl, adminToken, `/api/v1/native-events/${cardEventId}`)).event.ack_at;
    return { ok: Boolean(apiAck && uiAck && d1Ack.includes(apiAck)), d1Ack, uiAck, apiAck };
  });
  const settledEdit = (
    await waitUntil("settled card PATCH", async () => {
      const req = mockDiscordServer.requests.find(
        (r) =>
          r.method === "PATCH" &&
          r.path === `/webhooks/${adminAppId}/${clickInteraction.token}/messages/@original`
      );
      return { ok: Boolean(req), req };
    })
  ).req;
  if (
    settledEdit.body?.content !== "已标记处理" ||
    JSON.stringify(settledEdit.body?.components ?? []).includes("ahub:v1:")
  ) {
    throw new Error(`Phase 4e settled card must drop action buttons: ${JSON.stringify(settledEdit)}`);
  }

  await ensureWorkspaceMode(cdpClient, "runs");
  await cdpClient.clickSelector('[data-testid="fleet-tab-native"]');
  await cdpClient.nextFrame();
  await waitUntil("native session item", async () => ({
    ok: await cdpClient.evalJS(
      `Boolean(document.querySelector('[data-testid="native-session-item-macmini:claude:sess_cdp_discord_bot"]'))`
    )
  }));
  await cdpClient.clickSelector('[data-testid="native-session-item-macmini:claude:sess_cdp_discord_bot"]');
  await waitUntil("native event row acked", async () => {
    const state = await cdpClient.evalJS(
      `document.querySelector('[data-testid="native-event-row-${cardEventId}"]')?.getAttribute("data-attention-state") ?? ""`
    );
    return { ok: state === "acked", state };
  });
  const lastUsed = (await apiJson(hubUrl, adminToken, "/api/v1/discord/apps")).apps.find(
    (a) => a.application_id === adminAppId
  )?.last_used_at;
  if (!lastUsed) {
    throw new Error("Phase 4e expected admin Bot last_used_at to be set after the signed click");
  }

  // 5b) RFC-0002 Slice D (Wave 2 M1): settle a sent Bot card from Web UI -> async NOTIFY_QUEUE
  //     PATCH /channels/<id>/messages/<external_message_id> drops action buttons & preserves Link button
  const m1EventRes = await apiJson(hubUrl, macKey.token, "/api/v1/nodes/macmini/native-events", {
    method: "POST",
    body: JSON.stringify({
      event_id: "cdp-native-discord-m1-card-sync",
      agent: "claude",
      event_kind: "interaction_needed",
      native_session_id: "sess_cdp_discord_m1",
      workdir: wsAlpha,
      title: "M1 跨入口卡片刷新验证",
      summary: "在 Web 控制台确认处理后，异步回刷 Discord 原卡片移除动作按钮并保留深链。",
      source: "hook:Notification"
    })
  });
  const m1EventId = m1EventRes.event.id;
  const m1AckCustomId = `ahub:v1:ack:${m1EventId}`;
  const m1CardReq = (
    await waitUntil(
      "M1 bot card delivery",
      async () => {
        const req = mockDiscordServer.requests.find(
          (r) =>
            r.method === "POST" &&
            r.path === `/channels/${adminChannelId}/messages` &&
            JSON.stringify(r.body?.components ?? []).includes(m1AckCustomId)
        );
        return { ok: Boolean(req), req };
      },
      60,
      200
    )
  ).req;
  const m1DlvApi = (
    await waitUntil("M1 bot card delivery ledger", async () => {
      const detail = await apiJson(hubUrl, adminToken, `/api/v1/native-events/${m1EventId}`);
      const dlv = detail.deliveries.find((d) => d.channel_kind === "discord" && d.channel_id === adminBotChannel.id);
      return { ok: dlv?.status === "sent", dlv, raw: detail };
    })
  ).raw;
  if (JSON.stringify(m1DlvApi).includes(m1CardReq.messageId) || JSON.stringify(m1DlvApi).includes("external_message_id")) {
    throw new Error("Phase 4e M1: external_message_id must not appear in REST response");
  }
  const m1ExtId = execD1(
    d1Dir,
    `SELECT external_message_id FROM notification_deliveries WHERE source_id = '${m1EventId}' AND channel_id = '${adminBotChannel.id}';`
  );
  if (!m1ExtId.includes(m1CardReq.messageId)) {
    throw new Error(`Phase 4e M1: expected external_message_id=${m1CardReq.messageId} in D1, got ${JSON.stringify(m1ExtId)}`);
  }

  // Acknowledge from Web UI -> triggers NOTIFY_QUEUE discord_card_sync PATCH
  await waitUntil("M1 native session item", async () => ({
    ok: await cdpClient.evalJS(
      `Boolean(document.querySelector('[data-testid="native-session-item-macmini:claude:sess_cdp_discord_m1"]'))`
    )
  }));
  await cdpClient.clickSelector('[data-testid="native-session-item-macmini:claude:sess_cdp_discord_m1"]');
  await waitUntil("M1 ack button", async () => ({
    ok: await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="ack-native-event-${m1EventId}"]'))`)
  }));
  await cdpClient.clickSelector(`[data-testid="ack-native-event-${m1EventId}"]`);
  await waitUntil("M1 native event row acked", async () => {
    const state = await cdpClient.evalJS(
      `document.querySelector('[data-testid="native-event-row-${m1EventId}"]')?.getAttribute("data-attention-state") ?? ""`
    );
    return { ok: state === "acked", state };
  });

  const m1PatchPath = `/channels/${adminChannelId}/messages/${m1CardReq.messageId}`;
  const m1PatchReq = (
    await waitUntil(
      "M1 cross-entry card PATCH",
      async () => {
        const req = mockDiscordServer.requests.find(
          (r) => r.method === "PATCH" && r.path === m1PatchPath
        );
        return {
          ok: Boolean(req),
          req,
          seen: mockDiscordServer.requests.filter((r) => r.method === "PATCH").map((r) => `${r.method} ${r.path}`)
        };
      },
      60,
      200
    )
  ).req;
  const m1Buttons = (m1PatchReq.body?.components ?? []).flatMap((row) => row.components ?? []);
  const m1ActionButtons = m1Buttons.filter((btn) => Boolean(btn.custom_id) || btn.style !== 5);
  const m1LinkButtons = m1Buttons.filter(
    (btn) => btn.type === 2 && btn.style === 5 && typeof btn.url === "string" && btn.url.includes(m1EventId)
  );
  if (
    m1PatchReq.auth !== `Bot ${adminBotToken}` ||
    JSON.stringify(m1PatchReq.body?.allowed_mentions?.parse) !== "[]" ||
    !Array.isArray(m1PatchReq.body?.embeds) ||
    m1PatchReq.body.embeds.length !== 1 ||
    !String(m1PatchReq.body.embeds[0]?.title ?? "").includes("已处理") ||
    m1ActionButtons.length !== 0 ||
    JSON.stringify(m1PatchReq.body?.components ?? []).includes("ahub:v1:") ||
    m1LinkButtons.length !== 1
  ) {
    throw new Error(`Phase 4e M1 settled card PATCH mismatch: ${JSON.stringify(m1PatchReq)}`);
  }

  // 6) Cleanup: delete the admin Bot through the UI -> its channel turns invalid; then drop the rest
  await cdpClient.clickSelector('[data-testid="open-keys-btn"]');
  await waitUntil("keys dialog bot row", async () => ({
    ok: await cdpClient.evalJS(`Boolean(document.querySelector('[data-testid="delete-discord-app-${adminAppId}"]'))`)
  }));
  await cdpClient.clickSelector(`[data-testid="delete-discord-app-${adminAppId}"]`);
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="confirm-delete-discord-app-${adminAppId}"]`);
  await waitUntil("bot deleted notice", async () => {
    const dom = await cdpClient.evalJS(`({
      gone: !document.querySelector('[data-testid="discord-app-row-${adminAppId}"]'),
      notice: document.querySelector('[data-testid="discord-apps-notice"]')?.textContent ?? ""
    })`);
    return { ok: dom.gone && dom.notice.includes("1 个 Discord 渠道转为失效"), ...dom };
  });
  await cdpClient.clickSelector('[data-testid="keys-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();

  await cdpClient.clickSelector('[data-testid="open-browser-notify-btn"]');
  await cdpClient.nextFrame();
  await cdpClient.clickSelector('[data-testid="notify-tab-channels"]');
  await waitUntil("deleted bot channel invalid", async () => {
    const dom = await cdpClient.evalJS(`({
      valid: document.querySelector('[data-testid="notify-channel-row-${adminBotChannel.id}"]')?.getAttribute("data-channel-valid"),
      invalidBadge: Boolean(document.querySelector('[data-testid="channel-invalid-badge-${adminBotChannel.id}"]'))
    })`);
    return { ok: dom.valid === "false" && dom.invalidBadge, ...dom };
  });
  await cdpClient.clickSelector(`[data-testid="delete-channel-${adminBotChannel.id}"]`);
  await cdpClient.nextFrame();
  await cdpClient.clickSelector(`[data-testid="delete-channel-${clientBotChannel.id}"]`);
  await cdpClient.clickSelector('[data-testid="browser-notify-dialog"] button[aria-label="关闭"]');
  await cdpClient.nextFrame();
  await apiJson(hubUrl, adminToken, `/api/v1/discord/apps/${clientAppId}`, { method: "DELETE" });
  await apiJson(hubUrl, adminToken, `/api/v1/keys/${ownerKey.key.id}`, { method: "DELETE" });
  await apiJson(hubUrl, adminToken, `/api/v1/keys/${discordClientKey.key.id}`, { method: "DELETE" });
  await waitUntil("discord cleanup", async () => {
    const chAfter = (await apiJson(hubUrl, adminToken, "/api/v1/notify-channels")).channels;
    const rtAfter = (await apiJson(hubUrl, adminToken, "/api/v1/notify-routes")).routes;
    const appsAfter = (await apiJson(hubUrl, adminToken, "/api/v1/discord/apps")).apps;
    return {
      ok: chAfter.length === 0 && rtAfter.length === 0 && appsAfter.length === 0,
      channels: chAfter.length,
      routes: rtAfter.length,
      apps: appsAfter.length
    };
  });
  await cdpClient.clickSelector('[data-testid="fleet-tab-threads"]');
  await cdpClient.nextFrame();
}
