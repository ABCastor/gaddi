// The fix round's checks on the shipped views and their decision code, offscreen (never on screen) and with no broker:
// DECISION-REREAD (a card's decision after Touch ID, through Decider, the code AppController runs), SITES-ALL (an
// allowance on a test zone is listed on Sites), the upload checks the port had dropped, the sandbox's Touch ID words,
// DENSITY (a closed tile in the panel, the folded Always asks), the words under a switch that is on, TAKE-BACK (Ask
// for everything again), MOTION for cards, and a script wrapping only where a token ends. views.test.sh breaks each
// rule in a disposable copy of the app sources, where the check guarding it must fail by name.
import AppKit
import CryptoKit
import SwiftUI

@main struct ViewChecks {
    static func main() throws {
        _ = NSApplication.shared
        try MainActor.assumeIsolated { try run() }
    }

    @MainActor static func run() throws {
        var passed = 0
        func check(_ condition: Bool, _ label: String) {
            guard condition else { fputs("FAIL \(label)\n", stderr); exit(1) }
            passed += 1; print("PASS \(label)")
        }
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let light = NSAppearance(named: .aqua)!
        let tileWidth = Metrics.panelWidth - 2 * Metrics.edge
        func shoot<V: View>(_ view: V, _ name: String, width: CGFloat = Metrics.panelWidth) throws -> Shot {
            try renderShot(view, width: width, name: name, appearance: light, directory: directory)
        }
        let expires = Date().addingTimeInterval(540).timeIntervalSince1970 * 1000

        // ------------------------------------------------------------ DECISION-REREAD
        let key = P256.Signing.PrivateKey()
        let object: JSONObject = ["id": "del1", "kind": "click", "tab": 7, "caller": "codex", "detail": "Delete draft",
                                  "url": "https://drafts.example.test/post/9", "reason": "verb:delete", "status": "pending", "expiresAt": expires]
        let shown = Approval(object)!
        func decide(listing rows: [JSONObject]) -> (sent: [JSONObject], signed: [String], error: String?) {
            var sent: [JSONObject] = [], signed: [String] = []
            let call: KindsSave.Call = { method, params in
                if method == "approvals.list" { return ["pending": rows] }
                sent.append(["method": method, "params": params]); return [:]
            }
            do {
                try Decider(call: call).decide(shown, verb: "grant", remember: false) { message in
                    signed.append(message); return try key.signature(for: Data(message.utf8)).derRepresentation
                }
                return (sent, signed, nil)
            } catch { return (sent, signed, error.localizedDescription) }
        }
        let same = decide(listing: [object])
        let proof = (same.sent.first?["params"] as? JSONObject)?["proof"] as? JSONObject
        let ts = proof?["ts"] as? Int64 ?? -1
        let expected = try shown.signingMessage(verb: "grant", timestamp: ts)
        check(same.error == nil && same.sent.count == 1 && same.sent[0]["method"] as? String == "approval.grant"
              && same.signed == [expected],
              "a request still waiting and unchanged after Touch ID is signed over what the card showed")
        var changed = object; changed["detail"] = "Delete all drafts"
        var moved = object; moved["url"] = "https://drafts.example.test/everything"
        var answered = object; answered["status"] = "granted"
        let refusals = [decide(listing: [changed]), decide(listing: [moved]), decide(listing: [answered]), decide(listing: [])]
        check(refusals.allSatisfy { $0.error != nil && $0.sent.isEmpty && $0.signed.isEmpty },
              "DECISION-REREAD: a request that changed, was answered or went away after Touch ID is refused, and nothing is signed")

        // ------------------------------------------------------------ fixtures for the views
        func kinds(on: [String], sites: [String: [String]] = [:], uploads: [String] = [], signins: [String] = []) -> KindsView {
            let rows: [JSONObject] = switchableKinds.map { kind in
                var row: JSONObject = ["kind": kind, "mode": on.contains(kind) ? "allow" : "ask", "asked7d": kind == "post" ? 12 : 0,
                                       "sites": kind == "upload" ? uploads : kind == "signin" ? signins : sites[kind] ?? []]
                if kind == "upload" { row["sitesFrom"] = "uploads.remember" }
                if kind == "signin" { row["sitesFrom"] = "signin.remember" }
                return row
            }
            return KindsView(["switches": rows, "alwaysAsks": KindWords.alwaysAsk.map { ["kind": $0, "asked7d": 1] }])!
        }
        func state(_ view: KindsView, zones: [String] = [], connected: Bool = true) -> (GaddiState, () -> [String]) {
            let state = GaddiState(version: "test")
            state.connected = connected; state.keyReady = true
            var snapshot = Snapshot()
            snapshot.kinds = view; snapshot.zones = zones
            snapshot.rememberedUploads = view.switches.first { $0.kind == "upload" }?.sites ?? []
            state.update(snapshot)
            var log: [String] = []
            state.actions.revokeUpload = { log.append("upload " + $0) }
            state.actions.revokeSignin = { log.append("signin " + $0) }
            state.actions.tighten = { log.append("tighten " + $0.canonical.split(separator: "\n").joined(separator: " ")) }
            state.actions.removeZone = { log.append("zone " + $0) }
            return (state, { log })
        }

        // ------------------------------------------------------------ SITES-ALL
        do {
            let zone = "https://staging.example.test"
            let (sites, log) = state(kinds(on: [], sites: ["checkout": [zone, "https://shop.example.test"], "script": [zone]]), zones: [zone])
            let shot = try shoot(SitesTab(state: sites), "sites-on-zone", width: tileWidth)
            let remove = shot.buttons.first { $0.label == "Remove cart and checkout on staging.example.test" }
            check(shot.strings.contains("cart and checkout") && shot.strings.contains("scripts") && remove != nil
                  && SiteAllowance.all(sites).contains { $0.site == zone },
                  "SITES-ALL: an allowance on a site that is a test zone is listed on Sites, and can be removed there")
            remove?.press()
            check(log() == ["tighten checkout@https://shop.example.test script@https://staging.example.test"],
                  "removing it there takes away only that allowance")
        }

        // ------------------------------------------------------------ the upload checks the port had dropped
        do {
            let (empty, emptyLog) = state(kinds(on: []))
            empty.expanded = ["upload"]
            let entry = empty.kinds!.switches.first { $0.kind == "upload" }!
            let tile = try shoot(SwitchTile(entry: entry, state: empty, surface: .panel), "upload-empty", width: tileWidth)
            tile.buttons.forEach { $0.press() }
            check(tile.strings.contains("No sites: with the switch off, it asks everywhere.") && tile.strings.contains(KindWords.sitesNote("upload"))
                  && !tile.buttons.contains { $0.label.hasPrefix("Remove ") } && !emptyLog().contains { $0.hasPrefix("upload ") },
                  "empty upload permissions explain the hold")
            let (frozen, frozenLog) = state(kinds(on: [], uploads: ["https://files.example.test"]), connected: false)
            frozen.expanded = ["upload"]
            let frozenEntry = frozen.kinds!.switches.first { $0.kind == "upload" }!
            let frozenTile = try shoot(SwitchTile(entry: frozenEntry, state: frozen, surface: .panel), "upload-frozen", width: tileWidth)
            let revoke = frozenTile.buttons.first { $0.label == "Remove files.example.test from File uploads" }
            revoke?.press()
            frozen.removeSite("https://files.example.test", from: frozenEntry)
            check(revoke?.enabled == false && frozenLog().isEmpty, "a disabled upload Remove revokes nothing (was: disabled upload revoke ran)")
        }

        // ------------------------------------------------------------ the sandbox's Touch ID words
        do {
            var staged = Staged(); staged.sandboxes = ["https://sandbox.example.test"]
            check(Staging.prompt(Staging.changes(staged))
                  == "Save 1 change: Make sandbox.example.test a sandbox: agents may also pay, buy, order, transfer and send messages there without asking, until you turn it off",
                  "the sandbox's Touch ID sheet says in full what a sandbox lets agents do, until it is turned off")
        }

        // ------------------------------------------------------------ DENSITY
        do {
            let (panel, _) = state(kinds(on: ["script"], sites: ["post": ["https://blog.example.test"]]))
            let post = panel.kinds!.switches.first { $0.kind == "post" }!
            let closed = try shoot(SwitchTile(entry: post, state: panel, surface: .panel), "density-closed", width: tileWidth)
            let window = try shoot(SwitchTile(entry: post, state: panel, surface: .window), "density-window", width: tileWidth)
            check(!closed.strings.contains(KindWords.line("post")) && closed.toggles.count == 1 && closed.strings.contains("1 site")
                  && window.strings.contains(KindWords.line("post")),
                  "a closed tile in the panel shows its name, switch and flags; the window keeps its sentence")
            panel.setSwitch("post", on: true)
            let stagedOn = try shoot(SwitchTile(entry: post, state: panel, surface: .panel), "density-staged", width: tileWidth)
            check(panel.staged.kinds.modes == ["post": "allow"] && stagedOn.strings.contains(KindWords.line("post")),
                  "DENSITY: a switch turned on and not saved shows its risk in the panel, so it is on screen before Touch ID")
            // A shot's view stays live: read what it drew before the state changes.
            let closedStrings = try shoot(AllowedTab(state: panel, surface: .panel), "density-always-closed", width: tileWidth).strings
            panel.expanded = [AlwaysAsksTile.id]
            let opened = try shoot(AllowedTab(state: panel, surface: .panel), "density-always-open", width: tileWidth)
            check(KindWords.alwaysAsk.allSatisfy { closedStrings.contains(KindWords.name($0)) }
                  && !KindWords.alwaysAsk.contains { closedStrings.contains(KindWords.line($0)) }
                  && KindWords.alwaysAsk.allSatisfy { opened.strings.contains(KindWords.line($0)) },
                  "in the panel Always asks folds into one tile naming the five, and opens to their sentences")
        }

        // ------------------------------------------------------------ words under a switch that is on
        do {
            let (on, _) = state(kinds(on: ["post"], sites: ["post": ["https://blog.example.test"]]))
            on.expanded = ["post"]
            let entry = on.kinds!.switches.first { $0.kind == "post" }!
            let tile = try shoot(SwitchTile(entry: entry, state: on, surface: .panel), "words-on", width: tileWidth)
            check(!tile.strings.contains { $0.contains("even with the switch off") } && tile.strings.contains { $0.contains("If you turn it off, it still runs on") },
                  "beside a switch that is on, the sites read as where it would still run if it were turned off")
        }

        // ------------------------------------------------------------ TAKE-BACK
        do {
            let (more, log) = state(kinds(on: ["script", "checkout", "upload"], sites: ["post": ["https://blog.example.test"], "checkout": ["https://shop.example.test"]],
                                          uploads: ["https://files.example.test"]), zones: ["https://staging.example.test"])
            more.setSwitch("delete", on: true)
            var shot = try shoot(MoreTab(state: more), "take-back-0", width: tileWidth)
            shot.buttons.first { $0.label == "Ask for everything again" }!.press()
            check(log().isEmpty && more.confirmTakeBack, "Ask for everything again asks once before it acts")
            shot = try shoot(MoreTab(state: more), "take-back-1", width: tileWidth)
            check(shot.strings.contains("Turn off the 3 switches that are on?"), "the confirmation counts the switches it turns off")
            shot.buttons.first { $0.label == "Turn them off" }!.press()
            check(log() == ["tighten checkout@https://shop.example.test post@https://blog.example.test"] && more.staged.isEmpty,
                  "TAKE-BACK: all six switches go off at once, unsigned, and nothing else is removed")
        }

        // ------------------------------------------------------------ MOTION
        do {
            var before = Snapshot()
            let after = Snapshot()
            before.approvals = [shown]
            check(GaddiState.cardMotion(from: before, to: before) == nil
                  && (CF.reducedMotion ? GaddiState.cardMotion(from: before, to: after) == nil : GaddiState.cardMotion(from: before, to: after) != nil),
                  "a card arriving or leaving moves, unless Reduce Motion is on; a refresh with the same cards does not")
        }

        // ------------------------------------------------------------ a script wraps only where a token ends
        do {
            let script = "document.querySelectorAll('#order-summary .line-item[data-sku]').forEach(item => item.remove())"
            let tokens = ScriptFact.tokens(script)
            check(tokens.joined() == script && tokens.allSatisfy { token in token.dropLast().allSatisfy { !ScriptFact.breakAfter.contains($0) } }
                  && tokens.contains("querySelectorAll(") && tokens.contains("'#order-summary "),
                  "a script breaks only after a space or punctuation, never inside a name, and nothing is inserted")
            let card = Approval(["id": "eval1", "kind": "eval", "tab": 3, "caller": "codex", "detail": script, "url": "https://shop.example.test/cart",
                                 "reason": "page script that can change the page", "expiresAt": expires])!
            let shot = try shoot(ApprovalTile(approval: card, enabled: true) { _ in }, "script-wrap", width: tileWidth)
            check(shot.strings.contains("Script  " + script) && shot.textsFit(), "the script is on the card whole, as it runs, and fits")
        }
        // ------------------------------------------------------------ figures measured as drawn
        do {
            // Tabular figures differ in width from proportional ones; a time at its own tight width must still measure
            // as one line (the grant tile's "until 04:48" failed the remote suite's geometry check at some minutes).
            let times = ["04:48", "00:00", "11:11", "08:44", "23:59", "14:47"]
            let shot = try shoot(VStack(alignment: .leading) {
                ForEach(times, id: \.self) { time in Words("codex · until \(time)", size: 12.5, weight: .semibold, figures: true) }
            }, "figures", width: tileWidth)
            check(shot.textsFit(), "a text set in tabular figures is measured in the face it is drawn in")
        }
        print("== app views: \(passed) passed, 0 failed")
    }
}
