import { execFileSync } from "node:child_process";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export function resolveWebVersion(command: string): string {
  if (process.env.VITE_AHUB_EVAL === "1" || command === "serve") {
    return "dev";
  }
  const envVer = process.env.AHUB_WEB_VERSION?.trim();
  if (envVer) {
    return envVer;
  }
  try {
    const tag = execFileSync("git", ["describe", "--tags", "--abbrev=0"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    return tag || "dev";
  } catch {
    return "dev";
  }
}

function resolveVendorChunk(id: string): string | undefined {
  if (!id.includes("node_modules")) return undefined;
  if (
    id.includes("/react/") ||
    id.includes("/react-dom/") ||
    id.includes("/scheduler/")
  ) {
    return "vendor-react";
  }
  if (
    id.includes("/react-markdown/") ||
    id.includes("/remark-") ||
    id.includes("/rehype-") ||
    id.includes("/micromark") ||
    id.includes("/mdast-") ||
    id.includes("/hast-") ||
    id.includes("/unified/") ||
    id.includes("/unist-") ||
    id.includes("/vfile") ||
    id.includes("/property-information/") ||
    id.includes("/character-entities") ||
    id.includes("/decode-named-character-reference/") ||
    id.includes("/markdown-table/") ||
    id.includes("/ccount/") ||
    id.includes("/escape-string-regexp/") ||
    id.includes("/longest-streak/") ||
    id.includes("/space-separated-tokens/") ||
    id.includes("/comma-separated-tokens/") ||
    id.includes("/html-url-attributes/") ||
    id.includes("/trim-lines/") ||
    id.includes("/trough/") ||
    id.includes("/bail/") ||
    id.includes("/zwitch/") ||
    id.includes("/devlop/") ||
    id.includes("/is-plain-obj/")
  ) {
    return "vendor-markdown";
  }
  if (id.includes("/@dnd-kit/")) {
    return "vendor-dnd";
  }
  return undefined;
}

export default defineConfig(({ command }) => {
  const version = resolveWebVersion(command);
  return {
    plugins: [react(), tailwindcss()],
    define: {
      __AHUB_WEB_VERSION__: JSON.stringify(version)
    },
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src")
      }
    },
    build: {
      outDir: process.env.VITE_AHUB_EVAL === "1" ? "dist-eval" : "dist",
      emptyOutDir: true,
      rollupOptions: {
        output: {
          manualChunks: resolveVendorChunk
        }
      }
    },
    server: {
      proxy: {
        "/api": "http://127.0.0.1:8787",
        "/dl": "http://127.0.0.1:8787",
        "/skill": "http://127.0.0.1:8787",
        "/ws": {
          target: "ws://127.0.0.1:8787",
          ws: true
        }
      }
    }
  };
});
