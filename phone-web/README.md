# Gaddi phone review gateway (`phone-web/`)

A small HTTPS page server that lets the enrolled iPhone, in **Chrome**, see one held Gaddi request and answer it once with
a passkey. It owns transport, pages and enrollment/review UX only. Every trust decision (WebAuthn verification, review
binding, expiry, one-use, revocation, enable) is in the broker. Node ≥ 22, ESM, no dependencies.

## Route chosen

**The gateway terminates TLS itself on the Mac's own tailnet IPs, on a dedicated port (default 8447), with the Mac's
tailnet certificate (`tailscale cert`).** It is not behind `tailscale serve`:

| Option | Why not |
|---|---|
| `tailscale serve unix:/…sock` | Tailscale documents that serving a Unix socket requires root; the brief forbids privilege escalation. |
| `tailscale serve` → loopback port | The backend sees 127.0.0.1. Serve's identity headers name the *user*, not the device (Mac and phone are the same user), and the docs say any local process can forge them. Brief: no loopback or header trust. |
| Tailscale Service (own hostname) | Host must be tag-owned; tagging the Mac is an owner/admin change. |
| Funnel | Public. Never. |

A direct listener on `100.x`/`fd7a:…` is reachable only over WireGuard, so the kernel's peer address *is* the tailnet
node. `tailscale whois` on that address must return exactly the configured stable node ID, authorized, unexpired, and
whose own address list contains that IP. Funnel cannot reach it, because Funnel only forwards Serve-configured ports;
startup refuses if Serve or Funnel already claims the port.

**RP ID caveat, stated plainly:** the origin is `https://<mac>.<tailnet>.ts.net:8447`. Today that host also serves
other things through Serve (ports 443, 8443, 9443 and 10443 on 11 Dec). WebAuthn RP IDs ignore ports, so those sibling
origins share the RP ID and **are not isolated from it**. A sibling page could start a passkey prompt for this RP ID.
What keeps that harmless is the broker: it must accept only `clientDataJSON.origin === <exact origin with port>`, plus
its own challenge. The broker must reject an assertion made on any sibling origin. This gateway sets no cookies and
stores nothing, so sibling pages have nothing on this origin to read or ride.

## Request path (each step fails closed)

1. TLS: SNI and `Host` must equal the configured host (and port) → else 421.
2. Identity: kernel peer IP → `tailscale whois` → configured `nodeID` → else 403 *"This page only opens on the enrolled
   phone."*, and the broker is never called. `X-Forwarded-For`, `Forwarded` and `Tailscale-User-*` are never read.
3. Fixed routes only: `GET /r/<16 hex>` and `GET /enroll` serve one static shell; `/app.js`, `/app.css`, `/icon.svg`.
   Canonical paths only (no query, no dot segments).
4. API: `POST /api/<name>`, same `Origin`, `Sec-Fetch-Site: same-origin` when sent, JSON, ≤ 64 KB. Each name maps to
   one broker method with params rebuilt from validated fields (ids `^[0-9a-f]{16}$`, review `^[0-9a-f]{64}$`, verb
   `grant|deny`, credentials rebuilt from standard WebAuthn JSON fields only):

   | Browser | Broker |
   |---|---|
   | `status` | `phone.status {}` → `{enabled}` (true only if broker origin equals ours) |
   | `register/options`, `register/finish {response}` | `phone.register.options {}`, `phone.register.finish {response}` → `{comparison}` |
   | `review/options {id}`, `review/open {id,response}` | `phone.review.options {id}`, `phone.review.open {id,response}` |
   | `decision/options {id,review,verb}`, `decision/finish {id,review,verb,response}` | same names → `{status}` |

   Nothing else can be called (`src/broker.mjs` has a fixed method list). Broker errors return only their `code`.
5. Every response: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, strict CSP (`script-src 'self'`, no
   inline script or style, `img-src 'self' blob:`), `frame-ancestors 'none'`, nosniff, COOP/CORP same-origin.
6. Logs: one JSON line per request with route class, status and ms. Never ids, bodies, keys, node names or images.

Runner (`bin/phone-web.mjs`): validate config → `tailscale status` (host is this Mac, listen IPs are this Mac's,
`nodeID` is another node of the tailnet) → Serve/Funnel do not claim the port → cert covers host, key is 0600 → bind →
then `phone.ready {origin,nodeID}` immediately and every 10 s. If `phone.status.origin` differs from ours, every
request returns 503 and `ready` is not sent. The cert is renewed daily (`tailscale cert --min-validity 720h`) and
hot-reloaded.

## Page behaviour

- **Locked:** `/r/<id>` shows only "A request is waiting for you" and *Unlock with passkey*. Before unlock the only
  API call is `status`; no request data exists in the page.
- **Unlocked:** source (chat/project from `context`, in machine teal), the exact action as the title, site host + full
  URL, the real JPEG (shown from a `blob:` URL) with the orange target box, *If you approve* (`atStake`), *The agent
  says* (`reason`, quoted, teal = agent's words), countdown to `expiresAt`. *Deny* and *Approve once* each take a fresh
  passkey assertion (`decision/options` → `get()` → `decision/finish`).
- **Drag:** the screenshot shows where it picks up (solid box, 1) and where it lets go (dashed box, 2), with an arrow
  from 1 to 2. Both marks come from the broker's `drag: {from, to}`; the gateway passes them together or not at all.
- **Click with no image, a box outside the image, a click image with no mark, or a drag without both marks (or with a
  lone box beside them):** Approve is disabled ("can only be approved on the Mac"); Deny still works.
- **Receipt:** grant → "Approved once. Gaddi has not done it yet. It will happen only when the agent tries again, once,
  before the request runs out." plus `Gaddi: <status>`. It never says clicked/sent/done.
- **Errors** (code → sentence): used/withdrawn, expired, revoked, disabled, proof-invalid, broker down, offline,
  passkey cancelled, not Chrome/no passkey support. Nothing is kept in storage; the blob is revoked on `pagehide`.
- **Enroll:** `/enroll` → *Create passkey* → shows the full comparison digest in 4-character groups. "Confirm on the
  Mac only if it shows exactly this code. Until then this phone can approve nothing." The Mac CLI does the enable.

## Operate it (nothing below has been run against the live tailnet)

```sh
cd phone-web
node bin/phone-web-setup.mjs doctor          # read-only: host, IPs, ports in use, phones with stable IDs, config/cert/socket state
node bin/phone-web-setup.mjs write-config --node <iPhone stable ID> [--port 8447] [--dry-run]
                                             # writes $GADDI_HOME/phone-web-config.json (0600): {origin,nodeID,listen,certFile,keyFile,tailscale,renewCert}
node bin/phone-web-setup.mjs cert [--dry-run] # tailscale cert → $GADDI_HOME/phone-web/tls (dir 0700, key 0600)
node bin/phone-web.mjs                        # foreground; refuses to start on any failed check
node bin/phone-web-setup.mjs launchagent > ~/Library/LaunchAgents/com.gaddi.phone-web.plist   # persistence: user LaunchAgent, KeepAlive
# loading it (launchctl bootstrap gui/$(id -u) …) is the owner's step; this package never runs launchctl or sudo.
```

Stop it: `launchctl bootout gui/$(id -u)/com.gaddi.phone-web` (owner), or kill the PID from the log. Revoking the phone
is a broker action; removing `nodeID`/config makes the gateway refuse to start.

## Second device: the owner's iPad (PHONE-DEVICE-SLOT)

One more node may open these pages: the owner's iPad, with the **same** passkey as the iPhone, synced by iCloud Keychain
or Google Password Manager. Nothing about the iPhone changes, and there is never a second passkey.

```sh
node phone-web/bin/phone-web-setup.mjs doctor            # read-only: find the iPad's stable node ID (n…)
node phone-verifier/manage.mjs device-add --node <iPad ID> # in Terminal: compare, type "add ipad", Touch ID
node phone-verifier/manage.mjs status                    # shows the second device, or why a saved one was ignored
node phone-verifier/manage.mjs device-revoke             # in Terminal: removes the iPad; the iPhone stays paired
```

The gateway learns the iPad's node only from the broker's `phone.status` (every 10 s) and forgets it when the broker
stops listing it, after 25 s without a good answer, or on any broker error. The iPad must also pass a tenant check
against `tailscale status` (same user as the Mac, in the network map, unexpired, iOS/iPadOS, owning the address).
Without the synced passkey the iPad cannot answer; the page says how to sync it and never offers to create one. If a
separate iPad credential is ever wanted, that is a second step: a new enrollment kind with its own signed scope and its
own revocation, not an extension of this slot.

## Tests

`node test/devices.test.mjs`: the iPad slot's identity rules (injected whois/status, fake clock; no network).
`node test/run.mjs`: synthetic only. Temp dir, fake broker on a temp Unix socket (checks clientData type/challenge/
origin, does **not** verify signatures), localhost TLS with a throwaway cert trusted only by that Chrome instance
(`--ignore-certificate-errors-spki-list`), headless Chrome with a CDP virtual authenticator at 390×844, 320, 768, plus
dark mode. Screenshots land in `test/out/`. Uses `playwright-core` from the agent-browser checkout (test only).
