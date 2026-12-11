// PHONE-DEVICE-SLOT broker checks. Pure Node: no browser, no socket, no tailnet. The enrollment is written as the
// broker persists it after a Mac-signed phone.enable (its WebAuthn path is covered by broker.test.mjs); everything
// here exercises the real createPhone, the real proof journal and the real approvals store.
import { deviceMessage, enrollmentMessage } from "./enrollment.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApprovals } from "../daemon/approvals.ts";
import { createProofVerifier } from "../daemon/proof.ts";
import { createPhone } from "./broker.mjs";
import { METHODS } from "../phone-web/src/broker.mjs";
import { describeCandidate, deviceLine } from "./device-cli.mjs";

const origin = "https://mac.example.ts.net:18493",
  IPHONE = "nFixturePhone1",
  IPAD = "nFixturePad22",
  OTHER = "nOtherNode333",
  config = { origin, nodeID: IPHONE };
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(["PASS", name]);
  } catch (e) {
    results.push(["FAIL", name, e?.message?.split("\n")[0]]);
  }
}
const home = fs.mkdtempSync(path.join(os.tmpdir(), "gaddi-device-slot-"));
const mac = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const stranger = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pub = path.join(home, "approver.pub");
fs.writeFileSync(pub, mac.publicKey.export({ format: "pem", type: "spki" }));
const proofs = createProofVerifier({ publicKeyPath: pub, usedPath: path.join(home, "used") });
let phone;
const store = createApprovals({ imageRoot: path.join(home, "approvals"), phoneURL: (a) => phone?.url(a) });
let revokes = 0;
const init = (cfg = config) =>
  createPhone({
    home,
    config: cfg,
    proofs,
    get: store.phoneRecord,
    resolve: (id, v) => store.resolveRemote(id, v, "phone-passkey"),
    revoke: () => {
      revokes++;
      store.revokeRemote("phone-passkey");
    },
    redact: (v) => v,
    ownerPublicKey: () => mac.publicKey,
  });
const call = (m, p = {}) => phone.call("phone." + m, p);
const signWith = (key, msg) => crypto.sign("sha256", Buffer.from(msg), key).toString("base64");
const enrollFile = path.join(home, "phone-passkey.json"),
  devicesFile = path.join(home, "phone-devices.json");

// Independent oracle for the enrollment format (mirrors the shipped broker at b2bdf2f, not the patched code).
function writeEnrollment(cfg = config, ts = Date.now()) {
  const scope = sha(JSON.stringify([cfg.origin, cfg.nodeID]));
  const c = {
    scope,
    id: crypto.randomBytes(16).toString("base64url"),
    key: crypto.randomBytes(77).toString("base64url"),
    user: crypto.randomBytes(32).toString("base64url"),
    counter: 0,
  };
  const comparison = sha(JSON.stringify(["gaddi-phone-credential-v1", scope, c.id, c.key, c.user]));
  const value = { ...c, proof: { ts, sig: signWith(mac.privateKey, enrollmentMessage(comparison, ts)) } };
  fs.writeFileSync(enrollFile, JSON.stringify(value));
  return value;
}
const deviceProof = (st, node, { key = mac.privateKey, ts = Date.now(), ...over } = {}) => {
  const msg = deviceMessage({
    origin: st.origin,
    primary: st.primary,
    node,
    credential: st.credential,
    generation: st.generation,
    ts,
    ...over,
  });
  return { ts, sig: signWith(key, msg) };
};
const oneShot = (tag) => {
  const action = { method: "press", url: "https://example.test/x", caller: "t", tag };
  return {
    id: store.hold({ kind: "press", oneShot: true, caller: "t", url: action.url, tab: 1, detail: "Enter", reason: "verb:send", action }).id,
    action,
  };
};

try {
  await check("live-disabled prior state: no enrollment -> no devices, add refused, revoke harmless", async () => {
    phone = init();
    const st = await call("status");
    assert.equal(st.enabled, false);
    assert.deepEqual(st.devices, []);
    assert.equal(st.credential, undefined);
    await assert.rejects(call("device.add", { nodeID: IPAD, proof: { ts: Date.now(), sig: "AA==" } }));
    const before = revokes;
    assert.deepEqual((await call("device.revoke")).devices, []);
    assert.equal(revokes, before, "revoking an absent slot withdraws nothing");
    assert.match(deviceLine(st), /not enabled/);
  });

  writeEnrollment();
  phone = init();
  const s0 = await call("status");
  await check("before: an existing iPhone enrollment loads unchanged; status keeps its fields; no device listed", async () => {
    assert.equal(s0.enabled, true);
    assert.equal(s0.origin, origin);
    assert.equal(s0.comparison, null);
    assert.equal(s0.ready, false);
    assert.deepEqual(s0.devices, []);
    assert.equal(s0.primary, IPHONE);
    assert.match(s0.credential, /^[a-f0-9]{64}$/);
    assert.match(s0.generation, /^[a-f0-9]{64}$/);
    assert.equal((await call("ready", config)).ready, true);
    await assert.rejects(call("ready", { origin, nodeID: IPAD }), "ready stays primary-only");
    assert.equal(fs.existsSync(devicesFile), false);
  });

  await check("the gateway can never call device methods (fixed method list)", () => {
    assert.equal(METHODS.some((m) => m.startsWith("phone.device") || m === "phone.enable" || m === "phone.disable"), false);
  });

  await check("wrong node / owner / scope: every mismatched proof is refused and grants nothing", async () => {
    const cases = [
      ["no proof", { nodeID: IPAD }],
      ["primary as second node", { nodeID: IPHONE, proof: deviceProof(s0, IPAD) }],
      ["malformed node", { nodeID: "../etc", proof: deviceProof(s0, IPAD) }],
      ["proof for another node", { nodeID: OTHER, proof: deviceProof(s0, IPAD) }],
      ["signed by a non-owner key", { nodeID: IPAD, proof: deviceProof(s0, IPAD, { key: stranger.privateKey }) }],
      ["another origin", { nodeID: IPAD, proof: deviceProof(s0, IPAD, { origin: "https://evil.example.ts.net:18493" }) }],
      ["another primary", { nodeID: IPAD, proof: deviceProof(s0, IPAD, { primary: OTHER }) }],
      ["another credential", { nodeID: IPAD, proof: deviceProof(s0, IPAD, { credential: sha("x") }) }],
      ["another generation", { nodeID: IPAD, proof: deviceProof(s0, IPAD, { generation: sha("y") }) }],
      ["stale timestamp", { nodeID: IPAD, proof: deviceProof(s0, IPAD, { ts: Date.now() - 120000 }) }],
    ];
    for (const [name, p] of cases) {
      await assert.rejects(call("device.add", p), undefined, name);
    }
    const ts = Date.now();
    // A correctly signed text naming the iPhone itself as the "second" node (built by substitution, since
    // deviceMessage refuses it): the broker must still refuse.
    const selfText = deviceMessage({ origin, primary: IPHONE, node: IPAD, credential: s0.credential, generation: s0.generation, ts })
      .replaceAll(IPAD, IPHONE);
    await assert.rejects(
      call("device.add", { nodeID: IPHONE, proof: { ts, sig: signWith(mac.privateKey, selfText) } }),
      undefined,
      "the paired iPhone is never a second device",
    );
    const enrollSig = signWith(mac.privateKey, enrollmentMessage(s0.credential, ts));
    await assert.rejects(
      call("device.add", { nodeID: IPAD, proof: { ts, sig: enrollSig } }),
      undefined,
      "an enrollment-domain signature is not a device proof",
    );
    assert.deepEqual((await call("status")).devices, []);
    assert.equal(fs.existsSync(devicesFile), false);
  });

  let added;
  await check("authority add: a fresh owner proof for the exact iPad adds exactly one node; replay refused", async () => {
    const proof = deviceProof(s0, IPAD);
    added = await call("device.add", { nodeID: IPAD, proof });
    assert.deepEqual(added.devices.map((d) => d.nodeID), [IPAD]);
    assert.equal(added.enabled, true);
    assert.equal(added.credential, s0.credential, "the iPhone credential is unchanged");
    assert.equal(added.generation, s0.generation);
    const saved = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
    assert.equal(saved.node, IPAD);
    assert.equal((fs.statSync(devicesFile).mode & 0o077), 0, "owner-only file");
    await assert.rejects(call("device.add", { nodeID: IPAD, proof }), undefined, "occupied slot / replay");
    await call("device.revoke");
    await assert.rejects(call("device.add", { nodeID: IPAD, proof }), undefined, "replay after revoke (journal)");
    added = await call("device.add", { nodeID: IPAD, proof: deviceProof(s0, IPAD) });
    assert.deepEqual(added.devices.map((d) => d.nodeID), [IPAD]);
    assert.match(deviceLine(added), new RegExp(IPAD));
  });

  await check("one slot only: a different second node needs an explicit revoke first", async () => {
    await assert.rejects(call("device.add", { nodeID: OTHER, proof: deviceProof(s0, OTHER) }));
    assert.deepEqual((await call("status")).devices.map((d) => d.nodeID), [IPAD]);
  });

  await check("after: restart keeps the verified slot; the enrollment file and its signed scope are byte-identical", async () => {
    const before = fs.readFileSync(enrollFile);
    phone = init();
    const st = await call("status");
    assert.deepEqual(st.devices.map((d) => d.nodeID), [IPAD]);
    assert.equal(st.credential, s0.credential);
    assert.deepEqual(fs.readFileSync(enrollFile), before);
  });

  await check("tampered slot file (node edited) is ignored; the iPhone stays enabled", async () => {
    const good = fs.readFileSync(devicesFile);
    fs.writeFileSync(devicesFile, JSON.stringify({ ...JSON.parse(good), node: OTHER }));
    phone = init();
    const st = await call("status");
    assert.equal(st.enabled, true);
    assert.deepEqual(st.devices, []);
    assert.equal(st.deviceProblem, "unverified");
    fs.writeFileSync(devicesFile, good);
    phone = init();
    assert.deepEqual((await call("status")).devices.map((d) => d.nodeID), [IPAD]);
  });

  await check("a different gateway primary (iPhone replaced in config) honours neither the old enrollment nor the slot", async () => {
    await assert.rejects(async () => init({ origin, nodeID: OTHER }), /could not be verified/);
  });

  await check("device revoke: slot gone, unspent phone approvals withdrawn, iPhone still enabled", async () => {
    const h = oneShot("pending-grant");
    store.resolveRemote(h.id, "grant", "phone-passkey");
    assert.equal(store.get(h.id).status, "granted");
    const slot = fs.readFileSync(devicesFile);
    assert.equal((await call("status", {secondNode: IPAD})).enabled, true);
    const st = await call("device.revoke");
    await assert.rejects(call("status", {secondNode: IPAD}), undefined, 'gateway cache cannot outlive broker revocation');
    assert.deepEqual(st.devices, []);
    assert.equal(st.enabled, true);
    assert.equal(store.get(h.id).status, "cancelled");
    assert.throws(() => store.consume(h.id, h.action));
    assert.equal(fs.existsSync(devicesFile), false);
    // Old signed state: restoring the revoked slot file does not bring the iPad back.
    fs.writeFileSync(devicesFile, slot);
    phone = init();
    const again = await call("status");
    assert.deepEqual(again.devices, []);
    assert.equal(again.deviceProblem, "revoked");
    assert.equal(again.enabled, true);
  });

  await check("re-enrollment: disable then pair again -> an old slot (even re-signed state restored) never survives", async () => {
    // Fresh slot on the current enrollment.
    let st = await call("status");
    await call("device.add", { nodeID: IPAD, proof: deviceProof(st, IPAD) });
    const slot = fs.readFileSync(devicesFile), enrollment = fs.readFileSync(enrollFile);
    st = await call("disable");
    assert.equal(st.enabled, false);
    assert.deepEqual(st.devices, []);
    assert.equal(fs.existsSync(devicesFile), false);
    // Restore both old files: the revocation journal refuses the enrollment; the slot is then stale.
    fs.writeFileSync(enrollFile, enrollment);
    fs.writeFileSync(devicesFile, slot);
    phone = init();
    st = await call("status");
    assert.equal(st.enabled, false);
    assert.deepEqual(st.devices, []);
    // A brand-new enrollment (new credential): the restored slot is for another credential and generation.
    writeEnrollment();
    phone = init();
    st = await call("status");
    assert.equal(st.enabled, true);
    assert.deepEqual(st.devices, []);
    assert.equal(st.deviceProblem, "stale");
    // Same credential re-signed later is a new generation as well.
    const e = JSON.parse(fs.readFileSync(enrollFile, "utf8"));
    await call("device.add", { nodeID: IPAD, proof: deviceProof(st, IPAD) });
    const slot2 = fs.readFileSync(devicesFile);
    const comparison = sha(JSON.stringify(["gaddi-phone-credential-v1", e.scope, e.id, e.key, e.user]));
    const ts2 = Date.now() + 1;
    fs.writeFileSync(enrollFile, JSON.stringify({ ...e, proof: { ts: ts2, sig: signWith(mac.privateKey, enrollmentMessage(comparison, ts2)) } }));
    fs.writeFileSync(devicesFile, slot2);
    phone = init();
    st = await call("status");
    assert.equal(st.enabled, true);
    assert.notEqual(st.generation, JSON.parse(slot2).generation);
    assert.deepEqual(st.devices, []);
    assert.equal(st.deviceProblem, "stale");
  });

  await check("operator CLI comparison: only an own, current, iOS node other than the iPhone and the Mac", () => {
    const peer = (id, o = {}) => ({ ID: id, HostName: "iPad", DNSName: "ipad.tailnet.ts.net.", OS: "iOS", UserID: 7, InNetworkMap: true, Online: true, ...o });
    const ts = (p) => ({ BackendState: "Running", Self: { ID: "nMacNode1", UserID: 7 }, Peer: { a: peer(IPHONE, { HostName: "iPhone" }), b: p } });
    const text = describeCandidate(ts(peer(IPAD)), { node: IPAD, primary: IPHONE });
    assert.match(text, /Device to add: +iPad \(ipad\)/);
    assert.match(text, /SAME passkey/);
    assert.match(text, /stays paired/);
    assert.doesNotMatch(text, /WARNING/);
    assert.match(describeCandidate(ts(peer(IPAD, { HostName: "studio", DNSName: "studio.t.ts.net." })), { node: IPAD, primary: IPHONE }), /WARNING/);
    const bad = [
      [ts(peer(IPAD, { UserID: 8 })), IPAD, /another Tailscale user/],
      [ts(peer(IPAD, { OS: "macOS" })), IPAD, /not iPadOS/],
      [ts(peer(IPAD, { Expired: true })), IPAD, /not current/],
      [ts(peer(IPAD, { InNetworkMap: false })), IPAD, /not current/],
      [ts(peer(IPAD)), OTHER, /No node/],
      [ts(peer(IPAD)), IPHONE, /paired iPhone/],
      [ts(peer(IPAD)), "nMacNode1", /this Mac/],
      [ts(peer(IPAD)), "bogus", /stable node ID/],
      [{ ...ts(peer(IPAD)), BackendState: "Stopped" }, IPAD, /not running/],
    ];
    for (const [st, node, re] of bad) assert.throws(() => describeCandidate(st, { node, primary: IPHONE }), re);
  });
  await check("operator CLI is owner-led: without an interactive Terminal, add and revoke send no device request", async () => {
    const { execFile } = await import("node:child_process");
    const net = await import("node:net");
    const sock = path.join(home, "cli.sock"), seen = [];
    const server = net.createServer((c) => {
      c.setEncoding("utf8");
      c.once("data", (d) => {
        const q = JSON.parse(d.split("\n")[0]);
        seen.push(q.method);
        c.end(JSON.stringify({ id: q.id, result: { ...s0, enabled: true, devices: [] } }) + "\n");
      });
    });
    await new Promise((r) => server.listen(sock, r));
    try {
      for (const args of [["device-add", "--node", IPAD], ["device-revoke"]]) {
        const out = await new Promise((resolve) =>
          execFile(process.execPath, [path.join(import.meta.dirname, "manage.mjs"), ...args], {
            env: { ...process.env, GADDI_SOCKET: sock, GADDI_HOME: home },
          }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stderr })).stdin.end()
        );
        assert.equal(out.code, 1, args[0]);
        assert.match(out.stderr, /yourself in Terminal/);
      }
      assert.deepEqual(seen, ["phone.status", "phone.status"]);
    } finally {
      server.close();
    }
  });
} finally {
  store.stop();
  fs.rmSync(home, { recursive: true, force: true });
}
for (const r of results) console.log(r.join("  "));
const failed = results.filter((r) => r[0] === "FAIL").length;
console.log(`${results.length - failed}/${results.length} device-slot broker checks passed${failed ? `, ${failed} FAILED` : ""}`);
process.exit(failed ? 1 : 0);
