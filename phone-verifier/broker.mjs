// Optional broker module. Authority comes from a verified WebAuthn assertion, never the web gateway or Telegram.
import { deviceMessage, enrollmentMessage, NODE_ID } from "./enrollment.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
const random = () => crypto.randomBytes(32).toString("hex");
const fail = () => {
  throw Error(
    "Phone request unavailable. Reopen the current review link or check pairing on the Mac.",
  );
};
function persisted(file, data) {
  const tmp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
// DRAG-PICTURE: a click is reviewable only with exactly one kind of mark: a target `box`, or a drag's two marks (where it
// picks up and where it lets go). Both, neither, or half a drag is never shown as the action.
const isBox = (b) =>
  !!b && typeof b === "object" &&
  ["x", "y", "width", "height"].every((k) => Number.isFinite(b[k]));
const marked = (a) =>
  a.drag === undefined
    ? isBox(a.box)
    : a.box === undefined && !!a.drag && isBox(a.drag.from) &&
      isBox(a.drag.to);
function client(response) {
  const encoded = response?.response?.clientDataJSON;
  if (typeof encoded !== "string" || encoded.length > 12000) fail();
  const d = JSON.parse(Buffer.from(encoded, "base64url"));
  if (
    (d.crossOrigin !== undefined && d.crossOrigin !== false) ||
    d.topOrigin !== undefined
  ) fail();
  return d;
}
export function createPhone(
  {
    home,
    config,
    proofs,
    get,
    resolve,
    revoke,
    redact,
    ownerPublicKey,
    clock = Date.now,
  },
) {
  const { origin, nodeID } = config,
    rpID = new URL(origin).hostname,
    epoch = random();
  if (
    new URL(origin).origin !== origin ||
    new URL(origin).protocol !== "https:" || !rpID.endsWith(".ts.net") ||
    !/^n[A-Za-z0-9]{3,48}$/.test(nodeID)
  ) fail();
  const file = path.join(home, "phone-passkey.json"),
    devicesFile = path.join(home, "phone-devices.json");
  let active, pair, register, device, deviceProblem, lease = 0;
  const tickets = new Map(),
    reviews = new Map(),
    scope = sha(JSON.stringify([origin, nodeID]));
  const cmp = (c) =>
    sha(
      JSON.stringify(["gaddi-phone-credential-v1", scope, c.id, c.key, c.user]),
    );
  const message = enrollmentMessage;
  const revocation = (a) => sha("phone.revoked|" + cmp(a) + "|" + a.proof.ts);
  // The creation identity of one signed enrollment: re-enrolling (even the same credential) yields a new generation,
  // so a second-device record signed for an earlier enrollment can never be honoured again.
  const generation = (a) =>
    sha(JSON.stringify(["gaddi-phone-generation-v1", cmp(a), a.proof.ts, sha(a.proof.sig)]));
  const deviceRevocation = (d) =>
    sha("phone.device.revoked|" + d.node + "|" + d.generation + "|" + d.proof.ts);
  const deviceText = (a, node, ts) =>
    deviceMessage({ origin, primary: nodeID, node, credential: cmp(a), generation: generation(a), ts });
  try {
    const a = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      typeof a.id !== "string" || typeof a.key !== "string" ||
      a.scope !== scope || typeof a.proof?.sig !== "string" ||
      !Number.isSafeInteger(a.proof.ts) ||
      !crypto.verify(
        "sha256",
        Buffer.from(message(cmp(a), a.proof.ts)),
        ownerPublicKey(),
        Buffer.from(a.proof.sig, "base64"),
      )
    ) fail();
    if (!proofs.wasSpent(revocation(a))) active = a;
  } catch (e) {
    if (e.code !== "ENOENT") {
      throw Error(
        "Saved phone enrollment could not be verified; phone approval remains off.",
      );
    }
  }
  // PHONE-DEVICE-SLOT load. Invariant: a saved second device is honoured only while the exact enrollment it was signed
  // for is active, under this origin and primary node, with a valid owner signature over deviceMessage, and not
  // journalled as revoked. Anything else leaves the iPhone exactly as before and the second device off.
  try {
    const d = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
    if (!active) deviceProblem = "stale";
    else if (
      d?.v !== 1 || d.origin !== origin || d.primary !== nodeID ||
      typeof d.node !== "string" || !NODE_ID.test(d.node) || d.node === nodeID ||
      typeof d.proof?.sig !== "string" || !Number.isSafeInteger(d.proof.ts)
    ) deviceProblem = "unverified";
    else if (d.credential !== cmp(active) || d.generation !== generation(active)) {
      deviceProblem = "stale";
    } else if (
      !crypto.verify(
        "sha256",
        Buffer.from(deviceText(active, d.node, d.proof.ts)),
        ownerPublicKey(),
        Buffer.from(d.proof.sig, "base64"),
      )
    ) deviceProblem = "unverified";
    else if (proofs.wasSpent(deviceRevocation(d))) deviceProblem = "revoked";
    else device = d;
  } catch (e) {
    if (e.code !== "ENOENT") deviceProblem = "unverified";
  }
  function prune() {
    for (const m of [tickets, reviews]) {
      for (const [k, v] of m) if (v.until <= clock()) m.delete(k);
    }
  }
  function insert(m, key, v) {
    prune();
    if (m.size >= 128) fail();
    m.set(key, v);
  }
  function snapshot(id) {
    if (!/^[a-f0-9]{16}$/.test(id)) fail();
    const a = get(id);
    if (
      !a || a.status !== "pending" || a.kind === "grant" ||
      typeof a.actionHash !== "string" || Date.parse(a.expiresAt) <= clock()
    ) fail();
    let jpeg;
    if (a.imagePath) {
      const f = path.join(home, "approvals", id + ".jpg");
      if (a.imagePath !== f) fail();
      const fd = fs.openSync(
        f,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
      );
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > 1050000 || st.size < 4) fail();
        jpeg = fs.readFileSync(fd);
        if (sha(jpeg) !== a.captureHash) fail();
      } finally {
        fs.closeSync(fd);
      }
    }
    if (a.kind === "click" && (!jpeg || !marked(a))) fail();
    if (jpeg && (a.box !== undefined || a.drag !== undefined) && !marked(a)) fail();
    const view = redact({
      id: a.id,
      kind: a.kind,
      holdKind: a.holdKind,
      url: a.url,
      detail: a.detail,
      reason: a.reason,
      atStake: a.atStake,
      context: a.context,
      caller: a.caller,
      expiresAt: a.expiresAt,
      box: jpeg ? a.box : undefined,
      // DRAG-PICTURE: both marks are in the view, so the review and decision digest bind both ends of the drag.
      drag: jpeg ? a.drag : undefined,
    });
    return {
      view,
      jpeg,
      digest: sha(
        JSON.stringify([
          epoch,
          a.actionHash,
          a.tab,
          a.targetSelector,
          view,
          jpeg ? sha(jpeg) : null,
        ]),
      ),
    };
  }
  function status() {
    return {
      origin,
      enabled: !!active,
      comparison: pair?.until > clock() ? pair.comparison : null,
      ready: !!active && lease > clock(),
      // The only source of the gateway's second-node allowlist. Empty unless a verified slot belongs to `active`.
      devices: active && device ? [{ nodeID: device.node, since: device.proof.ts }] : [],
      ...(active
        ? { primary: nodeID, credential: cmp(active), generation: generation(active) }
        : {}),
      ...(deviceProblem ? { deviceProblem } : {}),
    };
  }
  // Removes the second device only. The iPhone enrollment is untouched. Because both devices share one credential,
  // a decision cannot be attributed to a device, so every unspent phone approval and open review is withdrawn too.
  function dropDevice() {
    const previous = device;
    device = deviceProblem = undefined;
    reviews.clear();
    tickets.clear();
    try {
      try {
        if (previous) proofs.spend([deviceRevocation(previous)]);
      } finally {
        fs.rmSync(devicesFile, { force: true });
      }
    } finally {
      if (previous) revoke();
    }
  }
  function url(a) {
    return active && lease > clock() && a.status === "pending" &&
        (a.kind !== "click" || (a.imagePath && marked(a)))
      ? origin + "/r/" + a.id
      : undefined;
  }
  function stop() {
    const previous = active;
    active = pair = register = undefined;
    reviews.clear();
    tickets.clear();
    try {
      // Revoking the enrollment also ends any second-device membership; it is journalled before files go.
      dropDevice();
    } finally {
      try {
        // Persist invalidation of this exact signed enrollment, even if an old enrollment backup reappears.
        try {
          if (previous) proofs.spend([revocation(previous)]);
        } finally {
          fs.rmSync(file, { force: true });
        }
      } finally {
        revoke();
      }
    }
    return status();
  }
  async function authOptions(id, stage, review, verb) {
    if (!active) fail();
    const a = active, s = snapshot(id);
    if (stage === "decision") {
      const r = reviews.get(review);
      if (
        !r || r.id !== id || r.digest !== s.digest || r.until <= clock() ||
        !["grant", "deny"].includes(verb)
      ) fail();
    }
    const opts = await generateAuthenticationOptions({
      rpID,
      allowCredentials: [{ id: a.id }],
      userVerification: "required",
    });
    if (active !== a) fail();
    insert(tickets, opts.challenge, {
      id,
      stage,
      review,
      verb,
      digest: s.digest,
      a,
      until: Math.min(clock() + 90000, Date.parse(s.view.expiresAt)),
    });
    return opts;
  }
  async function check(id, response, stage, review, verb) {
    if (
      !active || response?.id !== active.id ||
      typeof response?.response?.clientDataJSON !== "string" ||
      response.response.clientDataJSON.length > 12000
    ) fail();
    let challenge;
    try {
      challenge = client(response).challenge;
    } catch {
      fail();
    }
    const t = tickets.get(challenge);
    tickets.delete(challenge);
    if (
      !t || t.a !== active || t.id !== id || t.stage !== stage ||
      t.review !== review || t.verb !== verb || t.until <= clock() ||
      response.response.userHandle &&
        response.response.userHandle !== active.user
    ) fail();
    const a = active;
    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: a.id,
        publicKey: Buffer.from(a.key, "base64url"),
        counter: a.counter ?? 0,
      },
      requireUserVerification: true,
    });
    const s = snapshot(id);
    if (
      !result.verified || active !== a || s.digest !== t.digest ||
      t.until <= clock()
    ) fail();
    const count = result.authenticationInfo.newCounter;
    if ((a.counter || count) && count <= (a.counter ?? 0)) fail();
    if (count) {
      persisted(file, { ...a, counter: count });
      a.counter = count;
    }
    return s;
  }
  async function call(method, p) {
    // Gateway membership caches may outlive revocation. Check the actual signed slot here, including across awaits.
    const slot = device;
    const guard = () => { if (p?.secondNode !== undefined && (!slot || device !== slot || slot.node !== p.secondNode)) fail(); };
    guard();
    switch (method) {
      case "phone.status":
        return status();
      case "phone.ready":
        if (p.origin !== origin || p.nodeID !== nodeID) fail();
        lease = clock() + 30000;
        return status();
      case "phone.register.options": {
        if (active) fail();
        const user = crypto.randomBytes(32);
        const o = await generateRegistrationOptions({
          rpName: "Gaddi approvals",
          rpID,
          userName: "Gaddi owner",
          userID: user,
          attestationType: "none",
          authenticatorSelection: {
            residentKey: "required",
            userVerification: "required",
          },
          supportedAlgorithmIDs: [-7],
        });
        register = {
          ch: o.challenge,
          user: user.toString("base64url"),
          until: clock() + 90000,
        };
        return o;
      }
      case "phone.register.finish": {
        const r = register;
        register = undefined;
        if (active || !r || r.until <= clock()) fail();
        client(p.response);
        const v = await verifyRegistrationResponse({
          response: p.response,
          expectedChallenge: r.ch,
          expectedOrigin: origin,
          expectedRPID: rpID,
          requireUserVerification: true,
          supportedAlgorithmIDs: [-7],
        });
        if (!v.verified || active || r.until <= clock()) fail();
        const c = v.registrationInfo.credential;
        const value = {
          scope,
          id: c.id,
          key: Buffer.from(c.publicKey).toString("base64url"),
          user: r.user,
          counter: c.counter,
        };
        pair = { value, comparison: cmp(value), until: clock() + 180000 };
        return { comparison: pair.comparison };
      }
      case "phone.enable": {
        if (
          active || !pair || pair.until <= clock() ||
          p.comparison !== pair.comparison
        ) fail();
        proofs.verify(p.proof, message(pair.comparison, p.proof?.ts));
        const value = { ...pair.value, proof: p.proof };
        persisted(file, value);
        active = value;
        pair = undefined;
        return status();
      }
      case "phone.disable":
        return stop();
      case "phone.device.add": {
        // Owner-led only: a fresh Touch ID signature over deviceMessage for this exact node, origin, credential and
        // generation. One slot: replacing the iPad needs an explicit revoke first, so no old membership carries over.
        const a = active;
        if (
          !a || device || typeof p.nodeID !== "string" || !NODE_ID.test(p.nodeID) ||
          p.nodeID === nodeID
        ) fail();
        proofs.verify(p.proof, deviceText(a, p.nodeID, p.proof?.ts));
        if (active !== a || device) fail();
        const value = {
          v: 1,
          origin,
          primary: nodeID,
          node: p.nodeID,
          credential: cmp(a),
          generation: generation(a),
          proof: { ts: p.proof.ts, sig: p.proof.sig },
        };
        persisted(devicesFile, value);
        device = value;
        deviceProblem = undefined;
        return status();
      }
      case "phone.device.revoke":
        // Only removes authority, so like phone.disable it needs no signature.
        dropDevice();
        return status();
      case "phone.review.options":
        return authOptions(p.id, "read");
      case "phone.review.open": {
        const s = await check(p.id, p.response, "read");
        guard();
        const review = random();
        insert(reviews, review, {
          id: p.id,
          digest: s.digest,
          until: Math.min(clock() + 120000, Date.parse(s.view.expiresAt)),
        });
        return {
          ...s.view,
          ...(s.jpeg ? { jpeg: s.jpeg.toString("base64") } : {}),
          review,
        };
      }
      case "phone.decision.options":
        return authOptions(p.id, "decision", p.review, p.verb);
      case "phone.decision.finish": {
        const s = await check(p.id, p.response, "decision", p.review, p.verb);
        guard();
        const r = reviews.get(p.review);
        reviews.delete(p.review);
        if (
          !active || !r || r.id !== p.id || s.digest !== r.digest ||
          snapshot(p.id).digest !== r.digest || r.until <= clock() ||
          !["grant", "deny"].includes(p.verb)
        ) fail();
        proofs.spend([sha(`phone|${epoch}|${p.review}`)]);
        const row = resolve(p.id, p.verb);
        return { status: row.status, fingerprint: cmp(active).slice(0, 16) };
      }
      default:
        fail();
    }
  }
  return { url, call };
}
