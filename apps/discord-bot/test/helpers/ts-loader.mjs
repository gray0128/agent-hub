import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

let registered = false;

export function registerDiscordBotTestHooks() {
  if (registered) return;
  registered = true;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !specifier.endsWith(".ts") &&
        !specifier.endsWith(".js") &&
        !specifier.endsWith(".mjs") &&
        !specifier.endsWith(".json") &&
        context.parentURL?.startsWith("file://")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const tsCandidate = path.resolve(parentDir, `${specifier}.ts`);
        if (fs.existsSync(tsCandidate)) {
          return nextResolve(`${specifier}.ts`, context);
        }
        const indexCandidate = path.resolve(parentDir, specifier, "index.ts");
        if (fs.existsSync(indexCandidate)) {
          return nextResolve(`${specifier}/index.ts`, context);
        }
      }
      return nextResolve(specifier, context);
    }
  });
}

registerDiscordBotTestHooks();
