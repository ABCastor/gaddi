// Owner-run physical acceptance: real Gaddi hold against a temporary loopback-only page. No emails or payments.
import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { socketRequest } from "../shared/socket.ts";
const socket = process.env.GADDI_SOCKET ||
  path.join(os.homedir(), "Library/Application Support/Gaddi/gaddi.sock");
const rpc = (method, params = {}) =>
  socketRequest(socket, {
    id: crypto.randomUUID(),
    method,
    params: {
      ...params,
      caller: "gaddi-phone-acceptance",
      why:
        "Verify one pictured iPhone approval. This local button only changes a counter.",
    },
  }, 30000);
const slug = "/" + crypto.randomUUID();
let clicks = 0, tab, id;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = http.createServer((q, r) => {
  r.setHeader("Cache-Control", "no-store");
  if (q.url === slug && q.method === "GET") {
    r.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    );
    r.setHeader("Content-Type", "text/html");
    r.end(
      `<meta charset=utf-8><title>Gaddi phone check</title><style>body{font:20px system-ui;color:#18342b;background:#f4f3ed;margin:3rem}button{padding:1rem;font:inherit}</style><h1>Phone approval check</h1><p>No message will be sent. This button updates only this temporary page.</p><button id="one">Send test receipt</button><p id="status">Waiting</p><script>one.onclick=async()=>{one.disabled=true;const r=await fetch(location.pathname+'/receipt',{method:'POST'});document.querySelector('#status').textContent=await r.text();}</script>`,
    );
  } else if (
    q.method === "POST" && q.url === slug + "/receipt" &&
    q.headers.origin === "http://" + q.headers.host
  ) {
    clicks++;
    r.end("Clicked " + clicks + " time(s)");
  } else {
    r.writeHead(404);
    r.end();
  }
});
try {
  const st = await rpc("phone.status");
  if (!st.enabled || !st.ready) {
    throw Error("Pair the phone first and check gateway status.");
  }
  await new Promise((ok, no) => {
    server.once("error", no);
    server.listen(0, "127.0.0.1", ok);
  });
  const o = await rpc("open", {
    url: `http://127.0.0.1:${server.address().port}${slug}`,
    group: "Gaddi phone check",
    foreground: false,
  });
  tab = o.id ?? o.tab;
  if (!Number.isSafeInteger(tab)) throw Error("No fixture tab");
  // Wait only on the owned tab to finish loading. Never substitute another tab or retry a possibly dispatched click.
  await rpc("wait", { tab, selector: "#one", timeout: 8000 });
  const action = { tab, selector: "#one" };
  try {
    await rpc("click", action);
    throw Error(
      "The local test did not require approval under the current policy; no phone proof claimed.",
    );
  } catch (e) {
    if (e.raw?.code !== "held" || !e.raw.approval?.id) throw e;
    id = e.raw.approval.id;
  }
  console.log(
    "On your iPhone, switch off Wi-Fi for this test, keep Tailscale connected, and open the Telegram Review button in Chrome. Unlock, inspect the outlined Send test receipt button, then approve once.",
  );
  let granted = false;
  for (let i = 0; i < 300; i++) {
    const rows = await rpc("approvals.list"),
      a = rows.pending.find((r) => r.id === id);
    if (!a) throw Error("Request expired, was cancelled, or was declined.");
    if (a.status === "granted") {
      if (a.by !== "phone-passkey") {
        throw Error("Not approved with the phone passkey; no test click sent.");
      }
      granted = true;
      break;
    }
    await sleep(2000);
  }
  if (!granted) throw Error("No phone confirmation received before timeout.");
  await rpc("click", { ...action, approval: id });
  for (let i = 0; i < 25 && !clicks; i++) await sleep(100);
  const rows = await rpc("approvals.list");
  if (
    clicks !== 1 ||
    !rows.recent.some((a) =>
      a.id === id && a.by === "phone-passkey" && a.status === "used"
    )
  ) throw Error("No verified single-click receipt.");
  console.log(
    "PASS: Gaddi recorded a consumed phone-passkey decision, and the sample page received exactly one click.",
  );
} catch (e) {
  console.error("Gaddi phone check:", e.message);
  process.exitCode = 1;
} finally {
  if (id) await rpc("approval.cancel", { id }).catch(() => {});
  if (Number.isSafeInteger(tab)) {
    await rpc("close", { tabs: [tab] }).catch(() => {});
  }
  server.closeAllConnections();
  if (server.listening) await new Promise((r) => server.close(r));
}
