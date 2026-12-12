import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix as path } from "node:path";
import { pathToFileURL } from "node:url";

function isDocument(file) {
  return /\.(?:mdx?|mdc|markdown|rst|adoc|cursorrules|windsurfrules)$/i.test(file)
    || /(?:^|\/)(?:\.cursor\/rules|\.claude\/rules|\.github\/instructions)\//i.test(file)
    || /^docs\/.*\.(?:html?|txt)$/i.test(file);
}

function isArchive(file) {
  // The Worker implements the Plans API here. Its TypeScript belongs in Git.
  if (/^apps\/hub-worker\/src\/domains\/plans\/[^/]+\.ts$/.test(file)) return false;
  return /(?:^|\/)(?:plans?|files|archives?|(?:pr[-_])?screenshots?|开发计划|计划|归档)\//i.test(file)
    || /^(?:research|reviews|\.audit|docs\/(?:rfcs?|spikes?|artifacts?))\//i.test(file)
    || /(?:^|[\/._-])(?:todo|roadmap|plans?|checklist)(?:[._-].*)?\.(?:mdx?|markdown|txt)$/i.test(file)
    || /(?:^|\/)(?:pr[-_]?\d+|screenshots?)[^/]*\.(?:webp|png|gif|jpe?g)$/i.test(file);
}

export function checkContext(files) {
  const issues = new Set();
  const documents = new Set();
  let bytes = 0;
  for (const [file, text] of files) {
    if (isArchive(file)) issues.add(`archive: ${file}`);
    if (!isDocument(file)) continue;
    documents.add(file);
    bytes += Buffer.byteLength(text);
    if (file === "AGENTS.md" && Buffer.byteLength(text) > 1024) issues.add(`root-budget: ${file}`);
  }
  if (bytes > 32768) issues.add("context-budget: 32 KiB");

  const reachable = new Set(["README.md", "AGENTS.md"]);
  for (const file of reachable) {
    if (!files.has(file)) {
      issues.add(`missing: ${file}`);
      continue;
    }
    for (const [, link] of files.get(file).matchAll(/\[[^\]\n]*\]\(([^\s)]+)\)/g)) {
      if (/^(?:https?:|mailto:|#)/.test(link)) continue;
      const target = path.join(path.dirname(file), decodeURIComponent(link.split("#")[0])).replace(/\/$/, "");
      if (documents.has(target)) reachable.add(target);
      else if (!files.has(target) && ![...files.keys()].some(p => p.startsWith(target + "/"))) {
        issues.add(`broken-link: ${file}`);
      }
    }
  }
  for (const file of documents) if (!reachable.has(file)) issues.add(`orphan: ${file}`);
  return [...issues];
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
  const deleted = new Set(execFileSync("git", ["ls-files", "-dz"], { encoding: "utf8" }).split("\0"));
  const files = new Map();
  for (const file of paths.split("\0").filter(Boolean)) {
    if (deleted.has(file)) continue;
    files.set(file, isDocument(file) ? readFileSync(file, "utf8") : "");
  }
  for (const issue of checkContext(files)) {
    console.error(issue);
    process.exitCode = 1;
  }
}
