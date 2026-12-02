import crypto from "node:crypto";
import http from "node:http";
import { concatBytes, fromBase64Url, getFreePort, toBase64Url } from "./helpers.mjs";

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.webcrypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.webcrypto.subtle.sign("HMAC", key, dataBytes));
}

export async function decryptAes128GcmFrame(frame, uaKeyPair, authBytes) {
  if (frame.length <= 86) {
    throw new Error(`Push frame too short: ${frame.length}`);
  }
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const salt = frame.slice(0, 16);
  const asPublicRaw = frame.slice(21, 86);
  const ciphertext = frame.slice(86);

  const uaPublicRaw = new Uint8Array(
    await crypto.webcrypto.subtle.exportKey("raw", uaKeyPair.publicKey)
  );
  const asPublicKey = await crypto.webcrypto.subtle.importKey(
    "raw",
    asPublicRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const ecdhSecret = new Uint8Array(
    await crypto.webcrypto.subtle.deriveBits(
      { name: "ECDH", public: asPublicKey },
      uaKeyPair.privateKey,
      256
    )
  );
  const prkKey = await hmacSha256(authBytes, ecdhSecret);
  const ikm = await hmacSha256(
    prkKey,
    concatBytes(encoder.encode("WebPush: info\0"), uaPublicRaw, asPublicRaw, new Uint8Array([0x01]))
  );
  const prk = await hmacSha256(salt, ikm);
  const cek = (
    await hmacSha256(
      prk,
      concatBytes(encoder.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([0x01]))
    )
  ).slice(0, 16);
  const nonce = (
    await hmacSha256(
      prk,
      concatBytes(encoder.encode("Content-Encoding: nonce\0"), new Uint8Array([0x01]))
    )
  ).slice(0, 12);

  const cekKey = await crypto.webcrypto.subtle.importKey(
    "raw",
    cek,
    { name: "AES-GCM" },
    false,
    ["decrypt"]
  );
  const padded = new Uint8Array(
    await crypto.webcrypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, cekKey, ciphertext)
  );
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0x00) {
    end -= 1;
  }
  if (end === 0 || padded[end - 1] !== 0x02) {
    throw new Error("Invalid RFC 8291 padding delimiter");
  }
  return JSON.parse(decoder.decode(padded.slice(0, end - 1)));
}

export async function createVapidMaterial() {
  const keyPair = await crypto.webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const privateJwk = JSON.stringify(await crypto.webcrypto.subtle.exportKey("jwk", keyPair.privateKey));
  const publicKey = toBase64Url(
    new Uint8Array(await crypto.webcrypto.subtle.exportKey("raw", keyPair.publicKey))
  );
  return {
    keyPair,
    publicKey,
    privateJwk,
    subject: "mailto:ops@bobocai.win"
  };
}

export async function createUaSubscriptionMaterial() {
  const uaKeyPair = await crypto.webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const uaPubRaw = new Uint8Array(
    await crypto.webcrypto.subtle.exportKey("raw", uaKeyPair.publicKey)
  );
  const authBytes = crypto.getRandomValues(new Uint8Array(16));
  return {
    uaKeyPair,
    authBytes,
    p256dh: toBase64Url(uaPubRaw),
    auth: toBase64Url(authBytes)
  };
}

export async function createMockPushGateway(vapidMaterial, uaMaterial) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const requests = [];
  const state = { statusOverride: 201 };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const bodyBytes = new Uint8Array(Buffer.concat(chunks));
      const status = state.statusOverride;
      let vapidVerified = false;
      let payload = null;
      let error = null;

      try {
        const authHeader = String(req.headers.authorization || "");
        const match = /^vapid t=([^,]+), k=(.+)$/.exec(authHeader);
        if (match && match[2] === vapidMaterial.publicKey) {
          const [h, p, s] = match[1].split(".");
          const claims = JSON.parse(Buffer.from(fromBase64Url(p)).toString("utf8"));
          if (claims.aud === baseUrl) {
            vapidVerified = await crypto.webcrypto.subtle.verify(
              { name: "ECDSA", hash: "SHA-256" },
              vapidMaterial.keyPair.publicKey,
              fromBase64Url(s),
              new TextEncoder().encode(`${h}.${p}`)
            );
          }
        }
        payload = await decryptAes128GcmFrame(
          bodyBytes,
          uaMaterial.uaKeyPair,
          uaMaterial.authBytes
        );
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }

      requests.push({
        method: req.method,
        url: req.url,
        status,
        vapidVerified,
        payload,
        error
      });

      res.writeHead(status, { "Content-Type": "text/plain" });
      res.end(`mock-push-${status}`);
    });
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { server, baseUrl, port, requests, state };
}

export async function createMockExternalNotifyServer() {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const barkRequests = [];
  const discordRequests = [];
  const botWebhookRequests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        body = rawBody;
      }
      const reqPath = (req.url || "").split("?")[0];
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body
      };

      if (req.method === "POST" && reqPath === "/push") {
        barkRequests.push(entry);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, message: "success" }));
        return;
      }
      if (req.method === "POST" && (reqPath === "/discord" || reqPath.startsWith("/discord/"))) {
        discordRequests.push(entry);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && reqPath === "/bot-webhook") {
        botWebhookRequests.push(entry);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not-found");
    });
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { server, baseUrl, port, barkRequests, discordRequests, botWebhookRequests };
}

// RFC-0002 mock Discord REST (injected via `--var DISCORD_API_BASE`). Registered apps are keyed by Bot token;
// every request is recorded so the eval can assert path, `Authorization: Bot <token>` and component shape.
export async function createMockDiscordServer() {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const apiBase = `${baseUrl}/api/v10`;
  const appsByToken = new Map();
  const requests = [];
  let nextMessageSeq = 1;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        body = rawBody;
      }
      const reqPath = (req.url || "").split("?")[0].replace(/^\/api\/v10/, "");
      const auth = String(req.headers.authorization || "");
      const app = auth.startsWith("Bot ") ? appsByToken.get(auth.slice(4)) : undefined;
      const entry = { method: req.method, path: reqPath, auth, body };
      requests.push(entry);
      const send = (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (req.method === "GET" && reqPath === "/applications/@me") {
        if (!app) return send(401, { message: "401: Unauthorized", code: 0 });
        return send(200, { id: app.id, verify_key: app.verifyKey, name: app.name });
      }
      const commandsMatch = /^\/applications\/(\d+)\/commands$/.exec(reqPath);
      if (req.method === "PUT" && commandsMatch) {
        if (!app || app.id !== commandsMatch[1]) return send(401, { message: "401: Unauthorized", code: 0 });
        const list = Array.isArray(body) ? body : [];
        return send(
          200,
          list.map((cmd, i) => ({ ...cmd, id: `9000000000000000${String(i).padStart(2, "0")}`, application_id: app.id }))
        );
      }
      const messageMatch = /^\/channels\/(\d+)\/messages$/.exec(reqPath);
      if (req.method === "POST" && messageMatch) {
        if (!app) return send(401, { message: "401: Unauthorized", code: 0 });
        const id = `8000000000000${String(nextMessageSeq++).padStart(5, "0")}`;
        entry.messageId = id;
        return send(200, { id, channel_id: messageMatch[1], ...(body && typeof body === "object" ? body : {}) });
      }
      const patchMessageMatch = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(reqPath);
      if (req.method === "PATCH" && patchMessageMatch) {
        if (!app) return send(401, { message: "401: Unauthorized", code: 0 });
        return send(200, {
          id: patchMessageMatch[2],
          channel_id: patchMessageMatch[1],
          ...(body && typeof body === "object" ? body : {})
        });
      }
      if (/^\/webhooks\/\d+\/[^/]+(\/messages\/@original)?$/.test(reqPath) && (req.method === "PATCH" || req.method === "POST")) {
        return send(200, { id: "800000000000099999" });
      }
      return send(404, { message: "404: Not Found", code: 0 });
    });
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    server,
    baseUrl,
    apiBase,
    requests,
    registerApp(app) {
      appsByToken.set(app.token, app);
    }
  };
}

export async function createAccessTestServer(expectedAud) {
  const keyPair = await crypto.webcrypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256"
    },
    true,
    ["sign", "verify"]
  );
  const pubJwk = await crypto.webcrypto.subtle.exportKey("jwk", keyPair.publicKey);
  const jwksPayload = JSON.stringify({
    keys: [{ ...pubJwk, kid: "cdp-eval-kid-1", use: "sig", alg: "RS256" }]
  });
  const port = await getFreePort();
  const server = http.createServer((req, res) => {
    if (req.url === "/cdn-cgi/access/certs") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(jwksPayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));

  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = toBase64Url(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: "cdp-eval-kid-1" })
  );
  const payloadB64 = toBase64Url(
    JSON.stringify({
      aud: [expectedAud],
      exp: nowSec + 600,
      nbf: nowSec - 10,
      iss: `http://127.0.0.1:${port}`,
      sub: "cdp-eval-user"
    })
  );
  const signature = await crypto.webcrypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keyPair.privateKey,
    new TextEncoder().encode(`${headerB64}.${payloadB64}`)
  );
  return {
    server,
    teamDomain: `http://127.0.0.1:${port}`,
    accessJwt: `${headerB64}.${payloadB64}.${toBase64Url(new Uint8Array(signature))}`
  };
}

export function buildEvalInitScript(mockPushEndpoint, p256dh, auth) {
  return `
    window.__AHUB_CLS__ = 0;
    window.__AHUB_CLS_SOURCES__ = [];
    window.__AHUB_CAPTURED_NOTIFS__ = [];
    window.__AHUB_STREAM_SOCKETS__ = [];
    window.__AHUB_EVAL_INJECT_WS__ = (frame) => {
      const openSockets = (window.__AHUB_STREAM_SOCKETS__ || []).filter((s) => s && s.readyState === 1);
      const target = openSockets[openSockets.length - 1];
      if (!target) {
        throw new Error("No open /ws/stream WebSocket available for injection");
      }
      const payload = typeof frame === "string" ? frame : JSON.stringify(frame);
      target.dispatchEvent(new MessageEvent("message", { data: payload }));
      return true;
    };
    (() => {
      const OrigWebSocket = window.WebSocket;
      if (typeof OrigWebSocket === "function") {
        const WrappedWebSocket = function(url, protocols) {
          const ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
          if (String(url || "").includes("/ws/stream")) {
            window.__AHUB_STREAM_SOCKETS__.push(ws);
          }
          return ws;
        };
        WrappedWebSocket.prototype = OrigWebSocket.prototype;
        Object.setPrototypeOf(WrappedWebSocket, OrigWebSocket);
        WrappedWebSocket.CONNECTING = OrigWebSocket.CONNECTING;
        WrappedWebSocket.OPEN = OrigWebSocket.OPEN;
        WrappedWebSocket.CLOSING = OrigWebSocket.CLOSING;
        WrappedWebSocket.CLOSED = OrigWebSocket.CLOSED;
        window.WebSocket = WrappedWebSocket;
      }
    })();
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) {
          window.__AHUB_CLS__ += entry.value;
          window.__AHUB_CLS_SOURCES__.push({
            value: entry.value,
            nodes: (entry.sources || []).map(s => s.node ? (s.node.tagName + '#' + s.node.id + '.' + (s.node.className || '')) : 'null')
          });
        }
      }
    }).observe({ type: "layout-shift", buffered: true });

    (() => {
      const OrigNotif = window.Notification;
      if (typeof OrigNotif === "function") {
        const WrappedNotif = function(title, options) {
          window.__AHUB_CAPTURED_NOTIFS__.push({
            title: String(title || ""),
            body: String(options?.body || ""),
            tag: String(options?.tag || ""),
            ts: Date.now()
          });
          return new OrigNotif(title, options);
        };
        WrappedNotif.prototype = OrigNotif.prototype;
        Object.defineProperty(WrappedNotif, "permission", {
          get() { return OrigNotif.permission; }
        });
        WrappedNotif.requestPermission = (...args) => OrigNotif.requestPermission(...args);
        window.Notification = WrappedNotif;
      }

      const MOCK_KEY = "__ahub_eval_mock_push_active__";
      function makeMockSub() {
        const endpoint = ${JSON.stringify(mockPushEndpoint)};
        const p256dhB64 = ${JSON.stringify(p256dh)};
        const authB64 = ${JSON.stringify(auth)};
        function b64uToBuf(str) {
          const pad = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
          const bin = atob(pad);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
          return arr.buffer;
        }
        return {
          endpoint,
          expirationTime: null,
          getKey(name) {
            if (name === "p256dh") return b64uToBuf(p256dhB64);
            if (name === "auth") return b64uToBuf(authB64);
            return null;
          },
          toJSON() {
            return { endpoint, expirationTime: null, keys: { p256dh: p256dhB64, auth: authB64 } };
          },
          async unsubscribe() {
            localStorage.removeItem(MOCK_KEY);
            return true;
          }
        };
      }

      if (typeof window.PushManager === "function" && window.PushManager.prototype) {
        window.PushManager.prototype.getSubscription = async function() {
          return localStorage.getItem(MOCK_KEY) === "1" ? makeMockSub() : null;
        };
        window.PushManager.prototype.subscribe = async function() {
          localStorage.setItem(MOCK_KEY, "1");
          return makeMockSub();
        };
      }
    })();
  `;
}

export async function closeHttpServer(server) {
  if (!server) return;
  try {
    server.closeAllConnections?.();
  } catch {
    // ignore
  }
  await new Promise((resolve) => server.close(() => resolve()));
}
