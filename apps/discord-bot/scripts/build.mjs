import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const APP_DIR = path.resolve(SCRIPT_DIR, "..");
export const REPO_ROOT = path.resolve(APP_DIR, "../..");

export async function buildBot() {
  const pkgPath = path.join(APP_DIR, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const deps = Object.keys(pkg.dependencies ?? {});
  const external = deps.filter((name) => name !== "@ahub/contracts");

  const entryPoint = path.join(APP_DIR, "src/index.ts");
  const outfile = path.join(APP_DIR, "dist/index.mjs");

  fs.mkdirSync(path.dirname(outfile), { recursive: true });

  await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: true,
    outfile,
    external,
    logLevel: "info"
  });

  if (!fs.existsSync(outfile)) {
    throw new Error(`Build output missing: ${outfile}`);
  }
  const stat = fs.statSync(outfile);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`Build output is empty: ${outfile}`);
  }

  return {
    outfile,
    sourcemap: `${outfile}.map`,
    size: stat.size,
    external
  };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  buildBot()
    .then((res) => {
      process.stdout.write(
        `Built ${path.relative(REPO_ROOT, res.outfile)} (${res.size} bytes, ${res.external.length} external deps)\n`
      );
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exit(1);
    });
}
