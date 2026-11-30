# Approval app

Gaddi lives in the menu bar. Its panel and its window show one view in four tabs. **Now** lists pending actions with the calling agent, tab, page, reason and expiry, then any step that needs you, then what runs under a session grant. **Allowed** has a switch for each kind an agent may do without asking, and a lock for each kind that always asks. **Sites** lists test zones and every site with an allowance of its own. **More** covers approving from your phone, **Ask for everything again** (all six switches off at once, after one confirmation, with no Touch ID; sites, test zones and remembered sends stay), and the connection. The panel and the window each keep their own tab, and a request arriving never switches the one you are in: the Now tab's badge counts it. The window shows two columns once it is wide enough. Command-W closes the window and the panel; Escape or a click elsewhere also closes the panel. The design follows Crossfeed's menu bar app (see NOTICE).

A newly pending action shows the window once and posts a notification, leaving your current app and keyboard focus in place. The window still appears if notifications are denied or silenced by Focus. Repeated polls, connection errors and expired requests do not reopen it. New requests wait while a decision is being authenticated. Opening Gaddi from the notification, the panel, or `gaddi approve <id>` brings Gaddi into focus.

Approve and Deny require authentication and a Secure Enclave signature. Authentication supports Touch ID or the Mac password through macOS. The agent cannot produce an approval signature. `gaddi approve <id>` opens the requested action; it grants no authority.

Turning a switch on, adding a site, dragging a site onto a switch or onto Test zones, and making a zone a sandbox are only staged. Nothing reaches the broker until you press **Save with Touch ID**, which signs every staged change after one authentication. The Save bar lists every staged change in the words the Touch ID sheet uses; past three changes the sheet names three and says how many more are listed in Gaddi, and Save opens the full list first. Save waits while a removal is still on its way to the broker, and after Touch ID it reads the switches again and signs nothing if they changed since the screen was drawn. Turning a switch off and removing a site, a zone or a sandbox take authority away, so they apply at once without Touch ID. Tiles can be reordered by drag, or with Move up and Move down; the order is kept on this Mac and changes nothing the broker stores.

Eligible sends use the card's "Always allow on this site" choice. Authentication signs the exact origin and hold kind: Send with Enter and Send button are separate permissions. Remembered sends appear in Allowed under Sending messages, with a signed Remove, and the default list is empty. Payment, deletion, security pages, uploads and refused actions never offer that send choice. Payments, account and security pages, Chrome extensions and refused actions never offer Always allow at all.

An agent can also ask, once per chat, to skip a few holds for a while (uploads, posts, deletes on pages it names). That request arrives as a card with its rules and length, approved with the same Touch ID signature. Active grants are listed on Now under **Running without asking**, with **End now**, which asks for no Touch ID because it only removes authority. See [authorization](../docs/authorization.md#session-grants).

## Build and install

Requires macOS 26 or later and Xcode:

```sh
bash app/build.sh
bash install/register/app.sh
```

The build produces `app/build/Gaddi.app` with ad-hoc signing. Registration installs it at `~/Applications/Gaddi.app`. The broker launches it in the background for a new hold or a restored pending hold after a restart. The app verifies the current pending list before raising the window. Registration accepts `--dry-run` and `--remove`.

## Keys and approvals

The app stores an encrypted Secure Enclave key blob at `~/Library/Application Support/Gaddi/approver.key` with mode `0600`, and its public key at `approver.pub`. The blob is bound to the Mac. Keep it across rebuilds to retain the signing identity. An invalid or unreadable existing key causes an error and is never replaced. There is no software fallback when Secure Enclave is unavailable.

The broker verifies the signature against `GADDI_APPROVER_PUB`. Each decision binds the action ID, kind, tab, displayed detail and timestamp. The app rereads the pending action after authentication; a changed action needs a new review. The broker rejects stale or reused proofs, and a restart requires a fresh approval for an unconsumed grant. Displayed and stored addresses omit query strings.

`GADDI_SOCKET` overrides the broker socket. `GADDI_KEY_DIR` selects an isolated key directory for testing.

## Verify

```sh
bash tests/app/build.test.sh
bash tests/app/protocol.test.sh
bash tests/app/visibility.test.sh
bash tests/app/visibility-snapshot.test.sh
bash tests/app/approval-wake.test.sh
bash tests/app/card.test.sh
bash tests/app/kinds.test.sh
bash tests/app/staged.test.sh
bash tests/app/window.test.sh
bash tests/app/views.test.sh
bash tests/app/key-store.test.sh
```

The build and protocol tests run without UI. The card, kinds, staged, views and window tests draw the real views offscreen, never on screen, and read them through markers each text and control carries (`app/Sources/Probe.swift`). `bash app/render.sh <directory>` draws every tab of the panel and the window, light and dark, from synthetic snapshots. The key-store test uses an isolated directory and needs Secure Enclave access. For a physical signature check, run from a desktop terminal:

```sh
'app/build/Gaddi.app/Contents/MacOS/Gaddi' --verify-self > tests/app/.signed
node tests/app/verify-signature.ts tests/app/.signed
```

With notifications denied or Focus enabled, create a harmless held action while Gaddi is stopped and while it is already running. Confirm the window appears once while your current app keeps keyboard focus and no authentication starts. Close it and wait for two refreshes: it must stay closed until another pending action arrives. Click Approve on an automatically shown panel and confirm Touch ID starts; cancel authentication, then approve another action and deny another. Check that resolution and expiry remove pending entries. Open from the panel, a notification click and `gaddi approve <id>` with the app stopped and already running; confirm these explicit opens bring Gaddi into focus. Rebuild and relaunch, then check that the public key stays unchanged and the signature check passes.
