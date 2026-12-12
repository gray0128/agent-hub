import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);

// Exercise the installed interface without importing CLI implementation helpers.
for (const [command, defaultLimit] of [["runs", 20], ["threads", 50]]) {
  test(`${command} validates list input locally and forwards supported limits`, async t => {
    const home = await mkdtemp(join(tmpdir(), "ahub-list-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const requests = [];
    const server = createServer((req, res) => {
      requests.push(new URL(req.url, "http://localhost"));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, [command]: [] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const invoke = args => run("./bin/ahub", args, {
      timeout: 5000,
      env: { HOME: home, AHUB_CONFIG_DIR: join(home, "config"), AHUB_URL: `http://127.0.0.1:${server.address().port}`, AHUB_TOKEN: "test-only" }
    });
    for (const args of [["--json", command, "--limit", "invalid"], [command, "--limit", "--json"]]) {
      await assert.rejects(invoke(args), err => {
        assert.equal(err.code, 64);
        const result = JSON.parse(err.stdout);
        assert.equal(result.ok, false);
        assert.equal(result.error.code, "BAD_REQUEST");
        assert.match(result.error.message, /limit/);
        return true;
      });
    }
    assert.equal(requests.length, 0);
    for (const limit of [undefined, 1, 200]) {
      const flags = limit === undefined ? [] : [`--limit=${limit}`];
      const { stdout } = await invoke([command, "--node", "macmini", ...flags, "--json"]);
      assert.deepEqual(JSON.parse(stdout), { ok: true, [command]: [] });
      assert.equal(requests.length, 1);
      const request = requests.pop();
      assert.equal(request.pathname, `/api/v1/${command}`);
      assert.equal(request.searchParams.get("node_id"), "macmini");
      assert.equal(request.searchParams.get("limit"), String(limit ?? defaultLimit));
    }
  });
}
