// An isolated real browser supplies WebAuthn wire objects. Its virtual authenticator is NOT evidence about a physical iPhone.
import { enrollmentMessage } from "./enrollment.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { createApprovals } from "../daemon/approvals.ts";
import { createProofVerifier } from "../daemon/proof.ts";
import { createPhone } from "./broker.mjs";
const origin = "https://phone.example.ts.net:18493",
  config = { origin, nodeID: "nFixturePhone" };
const home = fs.mkdtempSync(path.join(os.tmpdir(), "gaddi-web-auth-test-"));
let browser;
try {
  const mac = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = path.join(home, "approver.pub");
  fs.writeFileSync(key, mac.publicKey.export({ format: "pem", type: "spki" }));
  const proofs = createProofVerifier({
    publicKeyPath: key,
    usedPath: path.join(home, "used"),
  });
  let phone;
  const store = createApprovals({
    imageRoot: path.join(home, "approvals"),
    phoneURL: (a) => phone.url(a),
  });
  const init = () =>
    createPhone({
      home,
      config,
      proofs,
      get: store.phoneRecord,
      resolve: (id, v) => store.resolveRemote(id, v, "phone-passkey"),
      revoke: () => store.revokeRemote("phone-passkey"),
      redact: (v) => v,
      ownerPublicKey: () => mac.publicKey,
    });
  phone = init();
  const call = (m, p = {}) => phone.call("phone." + m, p);
  const picture = {
    mimeType: "image/jpeg",
    width: 100,
    height: 100,
    box: { x: 1, y: 2, width: 7, height: 9 },
    data: Buffer.from([255, 216, 1, 2, 255, 217]).toString("base64"),
  };
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const ctx = await browser.newContext();
  await ctx.route(
    "**/*",
    (r) =>
      new URL(r.request().url()).origin === origin
        ? r.fulfill({
          contentType: "text/html",
          body: "<button>Confirm</button>",
        })
        : r.abort(),
  );
  const page = await ctx.newPage();
  await page.goto(origin);
  const cd = await ctx.newCDPSession(page);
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
  const sign = async (o, register = false) =>
    page.evaluate(async ({ o, register }) => {
      const p = register
        ? PublicKeyCredential.parseCreationOptionsFromJSON(o)
        : PublicKeyCredential.parseRequestOptionsFromJSON(o);
      const api = register ? "create" : "get";
      return (await navigator.credentials[api]({ publicKey: p })).toJSON();
    }, { o, register });
  const reg = await call("register.options");
  const { comparison } = await call("register.finish", {
    response: await sign(reg, true),
  });
  assert.equal((await call("status")).enabled, false);
  await assert.rejects(
    call("enable", { comparison, proof: { ts: Date.now(), sig: "bad" } }),
  );
  const ts = Date.now();
  const sig = crypto.sign(
    "sha256",
    Buffer.from(enrollmentMessage(comparison, ts)),
    mac.privateKey,
  ).toString("base64");
  await call("enable", { comparison, proof: { ts, sig } });
  assert.equal((await call("status")).enabled, true);
  phone = init();
  assert.equal((await call("status")).enabled, true);
  await call("ready", config);
  const hold = (kind, tag, extra = {}) => {
    const action = {
      method: kind,
      url: "https://example.test/account",
      caller: "pib",
      tag,
    };
    const a = store.hold({
      kind,
      oneShot: true,
      caller: "pib",
      url: action.url,
      tab: 1,
      detail: "Email me a verification code",
      reason: "verb:send",
      action,
      picture: kind === "click" ? picture : undefined,
      ...extra,
    });
    return { id: a.id, action };
  };
  const review = async (id) => {
    const response = await sign(await call("review.options", { id }));
    return call("review.open", { id, response });
  };
  const decision = async (id, review, verb = "grant") => ({
    id,
    review,
    verb,
    response: await sign(await call("decision.options", { id, review, verb })),
  });
  for (
    const kind of [
      "open",
      "goto",
      "click",
      "press",
      "select",
      "type",
      "upload",
      "eval",
      "signin",
      "extension.install",
      "extension.enable",
      "extension.disable",
      "extension.remove",
    ]
  ) {
    const { id, action } = hold(kind, kind);
    assert(
      store.list().pending.find((a) => a.id === id).phoneReviewURL.endsWith(
        "/r/" + id,
      ),
    );
    const view = await review(id);
    if (kind === "click") assert.equal(view.jpeg, picture.data);
    const proof = await decision(id, view.review);
    assert.equal((await call("decision.finish", proof)).status, "granted");
    assert.equal(store.get(id).by, "phone-passkey");
    await assert.rejects(call("decision.finish", proof));
    store.consume(id, action);
    assert.throws(() => store.consume(id, action));
  }
  const denied = hold("click", "denied");
  await call(
    "decision.finish",
    await decision(denied.id, (await review(denied.id)).review, "deny"),
  );
  assert.throws(() => store.consume(denied.id, denied.action));
  for (
    const [kind, extra] of [["grant", {}], ["signin", { oneShot: false }], [
      "upload",
      { oneShot: false },
    ], ["click", { picture: undefined }]]
  ) {
    const { id } = hold(kind, "exclude" + kind, extra);
    assert.equal(
      store.list().pending.find((a) => a.id === id).phoneReviewURL,
      undefined,
    );
    await assert.rejects(review(id));
  }
  const c = hold("click", "picture");
  const v = await review(c.id);
  const proof = await decision(c.id, v.review);
  fs.writeFileSync(
    store.get(c.id).imagePath,
    Buffer.from([255, 216, 7, 9, 255, 217]),
  );
  await assert.rejects(call("decision.finish", proof));
  await assert.rejects(review(c.id));
  assert.equal(store.get(c.id).status, "pending");
  // DRAG-PICTURE: a held drag is reviewable with both of its marks, and the decision is bound to both: a mark that
  // changes after the review refuses the answer. A drag picture with one box, or half of its marks, is never offered.
  const dragPicture = {
    ...picture,
    box: undefined,
    drag: {
      from: { x: 1, y: 2, width: 7, height: 9 },
      to: { x: 60, y: 70, width: 7, height: 9 },
    },
  };
  const dragHold = (tag, pic) => {
    const action = {
      method: "click",
      url: "https://example.test/board",
      caller: "pib",
      tag,
      at: { x: 4, y: 6 },
      to: { x: 63, y: 74 },
    };
    const a = store.hold({
      kind: "click",
      oneShot: true,
      caller: "pib",
      url: action.url,
      tab: 1,
      detail: "drag Card A at 4,6 to Trash at 63,74",
      reason: "verb:delete",
      action,
      picture: pic,
    });
    return { id: a.id, action };
  };
  const dg = dragHold("drag", dragPicture);
  const dv = await review(dg.id);
  assert.deepEqual(dv.drag, dragPicture.drag, "ASSERT_DRAG_REVIEW: both marks are shown");
  assert.equal(dv.box, undefined, "ASSERT_DRAG_REVIEW: never a lone box");
  assert.equal(dv.jpeg, picture.data);
  const dp = await decision(dg.id, dv.review);
  assert.equal((await call("decision.finish", dp)).status, "granted");
  store.consume(dg.id, dg.action);
  const moved = dragHold("drag-moved", dragPicture);
  const mv = await review(moved.id);
  const mp = await decision(moved.id, mv.review);
  store.get(moved.id).drag.to = { x: 10, y: 10, width: 7, height: 9 };
  await assert.rejects(call("decision.finish", mp), "ASSERT_DRAG_BOUND: a changed end mark refuses the decision");
  assert.equal(store.get(moved.id).status, "pending");
  for (
    const [tag, pic] of [
      ["drag-lone-box", picture],
      ["drag-half", { ...dragPicture, drag: { from: dragPicture.drag.from } }],
      ["drag-and-box", { ...dragPicture, box: picture.box }],
    ]
  ) {
    const { id } = dragHold(tag, pic);
    assert.equal(store.get(id).imagePath, undefined, `${tag}: no picture kept`);
    assert.equal(
      store.list().pending.find((a) => a.id === id).phoneReviewURL,
      undefined,
      `ASSERT_DRAG_REFUSED: ${tag} is not offered to the phone`,
    );
    await assert.rejects(review(id));
  }
  // A record that somehow carries both kinds of mark is never shown either.
  const both = dragHold("drag-both-marks", dragPicture);
  store.get(both.id).box = picture.box;
  assert.equal(
    store.list().pending.find((a) => a.id === both.id).phoneReviewURL,
    undefined,
    "ASSERT_DRAG_REFUSED: box and drag marks together are ambiguous",
  );
  await assert.rejects(review(both.id));
  const d = hold("press", "once");
  const p = await decision(d.id, (await review(d.id)).review);
  const outcomes = await Promise.allSettled([
    call("decision.finish", p),
    call("decision.finish", p),
  ]);
  assert.equal(outcomes.filter((x) => x.status === "fulfilled").length, 1);
  const e = hold("eval", "restart");
  const old = await decision(e.id, (await review(e.id)).review);
  phone = init();
  await assert.rejects(call("decision.finish", old));
  const f = hold("type", "claim-revoked");
  await call(
    "decision.finish",
    await decision(f.id, (await review(f.id)).review),
  );
  const claim = store.claimFill(f.id, f.action, undefined);
  assert.equal(claim.mayDispatch(), true);
  const stateFile = path.join(home, "phone-passkey.json"),
    beforeRevocation = fs.readFileSync(stateFile);
  await call("disable");
  assert.equal(claim.mayDispatch(), false);
  assert.equal(claim.settle("not-dispatched"), false);
  assert.equal(store.get(f.id).status, "cancelled");
  fs.writeFileSync(stateFile, beforeRevocation); // Restoring an old authorized file must not reverse revocation.
  assert.equal(store.get(d.id).status, "cancelled");
  assert.equal((await init().call("phone.status", {})).enabled, false);
  store.stop();
  console.log(
    "PASS: Mac-signed enrollment, verified persistent credential, fresh browser UV for review and decision, 13 one-off kinds consumed once.",
  );
  console.log(
    "PASS: standing/grant exclusions; missing/changed click image, replay/concurrent use, signed decline, restart, revocation refused or cancelled as expected.",
  );
  console.log(
    "PASS: a drag is reviewed with both marks and its decision bound to them; a lone box, half a drag or both kinds of mark are never offered.",
  );
} finally {
  await browser?.close();
  fs.rmSync(home, { recursive: true, force: true });
}
