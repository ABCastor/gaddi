// Exercise the owner-run acceptance command without claiming a real iPhone receipt.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
for (const by of ["phone-passkey", "signed-proof"]) {
  test(`acceptance harness: ${by}`, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ga-")),
      sock = path.join(tmp, "s");
    let url, used = false, closed = false;
    const server = net.createServer((s) => {
      let b = "";
      s.on("data", async (chunk) => {
        b += chunk;
        if (!b.includes("\n")) return;
        const { method, params, id } = JSON.parse(b);
        let result = {}, error;
        switch (method) {
          case "phone.status":
            result = { enabled: true, ready: true };
            break;
          case "open":
            url = params.url;
            assert.equal(new URL(url).hostname, "127.0.0.1");
            assert(
              (await (await fetch(url)).text()).includes("Send test receipt"),
            );
            result = { id: 123 };
            break;
          case "click":
            if (!params.approval) {
              error = { code: "held", approval: { id: "sample1" } };
            } else {
              assert(!used);
              used = true;
              await fetch(url + "/receipt", {
                method: "POST",
                headers: { Origin: new URL(url).origin },
              });
            }
            break;
          case "approvals.list":
            result = used
              ? { pending: [], recent: [{ id: "sample1", by, status: "used" }] }
              : {
                pending: [{ id: "sample1", by, status: "granted" }],
                recent: [],
              };
            break;
          case "close":
            assert.deepEqual(params.tabs, [123]);
            closed = true;
            break;
          case "approval.cancel":
          case "wait":
            break;
          default:
            assert.fail(method);
        }
        s.end(JSON.stringify(error ? { id, error } : { id, result }) + "\n");
      });
    });
    await new Promise((r) => server.listen(sock, r));
    try {
      const p = exec(process.execPath, [
        new URL("device-check.mjs", import.meta.url).pathname,
      ], { env: { ...process.env, GADDI_SOCKET: sock }, timeout: 6000 });
      if (by === "phone-passkey") assert.match((await p).stdout, /PASS:/);
      else await assert.rejects(p, /Not approved with the phone passkey/);
      assert(closed);
      assert.equal(used, by === "phone-passkey");
    } finally {
      await new Promise((r) => server.close(r));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}
