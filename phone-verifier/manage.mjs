#!/usr/bin/env node
// Owner-only local UI. A phone registration is inert until the owner compares both screens and signs it on the Mac.
import { deviceMessage, enrollmentMessage } from "./enrollment.mjs";
import { describeCandidate, deviceLine } from "./device-cli.mjs";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
const home = process.env.GADDI_HOME ||
  path.join(os.homedir(), "Library/Application Support/Gaddi");
const socket = process.env.GADDI_SOCKET || path.join(home, "gaddi.sock");
// The owner's Touch ID: the installed Gaddi app shows `msg` and signs it only after biometric confirmation.
const sign = (msg) =>
  execFileSync(
    path.join(os.homedir(), "Applications/Gaddi.app/Contents/MacOS/Gaddi"),
    ["--sign", msg],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 60000,
    },
  ).trim();
const tailscaleStatus = () => {
  let bin = "/opt/homebrew/bin/tailscale";
  try {
    const c = JSON.parse(
      fs.readFileSync(path.join(home, "phone-web-config.json"), "utf8"),
    );
    if (typeof c.tailscale === "string" && path.isAbsolute(c.tailscale)) {
      bin = c.tailscale;
    }
  } catch { /* default path */ }
  return JSON.parse(
    execFileSync(bin, ["status", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10000,
      maxBuffer: 4 * 1024 * 1024,
    }),
  );
};
async function rpc(method, params = {}) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(socket);
    s.setTimeout(8000, () => s.destroy(Error("Timed out")));
    s.on("error", reject);
    let line = "";
    s.setEncoding("utf8");
    s.once(
      "connect",
      () => s.write(JSON.stringify({ id: 1, method, params }) + "\n"),
    );
    s.on("data", (d) => {
      line += d;
      if (line.length > 16384) {
        s.destroy(Error("Invalid reply"));
        return;
      }
      if (line.includes("\n")) {
        s.destroy();
        try {
          const v = JSON.parse(line.split("\n")[0]);
          if (v.error) throw Error("Broker refused the operation");
          resolve(v.result);
        } catch (e) {
          reject(e);
        }
      }
    });
    s.on("close", () => reject(Error("Broker disconnected")));
  });
}
try {
  const op = process.argv[2];
  if (!["status", "pair", "revoke", "device-add", "device-revoke"].includes(op)) {
    throw Error("Use status, pair, revoke, device-add --node n… or device-revoke");
  }
  const a = await rpc("phone.status");
  if (op === "status") {
    console.log(
      a.enabled ? "Phone credential enrolled." : "No enabled phone credential.",
      a.ready
        ? "Private gateway is ready."
        : "Private gateway is not advertising review links.",
    );
    console.log(deviceLine(a));
  } else if (op === "device-revoke") {
    // Owner-led: only from an interactive Terminal. Removing the iPad never touches the iPhone enrollment.
    if (!process.stdin.isTTY) throw Error("Run device-revoke yourself in Terminal.");
    const st = await rpc("phone.device.revoke");
    if (st.devices?.length) throw Error("The iPad is still listed; check Gaddi.");
    console.log(
      "iPad removed. Any unspent phone approvals were withdrawn. " +
        (st.enabled ? "Your iPhone stays paired." : "No phone is paired."),
    );
  } else if (op === "device-add") {
    // PHONE-DEVICE-SLOT: owner-led only. Interactive Terminal, a plain-language comparison of the exact node from the
    // live tailnet map, a typed confirmation, then Touch ID over the domain-separated device message.
    const i = process.argv.indexOf("--node"),
      node = i > 2 ? process.argv[i + 1] : undefined;
    if (
      !process.stdin.isTTY || !a.origin ||
      !/^https:\/\/[a-z0-9.-]+\.ts\.net(?::\d+)?$/.test(a.origin)
    ) {
      throw Error("Add the iPad yourself in Terminal with the private gateway configured.");
    }
    if (!a.enabled || !a.primary || !a.credential || !a.generation) {
      throw Error("Pair the iPhone first. The iPad can only reuse that same passkey.");
    }
    if (a.devices?.length) {
      throw Error("An iPad is already added. Run device-revoke first to replace it.");
    }
    console.log(describeCandidate(tailscaleStatus(), { node, primary: a.primary }));
    console.log(
      "Before you confirm: open Chrome on the iPad and check that Settings > Password Manager (or iCloud Keychain)",
    );
    console.log(
      "lists the Gaddi passkey. If it does not, stop here: the iPad will be refused until the passkey syncs.",
    );
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (
        (await rl.question('Only if this is YOUR iPad, type "add ipad": ')).trim() !==
          "add ipad"
      ) throw Error("Cancelled. Nothing changed.");
    } finally {
      rl.close();
    }
    const b = await rpc("phone.status");
    if (b.credential !== a.credential || b.generation !== a.generation || b.devices?.length) {
      throw Error("Pairing changed while you were confirming. Nothing changed; start again.");
    }
    const ts = Date.now();
    const msg = deviceMessage({
      origin: b.origin,
      primary: b.primary,
      node,
      credential: b.credential,
      generation: b.generation,
      ts,
    });
    const st = await rpc("phone.device.add", { nodeID: node, proof: { ts, sig: sign(msg) } });
    if (st.devices?.[0]?.nodeID !== node) throw Error("No receipt for the iPad.");
    console.log(
      "iPad added. Open a Gaddi review link in Chrome on it to check. Your iPhone is unchanged.",
    );
  } else if (op === "revoke") {
    await rpc("phone.disable");
    console.log("Phone approvals revoked, including any added iPad.");
  } else {
    if (
      !process.stdin.isTTY || !a.origin ||
      !/^https:\/\/[a-z0-9.-]+\.ts\.net(?::\d+)?$/.test(a.origin)
    ) {
      throw Error(
        "Start pairing in Terminal with the private gateway configured.",
      );
    }
    if (a.enabled) {
      throw Error(
        "Already paired. Revoke the current phone before replacing it.",
      );
    }
    console.log(
      "On your iPhone, use Chrome to open " + a.origin +
        "/enroll and create the Gaddi passkey.",
    );
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      await rl.question(
        "When Chrome shows a comparison code, press Return here. ",
      );
      const b = await rpc("phone.status");
      if (!/^[a-f0-9]{64}$/.test(b.comparison)) {
        throw Error(
          "No current registration candidate. Start again on the iPhone.",
        );
      }
      const short = b.comparison.match(/.{4}/g).join(" ");
      console.log("Mac comparison code: " + short);
      if (
        (await rl.question(
          "Only if the iPhone shows the same comparison code, type pair: ",
        )).trim() !== "pair"
      ) throw Error("Cancelled. No credential enabled.");
      const ts = Date.now();
      const msg = enrollmentMessage(b.comparison, ts);
      const sig = sign(msg);
      const status = await rpc("phone.enable", {
        comparison: b.comparison,
        proof: { ts, sig },
      });
      if (!status.enabled) throw Error("No enrollment receipt");
      console.log(
        "Phone credential enrolled. Closing this Terminal does not revoke it.",
      );
    } finally {
      rl.close();
    }
  }
} catch (e) {
  console.error("Gaddi:", e.message);
  process.exitCode = 1;
}
