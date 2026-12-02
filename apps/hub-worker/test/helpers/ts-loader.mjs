import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

let registered = false;

export function registerWorkerTestHooks() {
  if (registered) return;
  registered = true;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") {
        return { shortCircuit: true, url: "mock:cloudflare-workers" };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !specifier.endsWith(".ts") &&
        !specifier.endsWith(".js") &&
        !specifier.endsWith(".mjs") &&
        !specifier.endsWith(".json") &&
        !specifier.endsWith(".md") &&
        !specifier.endsWith(".sh") &&
        context.parentURL?.startsWith("file://")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const candidate = path.resolve(parentDir, `${specifier}.ts`);
        if (fs.existsSync(candidate)) {
          return nextResolve(`${specifier}.ts`, context);
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "mock:cloudflare-workers") {
        return {
          shortCircuit: true,
          format: "module",
          source:
            "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }"
        };
      }
      if (url.startsWith("file://") && (url.endsWith(".md") || url.endsWith(".sh"))) {
        const content = fs.readFileSync(fileURLToPath(url), "utf8");
        return {
          shortCircuit: true,
          format: "module",
          source: `export default ${JSON.stringify(content)};`
        };
      }
      return nextLoad(url, context);
    }
  });
}

registerWorkerTestHooks();
