<h1><img src="docs/media/readme-header.svg" width="112" height="72" align="absmiddle" alt=""> <img src="docs/media/gaddi-title.svg" width="110" align="absmiddle" alt="Gaddi*"></h1>

Gaddi is a local [MCP](https://modelcontextprotocol.io/) server that lets AI agents work in your existing Chrome tabs.

Agents use your existing logins, open background task groups, read pages and interact with controls.

I built it to work with MCP-capable agents without taking focus from my other apps.

[![Checks](https://github.com/ABCastor/gaddi/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/ABCastor/gaddi/actions/workflows/checks.yml)

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/media/app/01-desk-dark.webp"><img src="docs/media/app/01-desk-light.webp" width="760" alt="A Mac desktop: your Chrome window with your own tabs, and Gaddi's menu-bar panel open with three requests waiting for you, among them Run a script and Click Pay now."></picture>

You keep working in your own tab. The agent's tabs live in Gaddi's own Chrome window, and anything that needs you waits in the menu bar.

## Read with OmniRead

[OmniRead](https://github.com/ABCastor/omniread) is Gaddi’s reading companion. Gaddi captures the page in your signed-in tab; OmniRead extracts Markdown, indexes its sections and reports evidence of missing content. Together, an agent can read a subscriber article, request one section and distinguish a full capture from an abstract or blocked page. A completeness verdict is evidence, not a guarantee.

## You authorize the action

**A held action waits for you to confirm it in Gaddi's Mac panel.** Telling the agent "yes" does not create that signature.

The agent's call waits up to 45 seconds for your answer; approve in that time and the action runs in that same call. One action never asks twice: asking again joins the waiting card, and repeating the same action later uses the approval you already gave.

A local broker checks each request before Chrome. The default policy holds recognized payments, purchases, deletion, security changes and sends, plus all uploads. Gmail Send and typing literal text into password fields are refused; a password goes in only from 1Password.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/media/app/02-where-dark.webp"><img src="docs/media/app/02-where-light.webp" width="520" alt="A Gaddi request card: Click Pay now on shop.example.test, marked This moves money, with the agent's own words, a picture of the exact Pay now button outlined, and Deny or Approve with Touch ID."></picture>

The panel names who asked (the agent, its chat and project), the action, the agent's one-line reason and what approving allows, and can show the target. Agents pass the reason as `why`; see [who asked and why](docs/authorization.md#who-asked-and-why). Touch ID or your Mac password authorizes a [Secure Enclave](https://support.apple.com/guide/security/secure-enclave-sec59b0b31ff/web) key to sign your decision. Approval binds to the pending action; changed requests and reused proofs fail. The button labelled “Approve with Touch ID” also accepts the Mac password. There is no software-key fallback.

Sign-ins, eligible sends and uploads can remember a site after a signed decision. The shipped lists are empty. Remembered uploads still hold on protected pages and refuse protected files. Payments and security actions cannot be remembered. See [authorization details](docs/authorization.md).

### Decide by kind of action

Every hold has a kind: what could go wrong, not which tool asked. Paying, sending messages and account or security changes (including unsubscribing), extension changes and anything on an address or word you protected yourself always ask. Six kinds are your choice: **page scripts**, **checkout** (opening and editing a cart and walking to the checkout, before any money moves), **uploads**, **deletes**, **posts** and **sign-in**. Each one asks by default, and in the Gaddi app, under **What agents may do without asking**, you can set it to allow everywhere or on chosen sites; a card for one of them also offers **Always allow <kind> on <site>**. Allowing more takes one Touch ID; going back to ask, or removing a site, takes none. Removing an item from a cart is checkout, not deletion, and a checkout button on a checkout or payment page counts as paying, so allowing checkout never lets money move. A fresh install asks exactly as before. A script you allow runs only under Gaddi's script guard, and never on payment, account or protected pages ([kinds](docs/authorization.md#kinds-what-could-go-wrong)).

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/media/app/03-allowed-dark.webp"><img src="docs/media/app/03-allowed-light.webp" width="520" alt="Gaddi's Allowed tab: switches for page scripts, cart and checkout, sign-ins and file uploads, each with the sites it covers and how often it asked this week."></picture>

### Grant one chat a few holds

An agent can ask once, at the start of a chat, for a session grant: a short list of held actions it may then take without asking, each tied to an address prefix.

```text
browser_grant  rules: ["upload https://github.com/settings/profile", "post https://www.linkedin.com/company/123/admin"]
               minutes: 180   label: "Update the org profile and post the launch note"
```

Gaddi shows the rules, the length and the agent's label on one card. The card shows the exact site each rule covers (`https://app.example.com/settings`); a grant for `app.example.com` never covers `www.example.com`, and when the agent was working on such a sibling the card says so in one line ([GRANT-ORIGIN](docs/authorization.md)). **The grant exists only after you approve that card**, with Touch ID, or from your phone if you turned that on (below). It covers the chat that asked and no other, and ends when the time runs out, when that chat closes, when you press **End now** in the panel, or when the broker restarts. Only uploads, posts, deletes, page scripts and checkout can be granted (`script https://shop.example`, `checkout https://shop.example`). Payments, purchases, sends, sign-in and security changes stay held every time, and a button whose name mixes a granted verb with another hold verb stays held. Keep prefixes narrow: a grant on `github.com/settings` would also cover its key and token pages. Details are in [authorization](docs/authorization.md#session-grants).

### Approve from your phone (off by default)

A local bot on your Mac, such as a Telegram bot, can answer the same small set of requests from your phone: uploads, posts and deletes on pages that are not protected, and session grants of up to two hours that ask only for those. You turn it on once in Gaddi's panel with Touch ID, which trusts one Ed25519 key the bot published; anyone can turn it off, from the panel, `gaddi remote off` or the bot. Each phone answer is signed, bound to one request and usable once, and the panel lists recent ones. Payments, purchases, sign-in, security pages and sending messages stay Touch ID only. The bot's key is a file your user account can read, so another program running as you could approve these requests too; that is why the scope stays small. The contract is in [authorization](docs/authorization.md#approvals-from-another-device).

### Where that protection ends

Gaddi guards its own calls. An agent with shell access can act outside it. Policy matches control names and URLs, mainly in English and Italian; it can miss harmful actions. `eval` is read-only: the JavaScript engine stops any side effect, and a script that writes needs the user's approval of that exact script, unless the user allowed scripts on that site and Gaddi's script guard runs it ([page scripts](docs/authorization.md#page-scripts)). Pages can send requests on their own.

Private information visible in logged-in tabs goes to your agent. The extension needs broad site, debugger, bookmark and extension-management access. Review the [default policy](policy/policy.default.json) and [bridge limits](extension/README.md).

## Install

Requires macOS 26+, a Mac with Secure Enclave, [Chrome](https://www.google.com/chrome/) 120+, [Node.js](https://nodejs.org/) 22.18+ on the 22.x line or 23.6+, and Xcode 26+ to build the approval app. This is a source installation with an ad-hoc-signed Mac app.

```sh
git clone https://github.com/ABCastor/gaddi.git
cd gaddi
npm ci
bash install/register/daemon.sh
bash install/register/app.sh
bash install/register/chrome-bridge.sh
```

In `chrome://extensions`, enable Developer mode and **Load unpacked** from `extension/`. Add `~/.local/bin` to your PATH. Keep the checkout: installed components reference it. The Chrome bridge needs `node` on its non-login PATH; version-manager installations may need an accessible binary in `/opt/homebrew/bin` or `/usr/local/bin`.

Quit your client before registration, then restart it.

| Client | Command |
|---|---|
| [Claude Code](https://code.claude.com/docs/en/overview) | `bash install/register/claude-code.sh` |
| [Claude Desktop](https://claude.ai/download) | `bash install/register/claude-desktop.sh` |
| [Codex](https://developers.openai.com/codex/) | `bash install/register/codex.sh` |
| [OpenCode](https://opencode.ai/) | `bash install/register/opencode.sh` |
| Antigravity | `bash install/register/agy.sh` |

Other clients can launch `node /absolute/path/to/gaddi/mcp/server.mjs` over stdio. Installers accept `--dry-run`. See [configuration and removal](install/README.md).

## Work in a tab

```sh
gaddi status
gaddi open https://example.com --group "Research"
gaddi look <tab-id>
gaddi click <tab-id> '<element-ref>'
gaddi close <tab-id>
```

![Gaddi opens a background tab, searches a local page, and holds a publish action for approval.](docs/media/demo.gif)

`open` returns a tab ID; `look` returns text and control references. Keep the ID through the task. New tabs use Gaddi's own window, created minimized. You can open it from Chrome's Dock menu; Gaddi leaves its size, position and state as you set them, except that showing you a tab restores the window from minimized. MCP tools use a `browser_` prefix and also support typing, scrolling (sideways too, with `dx`, and inside a carousel or grid when you name it), selection, waits and screenshots.

A click can go where you point instead of at a reference: `gaddi click <tab-id> --at 120,240` (`at:{x,y}` over MCP) presses that point in the tab as your own mouse would, which is how a button under a cookie banner, or a control inside a third-party embed, is reached. The same pointer can drag and hold: `gaddi drag <tab-id> 40,300 240,300` (`to:{x,y}` over MCP) drags from one point to the other, and `gaddi hold <tab-id> <ref> 2000` (`holdMs`) keeps the button down for a hold-to-confirm; both are judged as clicks on what they press and where they let go, so dropping onto a Delete or Trash zone asks as a delete ([DRAG-HOLD](docs/authorization.md)). `look` also lists every document inside the tab with its frame id; `--frame <id>` (`frameId`) makes `look`, `click`, `type`, `press`, `hover`, `select`, `scroll`, `wait` and `upload` work inside that document, cross-origin included, and keys go in once that document is the inspected target and holds the focus. The gates follow the click: a point is judged on the control under it, a click inside an embed is judged on that site as well as on the page, a file sent to a field inside another site's embed asks every time (a remembered upload site covers its own pages only), a wheel inside a document needs a `selector` to aim at, a point over something Gaddi cannot inspect waits for you, and a select option, a key on a focused list or button, and a Save that sends a chosen instruction ("Delete files older than a month") are judged as the click on that choice would be. Keys are judged by what they do: Cmd+K, `/`, j, k, Escape and other shortcuts run without asking; Delete or Backspace with no text field focused asks as a delete (a test zone or a delete grant covers it), so do a few sites' destructive keys (Gmail `#`, Fastmail `d`), and Cmd/Ctrl+Enter in a message box asks as the Send, Post or Pay button next to it would ([KEY-EFFECT](docs/authorization.md)). Verification widgets are named as such in `look` (`challenge: true`). An agent answers a picture, tile, drag or hold challenge itself with the same trusted pointer, in your session, and audited; it never touches the provider's traffic or tokens, never outsources the answer and never hides that an agent is driving. A proof of identity (phone, hardware key) stays yours ([PUZZLE, PUZZLE-LIMIT](docs/authorization.md)). Rendering actions run in background tabs. `browser_show` (and `browser_open` with `foreground`) selects the tab and restores its window if it was minimized, so you can see it (on macOS that brings the window forward); otherwise it asks for your attention without taking focus by default. When a sign-in needs your own hand (security key, passkey, phone, code, 1Password unreachable), Gaddi notifies you: "Gaddi needs you on <site>: <reason>"; clicking it shows the tab.

<img src="docs/media/browser.png" width="700" alt="A disposable research-notes page in Chrome after Gaddi typed a query and clicked Search; Publish note remains unclicked.">

`look` returns `positions` for its outlined references: `{ref, x, y, width, height}` in the inspected document's viewport, in CSS pixels. Use these to associate controls with visual rows; the outline keeps semantic document order, which may be the reverse of screen order. Inside an iframe these are not the parent tab's click coordinates. Geometry does not establish that an embedded document is on screen or authorize a click. Native `select` is a convenience that dispatches synthetic events; it does not promise `isTrusted` input.

Pass the version from `look` to reject stale input. Gaddi never closes a tab because time passed. When a chat ends, the background tabs it opened and only read are closed two minutes later; a tab an agent typed or clicked in, signed in to, or showed you stays open while it may matter. Once work has moved on (agents have opened 32 newer tabs since it was last used), it closes too, unless an open chat still uses it, it was shown to you, a request on it is waiting for you, it is playing sound, or the page holds anything entered and not yet saved. Each such close is in the audit log as `stale.sweep`. Several chats work side by side: calls on different tabs do not wait for each other. When a "Gaddi needs you" notice is up, Show the tab brings that tab to the front, and Done tells the waiting agent you have finished (Gaddi also notices by itself when the sign-in form is gone).

`browser_read` uses [OmniRead](https://github.com/ABCastor/omniread) to extract Markdown, sections and completeness information from page HTML, including logged-in tabs. Install it before registering your client, or set `OMNIREAD_BIN`. Without it, Gaddi returns page text without sections or continuation handles.

### Sign in with 1Password

`browser_signin` uses the [1Password CLI](https://developer.1password.com/docs/cli/) as an agents' service account (a token file and a home of its own, no desktop-app fallback), without needing the browser's password-manager extension, so Logins must sit in a vault that account can read. You authorize the site and Login item; Gaddi fills it. Each `op` call has a five-second budget; a failure says which stage broke (for example `credentials:get-timeout`) and never carries what 1Password returned ([OP-DIAGNOSTICS](docs/authorization.md)). Agents can work through visual challenges with screenshot/click; passkeys and extra verification can need you.

For a new account, pass `create:{title,username,vault}`. You approve the new item and vault (or choose Always allow for the site); `op` generates and saves its password, then Gaddi fills the signup form, and with `submit:true` presses its button as an ordinary, gated click. Use `signup:true` with `item` to fill an already saved login. `browser_type` with `secret:<item>` fills one password field from 1Password; the agent never sees the value. A login saved for another site (a demo account for a review form) is not refused: you approve that one fill on a card naming the login, its site and the page, with no Always allow. See [the sign-in contract](docs/authorization.md#new-accounts-and-an-unreachable-password-manager).

Credentials stay out of sign-in results and audit entries. Text output redacts exact matches for ten minutes after use; screenshots do not. Credential-bearing URL query/fragment values are redacted independently, across results, errors, events and stored broker metadata. Navigation and signed approvals still use the original URL. Existing broker state and audit files are scrubbed at startup; client transcripts and Chrome history are not. See [URL credentials](docs/authorization.md#url-credentials).

### Save a secret a page shows

Some pages show a new secret once: an API token on its "created" page, a recovery code. `browser_click` with `save:{item}` (CLI `gaddi click <tab> <ref> --save '{"item":"Example token"}'`) puts it straight into a new 1Password item (category API Credential, field `credential` unless `field` names another), and the agent gets a receipt instead of the value: item, vault, field, length, the first 8 hex characters of its SHA-256, whether it matched the expected shape, and whether it came from the page or the clipboard. The target is the element that shows the value (a ref from `look`, or a CSS selector), the Copy button next to it, or `nth:N` for the Nth Copy button on the page when they all look alike. Gaddi reads the value from the page; when nothing readable sits next to the button, or with `clipboard:true`, it presses the button as an ordinary gated click, reads the clipboard and puts back what the clipboard held before. `pattern` (a regular expression for the whole value) refuses anything else; without it the value must be one run of 8 to 4,096 non-space characters. An existing title is never overwritten: the receipt says so and nothing is saved.

Captures write only into the vaults listed in your policy file under `capture.vaults` (vault IDs; none by default, which refuses every capture). There is no card: the value goes from your own page into your own vault, an agent with shell access can already write there through `op`, and a tap would add friction without protecting anything. Any other vault is refused outright. See [SECRET-CAPTURE](docs/authorization.md#secrets-a-page-shows).

`look`, `browser_read`, `eval` and screenshots hide values that look like a credential shown to be copied (a long token beside or inside a Copy button with "token", "key" or "secret" nearby, a `Bearer` header, a copy attribute) and every value captured from that page: text shows `[credential hidden: …]`, and a screenshot draws those elements invisible. This is a heuristic. A secret shaped otherwise or shown without those cues, one inside another site's embed in a whole-tab screenshot, and pixels captured outside Gaddi (screen recording, desktop automation) are not hidden. Captured values are also redacted from every broker reply for ten minutes, as sign-in credentials are.

Uploads have a 20 MB limit. Protected credential paths and key files are refused; arbitrary files can still contain secrets. See [extension controls](docs/extension-controls.md). Connection recovery does not resubmit pending page actions.

### When Chrome stops

If Chrome has quit or crashed, the next browser call reopens it in the background with your chosen profile and its last session (`open -g -a` with `--profile-directory=<folder>` and `--restore-last-session`, never a fresh profile), waits up to 45 seconds for the extension, and tells the agent and you once (a Gaddi banner) which profile it reopened. By default Gaddi picks the Chrome profile in which the Gaddi extension is installed (or the sole profile). Set `browser.profile` in `policy.json` to a profile name (for example `"Work"`) or folder (`"Default"`, `"Profile 2"`) to pin it explicitly. If the chosen profile no longer exists (or multiple profiles match and none is pinned), Gaddi says so plainly and does not open another person's profile. It reopens Chrome at most once per 10 minutes and three times an hour, for a stopped browser. If three consecutive bridge requests time out within five minutes, or the native host disconnects for at least 15 seconds, `browser_status` reports `stalled`. On the next browser call, Gaddi first wakes Chrome, because macOS pauses apps when memory runs out, and leaves it open if it answers. Otherwise it checks that the chosen profile exists, asks Chrome to quit gracefully, waits up to 20 seconds for it to exit, then reopens that profile and its last session. If Chrome refuses to quit, recovery stops without force-killing it. The extension must reconnect and answer a tabs request before recovery succeeds. Gaddi attempts this restart at most once per 30 minutes, remembers the limit across broker restarts, records the reason and profile folder in its audit, and shows the outcome in status and a Gaddi banner. Nothing reopens Chrome until an agent needs it.

## Development

```sh
npm run typecheck
npm run build:extension
bash tests/run-all.sh
```

Tests use isolated state and falsify gates by removing their protection. Browser tests need Chrome for Testing; Secure Enclave checks need a desktop session. Missing prerequisites are skipped. Commit regenerated extension output after changes. [Visual sources](docs/media/README.md) are included.

`browser_click` accepts `download:"/absolute/path/export.zip"` for a same-origin blob/filesystem anchor export that reaches the top document. It saves a new file under Downloads or the system temporary directory, up to 20 MiB, with no overwrite. The capture does not ask for approval unless `hold.downloads` is `true` in your policy file; the click's own holds still apply. Detached anchors, other download methods and embedded documents are unsupported. See [the bounded download contract](docs/authorization.md#page-generated-downloads).

When an agent's click or Enter in a tab you are not looking at makes the page open a new tab or popup, Gaddi opens that address itself as a background tab, because Chrome brings its window in front of your work for any tab a page opens. A page that needs its real popup (a sign-in window that reports back to it) gets one when that tab is in front of you.

There is no console or network inspection, general download manager, browser-dialog handling or video recording. CSS and Web Animations can be slowed; JavaScript timers, canvas and video cannot.

Original code is licensed under [Apache-2.0](LICENSE). Bundled fonts, the Public Suffix List and dependencies keep their own licenses; see [NOTICE](NOTICE).

<p><a href="https://abcastor.com"><img src="docs/castor-footer.svg" width="350" alt="Chip, the Castor beaver, Castor, we give a dam"></a></p>

<p><a href="https://emanuelegrusso.com"><img src="docs/credit/by-ema.svg" alt="By Emanuele Russo"></a></p>
