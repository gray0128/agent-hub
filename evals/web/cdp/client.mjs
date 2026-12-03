import fs from "node:fs";
import { sleep } from "./helpers.mjs";

export class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.consoleErrors = [];
    this.exceptions = [];
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (e) => reject(e));
    });
    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
        return;
      }
      if (msg.method && this.eventHandlers.has(msg.method)) {
        for (const fn of this.eventHandlers.get(msg.method)) {
          fn(msg.params);
        }
      }
      if (msg.method === "Runtime.consoleAPICalled") {
        const type = msg.params?.type;
        if (type === "error") {
          const text = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ");
          this.consoleErrors.push(text);
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails;
        this.exceptions.push(details?.exception?.description ?? details?.text ?? "Unknown exception");
      }
    });
  }

  onEvent(method, handler) {
    const list = this.eventHandlers.get(method) ?? [];
    list.push(handler);
    this.eventHandlers.set(method, list);
  }

  async connect() {
    await this.opened;
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("DOM.enable");
    await this.send("Performance.enable");
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout (${timeoutMs}ms) on ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJS(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Eval error"
      );
    }
    return res.result?.value;
  }

  async nextFrame() {
    try {
      await this.send(
        "Runtime.evaluate",
        {
          expression:
            "new Promise((r) => { let done = false; const fin = () => { if (!done) { done = true; r(true); } }; setTimeout(fin, 35); requestAnimationFrame(() => requestAnimationFrame(fin)); })",
          awaitPromise: true,
          returnByValue: true
        },
        400
      );
    } catch {
      await sleep(25);
    }
  }

  async getJsHeapUsedBytes() {
    await this.send("HeapProfiler.enable", {}, 2000).catch(() => {});
    await this.send("HeapProfiler.collectGarbage", {}, 3000).catch(() => {});
    await this.nextFrame();
    const res = await this.send("Performance.getMetrics", {}, 3000);
    const metric = (res?.metrics ?? []).find((m) => m.name === "JSHeapUsedSize");
    return typeof metric?.value === "number" ? metric.value : 0;
  }

  async getCenter(selector, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const box = await this.evalJS(`
        (() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return null;
          el.scrollIntoView({ block: "center", inline: "nearest" });
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return null;
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()
      `);
      if (box) return box;
      await sleep(30);
    }
    throw new Error(`Element not clickable or invisible: ${selector}`);
  }

  async clickSelector(selector) {
    const { x, y } = await this.getCenter(selector);
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "none",
      clickCount: 0
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1
    });
    await this.nextFrame();
  }

  async dragBetween(fromSelector, toSelector) {
    const from = await this.getCenter(fromSelector);
    const to = await this.getCenter(toSelector);
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: from.x,
      y: from.y,
      button: "none"
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: from.x,
      y: from.y,
      button: "left",
      clickCount: 1
    });
    const steps = 12;
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps;
      const y = from.y + ((to.y - from.y) * i) / steps;
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        button: "left",
        buttons: 1
      });
      await sleep(25);
    }
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: to.x,
      y: to.y,
      button: "left",
      clickCount: 1
    });
  }

  async fillInput(selector, text) {
    await this.clickSelector(selector);
    await this.evalJS(`document.querySelector(${JSON.stringify(selector)})?.focus()`);
    await this.send("Input.insertText", { text });
    await this.nextFrame();
  }

  async typeAndPressEnter(selector, text) {
    await this.clickSelector(selector);
    await this.evalJS(`document.querySelector(${JSON.stringify(selector)})?.focus()`);
    await this.send("Input.insertText", { text });
    await this.nextFrame();
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13
    });
    await this.nextFrame();
  }

  async pressKey(key) {
    const codeMap = {
      j: { code: "KeyJ", vk: 74 },
      k: { code: "KeyK", vk: 75 },
      " ": { code: "Space", vk: 32 },
      Tab: { code: "Tab", vk: 9 },
      "1": { code: "Digit1", vk: 49 },
      "2": { code: "Digit2", vk: 50 },
      "3": { code: "Digit3", vk: 51 },
      "4": { code: "Digit4", vk: 52 },
      Enter: { code: "Enter", vk: 13 },
      Escape: { code: "Escape", vk: 27 }
    };
    const meta = codeMap[key] ?? { code: key, vk: key.charCodeAt(0) };
    const textPayload =
      key === "Enter"
        ? { text: "\r", unmodifiedText: "\r" }
        : key.length === 1
          ? { text: key, unmodifiedText: key }
          : {};
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code: meta.code,
      windowsVirtualKeyCode: meta.vk,
      nativeVirtualKeyCode: meta.vk,
      ...textPayload
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code: meta.code,
      windowsVirtualKeyCode: meta.vk,
      nativeVirtualKeyCode: meta.vk
    });
    await this.nextFrame();
  }

  async setViewport(width, height, mobile = false) {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2,
      mobile
    });
    await this.nextFrame();
  }

  async screenshot(outPath) {
    const res = await this.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(outPath, Buffer.from(res.data, "base64"));
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

export async function clickDomMatch(cdp, finderFnSource, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let box = null;
  while (Date.now() < deadline) {
    box = await cdp.evalJS(`
      (() => {
        const el = (${finderFnSource})();
        if (!(el instanceof HTMLElement)) return null;
        el.scrollIntoView({ block: "center", inline: "nearest" });
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()
    `);
    if (box) break;
    await sleep(30);
  }
  if (!box) {
    throw new Error(`Element not clickable or invisible (${label})`);
  }
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: box.x,
    y: box.y,
    button: "none",
    clickCount: 0
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: box.x,
    y: box.y,
    button: "left",
    clickCount: 1
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: box.x,
    y: box.y,
    button: "left",
    clickCount: 1
  });
  await cdp.nextFrame();
}

export async function assertViewportContainment(cdp, label) {
  const metrics = await cdp.evalJS(`
    (() => {
      const de = document.documentElement;
      const b = document.body;
      const root = document.getElementById("root");
      const vOverflow = de.scrollHeight - de.clientHeight;
      const hOverflow = de.scrollWidth - de.clientWidth;
      const bodyVOverflow = b.scrollHeight - b.clientHeight;
      const escaped = [];
      if (root) {
        for (const el of root.querySelectorAll("*")) {
          if (!(el instanceof HTMLElement)) continue;
          if (el.getClientRects().length === 0) continue;
          const cs = getComputedStyle(el);
          if (cs.position !== "absolute") continue;
          const op = el.offsetParent;
          if (!op || !root.contains(op)) {
            escaped.push({
              tag: el.tagName,
              cls: el.className,
              role: el.getAttribute("role"),
              offsetParent: op ? op.tagName : null
            });
          }
        }
      }
      return { vOverflow, hOverflow, bodyVOverflow, escaped };
    })()
  `);
  if (
    metrics.vOverflow > 0 ||
    metrics.hOverflow > 0 ||
    metrics.bodyVOverflow > 0 ||
    metrics.escaped.length > 0
  ) {
    throw new Error(
      `Viewport containment failed (${label}): vOverflow=${metrics.vOverflow}px hOverflow=${metrics.hOverflow}px bodyVOverflow=${metrics.bodyVOverflow}px escaped=${JSON.stringify(metrics.escaped.slice(0, 5))}`
    );
  }
}

export async function ensureWorkspaceMode(cdp, mode) {
  if (mode === "inbox") {
    const ready = await cdp.evalJS(
      `Boolean(window.__AHUB_EVAL__?.getState()?.pendingDrawerOpen && document.querySelector('[data-testid="pending-inbox"]'))`
    );
    if (ready) return;
    await cdp.clickSelector('[data-testid="workspace-tab-inbox"]');
    for (let i = 0; i < 80; i++) {
      const ok = await cdp.evalJS(
        `Boolean(window.__AHUB_EVAL__?.getState()?.pendingDrawerOpen && document.querySelector('[data-testid="pending-inbox"]'))`
      );
      if (ok) {
        await cdp.nextFrame();
        return;
      }
      await sleep(35);
    }
    throw new Error("Failed to open pending inbox drawer");
  }

  const ready = await cdp.evalJS(`
    (() => {
      const s = window.__AHUB_EVAL__?.getState();
      return Boolean(
        s &&
        s.workspaceMode === ${JSON.stringify(mode)} &&
        !s.pendingDrawerOpen &&
        !document.querySelector('main > [aria-busy="true"]')
      );
    })()
  `);
  if (ready) return;
  await cdp.clickSelector(`[data-testid="workspace-tab-${mode}"]`);
  for (let i = 0; i < 80; i++) {
    const ok = await cdp.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__?.getState();
        return Boolean(
          s &&
          s.workspaceMode === ${JSON.stringify(mode)} &&
          !s.pendingDrawerOpen &&
          !document.querySelector('main > [aria-busy="true"]')
        );
      })()
    `);
    if (ok) {
      await cdp.nextFrame();
      return;
    }
    await sleep(35);
  }
  throw new Error(`Failed to switch workspaceMode to ${mode}`);
}
