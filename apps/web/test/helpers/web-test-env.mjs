import fs from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot } from "react-dom/client";

const helpersDir = path.dirname(fileURLToPath(import.meta.url));
export const testDir = path.resolve(helpersDir, "..");
export const webDir = path.resolve(testDir, "..");
export const srcDir = path.join(webDir, "src");

const viteReq = createRequire(import.meta.resolve("vite/package.json"));
const esbuild = viteReq("esbuild");

if (typeof globalThis.window === "undefined") {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      innerWidth: 1440,
      location: {
        href: "https://ahub.bobocai.win/",
        origin: "https://ahub.bobocai.win",
        protocol: "https:",
        host: "ahub.bobocai.win",
        pathname: "/",
        search: "",
        hash: ""
      },
      history: {
        replaceState() {}
      },
      requestAnimationFrame: (cb) => setTimeout(cb, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      getComputedStyle: () => ({ animationName: "none", display: "block" }),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener() {},
      removeEventListener() {}
    }
  });
}

if (typeof globalThis.requestAnimationFrame === "undefined") {
  globalThis.requestAnimationFrame = globalThis.window.requestAnimationFrame;
  globalThis.cancelAnimationFrame = globalThis.window.cancelAnimationFrame;
}
if (typeof globalThis.getComputedStyle === "undefined") {
  globalThis.getComputedStyle = globalThis.window.getComputedStyle;
}

if (typeof globalThis.localStorage === "undefined") {
  const mem = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => {
        mem.set(k, String(v));
      },
      removeItem: (k) => {
        mem.delete(k);
      },
      clear: () => {
        mem.clear();
      }
    }
  });
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(srcDir, specifier.slice(2));
      for (const ext of [".ts", ".tsx", ""]) {
        const candidate = `${target}${ext}`;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return nextResolve(`file://${candidate}`, context);
        }
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".tsx") &&
      !specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      for (const ext of [".ts", ".tsx"]) {
        const candidate = path.resolve(parentDir, `${specifier}${ext}`);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return nextResolve(`${specifier}${ext}`, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
    load(url, context, nextLoad) {
      if (url.startsWith("file://") && url.endsWith(".tsx")) {
        const filePath = fileURLToPath(url);
        const source = fs.readFileSync(filePath, "utf8");
        const transpiled = esbuild.transformSync(source, {
          loader: "tsx",
          jsx: "automatic",
          format: "esm",
          target: "es2022",
          sourcefile: filePath
        });
        return {
          format: "module",
          source: transpiled.code,
          shortCircuit: true
        };
      }
      return nextLoad(url, context);
    }
  });

export function createMinimalDom() {
  class MiniNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.parentNode = null;
      this.childNodes = [];
      this.ownerDocument = null;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument ?? this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, before) {
      if (!before) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(before);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument ?? this;
      if (idx < 0) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    contains(target) {
      if (target === this) return true;
      return this.childNodes.some((c) => c.contains?.(target));
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(val) {
      this.childNodes = [];
      if (val !== "" && val !== null && val !== undefined) {
        this.appendChild(new MiniText(String(val), this.ownerDocument));
      }
    }
    serializeHtml() {
      return this.childNodes.map((c) => c.serializeHtml()).join("");
    }
  }

  class MiniText extends MiniNode {
    constructor(data, doc) {
      super(3, "#text");
      this._nodeValue = data;
      this.ownerDocument = doc;
    }
    get nodeValue() {
      return this._nodeValue;
    }
    set nodeValue(v) {
      this._nodeValue = String(v);
    }
    get textContent() {
      return this._nodeValue;
    }
    set textContent(v) {
      this._nodeValue = String(v);
    }
    serializeHtml() {
      return String(this._nodeValue)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    }
  }

  class MiniComment extends MiniNode {
    constructor(data, doc) {
      super(8, "#comment");
      this.nodeValue = data;
      this.ownerDocument = doc;
    }
    get textContent() {
      return "";
    }
    serializeHtml() {
      return "";
    }
  }

  class MiniElement extends MiniNode {
    constructor(tagName, doc) {
      super(1, tagName.toUpperCase());
      this.tagName = tagName.toUpperCase();
      this.namespaceURI = "http://www.w3.org/1999/xhtml";
      this.ownerDocument = doc;
      this.attributes = new Map();
      this.style = {};
      this.listeners = new Map();
      this.disabled = false;
      this._value = "";
      this._checked = false;
    }
    get value() {
      return this._value;
    }
    set value(v) {
      this._value = String(v);
    }
    get checked() {
      return this._checked;
    }
    set checked(v) {
      this._checked = Boolean(v);
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    hasAttribute(name) {
      return this.attributes.has(name);
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    focus() {}
    blur() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
    }
    get options() {
      return this.childNodes.filter((c) => c.tagName === "OPTION");
    }
    set className(v) {
      this.setAttribute("class", v);
    }
    get className() {
      return this.getAttribute("class") ?? "";
    }
    get innerHTML() {
      return this.childNodes.map((c) => c.serializeHtml()).join("");
    }
    serializeHtml() {
      const tag = this.tagName.toLowerCase();
      const attrs = [];
      for (const [k, v] of this.attributes.entries()) {
        const escaped = String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
        attrs.push(`${k}="${escaped}"`);
      }
      const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
      return `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
    }
  }

  const doc = new MiniNode(9, "#document");
  doc.ownerDocument = doc;
  doc.documentElement = new MiniElement("html", doc);
  doc.body = new MiniElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  doc.defaultView = globalThis.window;
  doc.activeElement = doc.body;
  doc.createElement = (tag) => new MiniElement(tag, doc);
  doc.createElementNS = (_ns, tag) => new MiniElement(tag, doc);
  doc.createTextNode = (text) => new MiniText(text, doc);
  doc.createComment = (text) => new MiniComment(text, doc);
  doc.addEventListener = () => {};
  doc.removeEventListener = () => {};
  return { doc, MiniElement };
}

export async function renderClientHtml(element) {
  const { doc, MiniElement } = createMinimalDom();
  const savedGlobals = new Map();
  const savedWindow = new Map();
  const domClasses = [
    "Element",
    "HTMLElement",
    "HTMLFormElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "HTMLButtonElement",
    "HTMLTextAreaElement",
    "HTMLIFrameElement"
  ];
  for (const k of ["document", "Node", "IS_REACT_ACT_ENVIRONMENT", ...domClasses]) {
    savedGlobals.set(k, globalThis[k]);
  }
  for (const k of ["document", ...domClasses]) {
    savedWindow.set(k, globalThis.window[k]);
  }

  globalThis.document = doc;
  globalThis.Node = doc.constructor;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window.document = doc;
  for (const k of domClasses) {
    globalThis[k] = MiniElement;
    globalThis.window[k] = MiniElement;
  }

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(element);
    });
    return container.innerHTML;
  } finally {
    await act(async () => {
      root.unmount();
    });
    for (const [k, v] of savedGlobals.entries()) {
      globalThis[k] = v;
    }
    for (const [k, v] of savedWindow.entries()) {
      globalThis.window[k] = v;
    }
  }
}
