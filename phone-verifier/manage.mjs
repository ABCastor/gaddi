#!/usr/bin/env node
// Owner-only local UI. A phone registration is inert until the owner compares both screens and signs it on the Mac.
import { enrollmentMessage } from "./enrollment.mjs";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
const socket = process.env.GADDI_SOCKET ||
  path.join(
    process.env.GADDI_HOME ||
      path.join(os.homedir(), "Library/Application Support/Gaddi"),
    "gaddi.sock",
  );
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
  if (!["status", "pair", "revoke"].includes(op)) {
    throw Error("Use status, pair or revoke");
  }
  const a = await rpc("phone.status");
  if (op === "status") {
    console.log(
      a.enabled ? "Phone credential enrolled." : "No enabled phone credential.",
      a.ready
        ? "Private gateway is ready."
        : "Private gateway is not advertising review links.",
    );
  } else if (op === "revoke") {
    await rpc("phone.disable");
    console.log("Phone approvals revoked.");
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
      const sig = execFileSync(
        path.join(os.homedir(), "Applications/Gaddi.app/Contents/MacOS/Gaddi"),
        ["--sign", msg],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 60000,
        },
      ).trim();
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
