// Invoked by the disposable broker harness, not a live socket. Only the extension's page is simulated here.
import { enrollmentMessage } from "./enrollment.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chromium } from "playwright-core";
export const config = {
  origin: "https://phone.example.ts.net:18493",
  nodeID: "nFixturePhone",
};
export async function checkWire(c, b, privateKey) {
  b.control.capture = "image";
  const held = await c.call("click", { selector: "#pay" });
  assert.equal(held.error?.code, "held", "PIB-like action must wait");
  const id = held.error.approval.id;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const ctx = await browser.newContext();
    await ctx.route(
      "**/*",
      (r) =>
        new URL(r.request().url()).origin === config.origin
          ? r.fulfill({
            contentType: "text/html",
            body: "<button>Confirm</button>",
          })
          : r.abort(),
    );
    const p = await ctx.newPage();
    await p.goto(config.origin);
    const cd = await ctx.newCDPSession(p);
    await cd.send("WebAuthn.enable");
    await cd.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const sign = (opts, reg = false) =>
      p.evaluate(
        async ({ opts, reg }) =>
          (await navigator.credentials[reg ? "create" : "get"]({
            publicKey: PublicKeyCredential[
              reg
                ? "parseCreationOptionsFromJSON"
                : "parseRequestOptionsFromJSON"
            ](opts),
          })).toJSON(),
        { opts, reg },
      );
    const rpc = async (method, params) => {
      const a = await c.call(method, params);
      assert(!a.error, method + ": " + a.error?.message);
      return a.result;
    };
    const { comparison } = await rpc("phone.register.finish", {
      response: await sign(await rpc("phone.register.options", {}), true),
    });
    const ts = Date.now();
    const sig = crypto.sign(
      "sha256",
      Buffer.from(enrollmentMessage(comparison, ts)),
      privateKey,
    ).toString("base64");
    await rpc("phone.enable", { comparison, proof: { ts, sig } });
    await rpc("phone.ready", config);
    const a = (await rpc("approvals.list", {})).pending.find((a) =>
      a.id === id
    );
    assert.equal(a.phoneReviewURL, config.origin + "/r/" + id);
    assert(!a.remote, "Legacy bot has no pay authority");
    assert((await c.call("approval.remote", { id, verb: "grant" })).error);
    const view = await rpc("phone.review.open", {
      id,
      response: await sign(await rpc("phone.review.options", { id })),
    });
    assert(view.jpeg);
    assert(view.box.width > 0);
    const args = { id, review: view.review, verb: "grant" };
    const response = await sign(await rpc("phone.decision.options", args));
    assert.equal(
      (await rpc("phone.decision.finish", { ...args, response })).status,
      "granted",
    );
    assert.equal(
      b.calls.filter((x) => x.method === "chrome.click").length,
      0,
      "authorizing alone does not dispatch",
    );
    await rpc("click", { selector: "#pay", approval: id });
    assert.equal(b.calls.filter((x) => x.method === "chrome.click").length, 1);
    assert((await c.call("click", { selector: "#pay", approval: id })).error);
    assert.equal(b.calls.filter((x) => x.method === "chrome.click").length, 1);
    const audit = (await rpc("audit.tail", { limit: 100 })).entries;
    assert(
      audit.some((entry) =>
        entry.method === "phone.decision.finish" &&
        entry.approver === "phone-passkey" && entry.approval === id &&
        entry.kind === "click" && entry.verb === "grant" &&
        /^[a-f0-9]{16}$/.test(entry.fingerprint)
      ),
      "phone decision has an audit receipt",
    );
    await rpc("phone.disable", {});
  } finally {
    await browser.close();
  }
}
