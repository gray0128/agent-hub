import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { APP_DIR, REPO_ROOT, buildBot } from "./build.mjs";

function parseArgs(argv) {
  let outDir = path.join(APP_DIR, "dist-package");
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --out <dir>.");
      }
      outDir = path.resolve(process.cwd(), next);
      i += 1;
    } else if (arg.startsWith("--out=")) {
      const val = arg.slice("--out=".length);
      if (!val) {
        throw new Error("Missing value for --out=<dir>.");
      }
      outDir = path.resolve(process.cwd(), val);
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write("Usage: node scripts/package.mjs [--out <dir>]\n");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { outDir };
}

function findNativeNodeAddons(rootDir) {
  const addons = [];
  if (!fs.existsSync(rootDir)) {
    return addons;
  }

  const visitedRealDirs = new Set();
  const stack = [rootDir];

  while (stack.length > 0) {
    const current = stack.pop();
    let realCurrent;
    try {
      realCurrent = fs.realpathSync(current);
    } catch {
      continue;
    }
    if (visitedRealDirs.has(realCurrent)) {
      continue;
    }
    visitedRealDirs.add(realCurrent);

    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isSymbolicLink()) {
        try {
          const st = fs.statSync(fullPath);
          if (st.isDirectory()) {
            stack.push(fullPath);
          } else if (st.isFile() && entry.name.endsWith(".node")) {
            addons.push(fullPath);
          }
        } catch {
          // Ignore dangling symlinks.
        }
      } else if (entry.isFile() && entry.name.endsWith(".node")) {
        addons.push(fullPath);
      }
    }
  }

  return addons;
}

function resolveVersion(pkg) {
  if (process.env.VERSION && process.env.VERSION.trim()) {
    return process.env.VERSION.trim();
  }
  try {
    const described = execFileSync("git", ["describe", "--tags", "--always", "--dirty"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (described) {
      return described;
    }
  } catch {
    // Fallback to package version.
  }
  return pkg.version ?? "0.0.0";
}

export async function packageBot(options = {}) {
  const outDir = options.outDir ?? path.join(APP_DIR, "dist-package");
  if (outDir === "/" || outDir === APP_DIR || outDir === REPO_ROOT) {
    throw new Error(`Refusing unsafe output directory: ${outDir}`);
  }

  const buildResult = await buildBot();

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(outDir), { recursive: true });

  execFileSync("pnpm", ["--filter", "@ahub/discord-bot", "--prod", "deploy", outDir], {
    cwd: REPO_ROOT,
    stdio: "inherit"
  });

  // Remove workspace source/test files that pnpm deploy may copy from app dir.
  for (const extra of [
    "src",
    "test",
    "scripts",
    "mynote-plugin",
    "tsconfig.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml"
  ]) {
    fs.rmSync(path.join(outDir, extra), { recursive: true, force: true });
  }

  const outDistDir = path.join(outDir, "dist");
  fs.mkdirSync(outDistDir, { recursive: true });
  const outEntry = path.join(outDistDir, "index.mjs");
  fs.copyFileSync(buildResult.outfile, outEntry);
  if (fs.existsSync(buildResult.sourcemap)) {
    fs.copyFileSync(buildResult.sourcemap, path.join(outDistDir, "index.mjs.map"));
  }

  const srcDeployDir = path.join(APP_DIR, "deploy");
  const outDeployDir = path.join(outDir, "deploy");
  if (fs.existsSync(srcDeployDir)) {
    fs.cpSync(srcDeployDir, outDeployDir, { recursive: true });
  }

  const nodeModulesDir = path.join(outDir, "node_modules");
  const nativeAddons = findNativeNodeAddons(nodeModulesDir);
  if (nativeAddons.length > 0) {
    throw new Error(
      `Cross-arch packaging aborted: found native .node addon(s) in node_modules:\n${nativeAddons.join("\n")}`
    );
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, "package.json"), "utf8"));
  const distBytes = fs.readFileSync(outEntry);
  const sha256 = createHash("sha256").update(distBytes).digest("hex");

  const manifest = {
    name: pkg.name,
    version: resolveVersion(pkg),
    timestamp: new Date().toISOString(),
    nodeEngine: pkg.engines?.node ?? ">=22.19.0",
    entrypoint: "dist/index.mjs",
    sha256
  };
  const manifestPath = path.join(outDir, "manifest.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return {
    outDir,
    manifestPath,
    manifest
  };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  Promise.resolve()
    .then(() => {
      const { outDir } = parseArgs(process.argv.slice(2));
      return packageBot({ outDir });
    })
    .then((res) => {
      process.stdout.write(
        `Packaged ${res.manifest.name}@${res.manifest.version} -> ${res.outDir} (sha256=${res.manifest.sha256})\n`
      );
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exit(1);
    });
}
