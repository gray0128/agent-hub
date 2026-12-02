import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export const repoRoot = path.resolve(import.meta.dirname, "../../..");
export const workerDir = path.join(repoRoot, "apps", "hub-worker");
export const ahubBin = path.join(repoRoot, "bin", "ahub");
export const fakeAgentBin = path.join(repoRoot, "bin", "ahub-fakeagent");
export const screenshotDir = path.join(repoRoot, "evals", "artifacts", "screenshots");

export const S3_RESULT_SCHEMA = {
  type: "object",
  required: ["ok", "count"],
  properties: {
    ok: { type: "boolean" },
    count: { type: "integer" },
    note: { type: "string" }
  },
  additionalProperties: false
};

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function killGroup(child) {
  if (!child || !child.pid) return;
  // Unconditionally signal the detached process group so grandchildren (workerd, Chrome helpers)
  // are never orphaned even if the group leader wrapper already exited.
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    } catch {
      // already gone
    }
  }
}

export async function waitForHttp(url, headers = {}, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers });
      if (res.ok) return res;
    } catch {
      // retry
    }
    await sleep(200);
  }
  throw new Error(`Timeout waiting for ${url}`);
}

export async function waitUntil(label, probe, tries = 40, intervalMs = 150) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    last = await probe();
    if (last && last.ok) return last;
    await sleep(intervalMs);
  }
  throw new Error(`${label} timed out: ${JSON.stringify(last)}`);
}

export async function apiJson(hubUrl, token, reqPath, init = {}) {
  const res = await fetch(`${hubUrl}${reqPath}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {})
    }
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`${reqPath} -> ${res.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

export async function waitForSeedRunDone(hubUrl, adminToken, runId, label) {
  for (let i = 0; i < 40; i++) {
    const r = await apiJson(hubUrl, adminToken, `/api/v1/runs/${runId}`);
    if (r.run.status === "done") return r.run;
    if (r.run.status === "failed" || r.run.status === "cancelled") {
      throw new Error(`${label} terminated unexpectedly: ${JSON.stringify(r.run)}`);
    }
    await sleep(200);
  }
  throw new Error(`${label} did not finish in time`);
}

export function findD1SqliteFile(dir) {
  if (!fs.existsSync(dir)) return null;
  let fallback = null;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.name.endsWith(".sqlite")) {
        if (full.split(path.sep).includes("d1")) {
          return full;
        }
        if (!fallback) {
          fallback = full;
        }
      }
    }
  }
  return fallback;
}

export function execD1(d1Dir, sql) {
  const dbFile = findD1SqliteFile(d1Dir);
  if (dbFile) {
    try {
      return execFileSync("sqlite3", ["-cmd", ".timeout 5000", dbFile, sql], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
    } catch {
      // Fallback to wrangler d1 execute below
    }
  }
  return execFileSync(
    "pnpm",
    [
      "exec",
      "wrangler",
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      d1Dir,
      "--json",
      "--command",
      sql
    ],
    {
      cwd: workerDir,
      env: { ...process.env, CI: "1" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }
  ).trim();
}

export async function triggerScheduled(hubUrl) {
  const res = await fetch(`${hubUrl}/cdn-cgi/handler/scheduled`);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`triggerScheduled failed: HTTP ${res.status} ${text}`);
  }
  return res.text();
}

export function toBase64Url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function fromBase64Url(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  return new Uint8Array(Buffer.from(padded, "base64"));
}

export function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function bytesToHex(bytes) {
  return Buffer.from(bytes).toString("hex");
}

export async function createDiscordSigningKey() {
  const pair = await crypto.webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicHex = bytesToHex(new Uint8Array(await crypto.webcrypto.subtle.exportKey("raw", pair.publicKey)));
  return { privateKey: pair.privateKey, publicHex };
}

export async function postSignedDiscordInteraction(hubUrl, applicationId, privateKey, interaction) {
  const rawBody = JSON.stringify(interaction);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await crypto.webcrypto.subtle.sign(
    { name: "Ed25519" },
    privateKey,
    new TextEncoder().encode(timestamp + rawBody)
  );
  const res = await fetch(`${hubUrl}/api/v1/discord/interactions/${applicationId}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature-Ed25519": bytesToHex(new Uint8Array(signature)),
      "X-Signature-Timestamp": timestamp
    },
    body: rawBody
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

export async function inspectSlice3RunRow(cdp, runId, expectedLabels, expectedResultCheck) {
  return cdp.evalJS(`
    (() => {
      const row = document.querySelector('[data-testid="run-row-' + ${JSON.stringify(runId)} + '"]');
      if (!row) return { foundRow: false };
      const nonEmoji = new Set(["©", "®", "™", "↗", "↘", "↔"]);
      const emojiMatches = (row.textContent || "").match(/\\p{Extended_Pictographic}/gu) || [];
      const decorativeEmojis = emojiMatches.filter((ch) => !nonEmoji.has(ch));

      const metaPanel = row.querySelector('[data-testid="run-meta-panel-' + ${JSON.stringify(runId)} + '"]');
      const isOutsidePromptAndCmd = (el) => {
        if (metaPanel && metaPanel.contains(el)) return false;
        const md = el.closest(".ahub-markdown");
        if (md) return false;
        const promptBox = el.closest(".bg-muted\\\\/30");
        if (promptBox && (promptBox.textContent || "").includes("任务指令")) return false;
        return true;
      };

      const hasActiveTransitionAll = (el) => {
        const s = getComputedStyle(el);
        const props = (s.transitionProperty || "").split(",").map((x) => x.trim());
        const durs = (s.transitionDuration || "").split(",").map((x) => parseFloat(x) || 0);
        const hasDurAll = props.some(
          (p, idx) => p === "all" && (durs[idx % Math.max(durs.length, 1)] || 0) > 0
        );
        return el.classList.contains("transition-all") || hasDurAll;
      };

      const labels = ${JSON.stringify(expectedLabels)};
      const chipResults = {};
      for (const [k, v] of Object.entries(labels)) {
        const kvText = k + "=" + v;
        const colonText = k + ": " + v;
        const direct =
          row.querySelector('[data-testid="run-label-chip-' + ${JSON.stringify(runId)} + '-' + k + '"]') ||
          row.querySelector('[data-testid="run-label-chip-' + k + '"]') ||
          row.querySelector('[data-testid^="run-label-chip-"][data-label-key="' + k + '"]');
        const labelsContainer =
          row.querySelector('[data-testid="run-labels-' + ${JSON.stringify(runId)} + '"]') ||
          row.querySelector('[data-testid^="run-labels-"]');
        const searchScope = labelsContainer || row;
        const candidates = Array.from(searchScope.querySelectorAll("button, span, a, div")).filter((el) => {
          if (!isOutsidePromptAndCmd(el)) return false;
          const txt = (el.textContent || "").trim();
          if (txt !== kvText && txt !== colonText) return false;
          return !Array.from(el.children).some((c) => {
            const ct = (c.textContent || "").trim();
            return ct === kvText || ct === colonText;
          });
        });
        const chip = direct || candidates[0] || null;
        if (!chip) {
          chipResults[k] = { found: false };
          continue;
        }
        const rect = chip.getBoundingClientRect();
        const cs = getComputedStyle(chip);
        const isMono =
          chip.classList.contains("font-mono") ||
          /mono|consolas|menlo|courier|sfmono/i.test(cs.fontFamily || "");
        const hasTransitionAll = hasActiveTransitionAll(chip);
        chipResults[k] = {
          found: rect.width > 0 && rect.height > 0,
          text: (chip.textContent || "").trim(),
          isMono,
          hasTransitionAll,
          clickable: chip.tagName === "BUTTON" || chip.getAttribute("role") === "button"
        };
      }

      const expectedRes = ${JSON.stringify(expectedResultCheck)};
      let resultInfo = null;
      if (expectedRes) {
        const directViewer =
          row.querySelector('[data-testid="run-result-viewer-' + ${JSON.stringify(runId)} + '"]') ||
          row.querySelector('[data-testid="run-result-' + ${JSON.stringify(runId)} + '"]') ||
          row.querySelector('[data-testid^="run-result-viewer"]') ||
          row.querySelector('[data-testid*="result-viewer"]');
        const fallbackPre = Array.from(row.querySelectorAll("pre")).find((pre) => {
          if (!isOutsidePromptAndCmd(pre)) return false;
          const t = pre.textContent || "";
          return t.includes(expectedRes.preSnippet);
        });
        const viewer = directViewer || (fallbackPre ? (fallbackPre.closest('[data-testid*="result"]') || fallbackPre.parentElement) : null);
        if (!viewer) {
          resultInfo = { found: false };
        } else {
          const vRect = viewer.getBoundingClientRect();
          const preEl = viewer.querySelector("pre") || fallbackPre || viewer;
          const preText = (preEl.textContent || "").trim();
          const viewerText = viewer.textContent || "";
          let parsedJson = null;
          try {
            parsedJson = JSON.parse(preText);
          } catch {
            parsedJson = null;
          }
          const allViewerEls = [viewer, ...Array.from(viewer.querySelectorAll("*"))];
          const hasTabular = allViewerEls.some((el) => {
            const cs = getComputedStyle(el);
            return el.classList.contains("tabular-nums") || (cs.fontVariantNumeric || "").includes("tabular-nums");
          });
          const hasTransitionAll = allViewerEls.some((el) => hasActiveTransitionAll(el));
          resultInfo = {
            found: vRect.width > 0 && vRect.height > 0,
            preText,
            viewerText,
            parsedOk: parsedJson ? parsedJson.ok === expectedRes.ok && parsedJson.count === expectedRes.count : null,
            hasCountSnippet: new RegExp('"count"\\\\s*:\\\\s*' + expectedRes.count).test(preText),
            hasTabular,
            hasTransitionAll
          };
        }
      }
      return {
        foundRow: true,
        decorativeEmojis,
        chipResults,
        resultInfo
      };
    })()
  `);
}

export async function applySlice3LabelFilter(cdp, clickDomMatch, runId, key, value) {
  const filterExpr = `${key}=${value}`;
  const beforeCount = await cdp.evalJS(
    `document.querySelectorAll('[data-testid="fleet-threads-pane"] [data-testid^="thread-item-"]').length`
  );
  const chipClickable = await cdp.evalJS(`
    (() => {
      const row = document.querySelector('[data-testid="run-row-' + ${JSON.stringify(runId)} + '"]');
      if (!row) return false;
      const direct =
        row.querySelector('[data-testid="run-label-chip-' + ${JSON.stringify(runId)} + '-' + ${JSON.stringify(key)} + '"]') ||
        row.querySelector('[data-testid="run-label-chip-' + ${JSON.stringify(key)} + '"]') ||
        row.querySelector('[data-testid^="run-label-chip-"][data-label-key="' + ${JSON.stringify(key)} + '"]');
      if (direct && (direct.tagName === "BUTTON" || direct.getAttribute("role") === "button")) return true;
      const kvText = ${JSON.stringify(filterExpr)};
      const colonText = ${JSON.stringify(key + ": " + value)};
      return Array.from(row.querySelectorAll('button, [role="button"]')).some((el) => {
        const t = (el.textContent || "").trim();
        return t === kvText || t === colonText;
      });
    })()
  `);

  let filteredByChip = false;
  if (chipClickable) {
    await clickDomMatch(
      cdp,
      `() => {
        const row = document.querySelector('[data-testid="run-row-' + ${JSON.stringify(runId)} + '"]');
        if (!row) return null;
        const direct =
          row.querySelector('[data-testid="run-label-chip-' + ${JSON.stringify(runId)} + '-' + ${JSON.stringify(key)} + '"]') ||
          row.querySelector('[data-testid="run-label-chip-' + ${JSON.stringify(key)} + '"]') ||
          row.querySelector('[data-testid^="run-label-chip-"][data-label-key="' + ${JSON.stringify(key)} + '"]');
        if (direct && (direct.tagName === "BUTTON" || direct.getAttribute("role") === "button")) return direct;
        const kvText = ${JSON.stringify(filterExpr)};
        const colonText = ${JSON.stringify(key + ": " + value)};
        return Array.from(row.querySelectorAll('button, [role="button"]')).find((el) => {
          const t = (el.textContent || "").trim();
          return t === kvText || t === colonText;
        }) || null;
      }`,
      `Slice 3 label chip ${filterExpr} on ${runId}`
    );
    await sleep(350);
    const chipEffect = await cdp.evalJS(`
      (() => {
        const pane = document.querySelector('[data-testid="fleet-threads-pane"]');
        const afterCount = pane ? pane.querySelectorAll('[data-testid^="thread-item-"]').length : 0;
        const inputs = pane ? Array.from(pane.querySelectorAll("input")) : [];
        const hasInputVal = inputs.some((inp) => (inp.value || "").includes(${JSON.stringify(filterExpr)}));
        const paneText = pane?.textContent ?? "";
        return { afterCount, hasInputVal, showsExprInPane: paneText.includes(${JSON.stringify(filterExpr)}) };
      })()
    `);
    filteredByChip = chipEffect.afterCount < beforeCount || chipEffect.hasInputVal || chipEffect.showsExprInPane;
  }

  if (!filteredByChip) {
    const filled = await cdp.evalJS(`
      (() => {
        const pane = document.querySelector('[data-testid="fleet-threads-pane"]');
        if (!pane) return false;
        const inp =
          pane.querySelector('[data-testid="run-label-filter"]') ||
          pane.querySelector('[data-testid="thread-label-filter-input"]') ||
          pane.querySelector('[data-testid="label-filter-input"]') ||
          pane.querySelector('[data-testid="fleet-label-filter-input"]') ||
          Array.from(pane.querySelectorAll("input")).find((el) => {
            const tid = el.getAttribute("data-testid") || "";
            if (tid === "thread-search-input" || tid === "native-search-input") return false;
            const meta = [
              el.getAttribute("placeholder") || "",
              el.getAttribute("aria-label") || "",
              el.getAttribute("name") || "",
              tid
            ].join(" ");
            return /label|标签|k=v|key=value/i.test(meta);
          });
        if (!inp) return false;
        inp.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(inp, ${JSON.stringify(filterExpr)});
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()
    `);
    if (!filled) {
      throw new Error(`Slice 3 label filter control not found for ${filterExpr}`);
    }
    await cdp.pressKey("Enter");
    await sleep(300);
  }
}

export async function clearSlice3LabelFilter(cdp, clickDomMatch, runId, key, value) {
  const filterExpr = `${key}=${value}`;
  const findClearBtnSrc = `() => {
    const pane = document.querySelector('[data-testid="fleet-threads-pane"]');
    if (!pane) return null;
    const direct =
      pane.querySelector('[data-testid="active-label-filter-' + ${JSON.stringify(filterExpr)} + '"]') ||
      pane.querySelector('[data-testid="run-label-filter-clear"]') ||
      pane.querySelector('[data-testid="thread-label-filter-clear"]') ||
      pane.querySelector('[data-testid="clear-label-filter-btn"]') ||
      pane.querySelector('[data-testid="label-filter-clear"]');
    if (direct) return direct;
    const byTextOrLabel = Array.from(pane.querySelectorAll("button")).find((b) => {
      const t = ((b.textContent || "") + " " + (b.getAttribute("aria-label") || "") + " " + (b.getAttribute("title") || "")).trim();
      return /清除.*标签|清除筛选|清空标签|移除.*标签|取消.*标签|Clear.*label|Reset.*label/i.test(t);
    });
    if (byTextOrLabel) return byTextOrLabel;
    const inp =
      pane.querySelector('[data-testid="run-label-filter"]') ||
      pane.querySelector('[data-testid="thread-label-filter-input"]') ||
      pane.querySelector('[data-testid="label-filter-input"]') ||
      pane.querySelector('[data-testid="fleet-label-filter-input"]') ||
      Array.from(pane.querySelectorAll("input")).find((el) => {
        const tid = el.getAttribute("data-testid") || "";
        if (tid === "thread-search-input" || tid === "native-search-input") return false;
        const meta = [
          el.getAttribute("placeholder") || "",
          el.getAttribute("aria-label") || "",
          el.getAttribute("name") || "",
          tid
        ].join(" ");
        return /label|标签|k=v|key=value/i.test(meta);
      });
    const wrap = inp?.parentElement;
    if (wrap) {
      const inlineClear = Array.from(wrap.querySelectorAll("button")).find((b) => {
        const t = ((b.textContent || "") + " " + (b.getAttribute("aria-label") || "") + " " + (b.getAttribute("title") || "")).trim();
        return /清除|清空|取消|重置|移除|clear|reset|remove/i.test(t) || Boolean(b.querySelector("svg"));
      });
      if (inlineClear) return inlineClear;
    }
    return null;
  }`;
  const hasClearBtn = await cdp.evalJS(`Boolean((${findClearBtnSrc})())`);
  if (hasClearBtn) {
    await clickDomMatch(cdp, findClearBtnSrc, "Clear Slice 3 label filter button");
    await sleep(250);
  }

  const clearedInput = await cdp.evalJS(`
    (() => {
      const pane = document.querySelector('[data-testid="fleet-threads-pane"]');
      if (!pane) return false;
      const inp =
        pane.querySelector('[data-testid="run-label-filter"]') ||
        pane.querySelector('[data-testid="thread-label-filter-input"]') ||
        pane.querySelector('[data-testid="label-filter-input"]') ||
        pane.querySelector('[data-testid="fleet-label-filter-input"]') ||
        Array.from(pane.querySelectorAll("input")).find((el) => {
          const tid = el.getAttribute("data-testid") || "";
          if (tid === "thread-search-input" || tid === "native-search-input") return false;
          const meta = [
            el.getAttribute("placeholder") || "",
            el.getAttribute("aria-label") || "",
            el.getAttribute("name") || "",
            tid
          ].join(" ");
          return /label|标签|k=v|key=value/i.test(meta);
        });
      if (!inp || !inp.value) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(inp, "");
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
      inp.blur();
      return true;
    })()
  `);
  if (clearedInput) {
    await cdp.pressKey("Enter");
    await sleep(250);
  }

  const activeChipToToggle = await cdp.evalJS(`
    (() => {
      const row = document.querySelector('[data-testid="run-row-' + ${JSON.stringify(runId)} + '"]');
      if (!row) return false;
      const direct =
        row.querySelector('[data-testid="run-label-chip-' + ${JSON.stringify(runId)} + '-' + ${JSON.stringify(key)} + '"]') ||
        row.querySelector('[data-testid="run-label-chip-' + ${JSON.stringify(key)} + '"]') ||
        row.querySelector('[data-testid^="run-label-chip-"][data-label-key="' + ${JSON.stringify(key)} + '"]');
      const chip = direct || Array.from(row.querySelectorAll('button, [role="button"]')).find((el) => {
        const t = (el.textContent || "").trim();
        return t === ${JSON.stringify(filterExpr)} || t === ${JSON.stringify(key + ": " + value)};
      });
      return Boolean(chip && (chip.getAttribute("aria-pressed") === "true" || chip.getAttribute("data-active") === "true"));
    })()
  `);
  if (activeChipToToggle) {
    await clickDomMatch(
      cdp,
      `() => {
        const row = document.querySelector('[data-testid="run-row-' + ${JSON.stringify(runId)} + '"]');
        if (!row) return null;
        return (
          row.querySelector('[data-testid="run-label-chip-' + ${JSON.stringify(runId)} + '-' + ${JSON.stringify(key)} + '"]') ||
          row.querySelector('[data-testid="run-label-chip-' + ${JSON.stringify(key)} + '"]') ||
          row.querySelector('[data-testid^="run-label-chip-"][data-label-key="' + ${JSON.stringify(key)} + '"]') ||
          Array.from(row.querySelectorAll('button, [role="button"]')).find((el) => {
            const t = (el.textContent || "").trim();
            return t === ${JSON.stringify(filterExpr)} || t === ${JSON.stringify(key + ": " + value)};
          }) ||
          null
        );
      }`,
      `Toggle off Slice 3 label chip ${filterExpr}`
    );
    await sleep(250);
  }
}
