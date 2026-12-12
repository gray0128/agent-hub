import test from "node:test";
import assert from "node:assert/strict";
import { checkContext } from "./context-policy.mjs";

const files = new Map([
  ["AGENTS.md", "[guide](docs/guide.md)"],
  ["README.md", "[agent](AGENTS.md)"],
  ["docs/guide.md", "[types](../packages/contracts/)"],
  ["packages/contracts/src/index.ts", ""],
  ["apps/hub-worker/src/domains/plans/routes.ts", ""],
  ["apps/web/public/icons/icon-192.png", ""]
]);

test("code implementing plans and production icons remain valid", () => {
  assert.deepEqual(checkContext(files), []);
});

for (const [file, value, rule] of [
  ["apps/web/plans/notes.md", "", "archive"],
  ["packages/contracts/docs/FILES/notes.txt", "", "archive"],
  ["docs/开发计划/排期.md", "", "archive"],
  ["apps/web/PR-screenshots/shot.png", "", "archive"],
  ["docs/plan.md", "", "archive"],
  ["docs/plans/week.md", "", "archive"],
  ["docs/files/demo.bin", "", "archive"],
  ["research/pending/.gitkeep", "", "archive"],
  ["reviews/resolved/record.md", "", "archive"],
  ["docs/2026-next-plan.md", "", "archive"],
  ["TODO.md", "", "archive"],
  ["screenshots/PR-3.webp", "", "archive"],
  ["docs/pr-4.png", "", "archive"],
  ["AGENTS.md", "界".repeat(400), "root-budget"],
  ["docs/guide.md", "[bad](absent.md)", "broken-link"],
  ["docs/guide.md", "[bad](../../outside)", "broken-link"],

  ["AGENTS.md", "[AEL](.agents/skills/ael/SKILL.md)", "broken-link"],
  ["docs/lost.md", "[self](lost.md)", "orphan"],
  [".cursor/rules/foo.mdc", "", "orphan"]
]) {
  test(`${rule} rejects ${file}`, () => {
    const changed = new Map(files).set(file, value);
    assert.ok(checkContext(changed).includes(`${rule}: ${file}`));
  });
}

test("total budget counts UTF-8 bytes across documents", () => {
  const changed = new Map(files).set("docs/guide.md", "界".repeat(11000));
  assert.deepEqual(checkContext(changed), ["context-budget: 32 KiB"]);
});
