// STAGED in the app, through the views a user presses: a loosening (a switch turned on, a site typed in, a site
// dragged onto a switch or onto Test zones) never reaches the broker until Save, and then only signed; a tightening
// (a switch turned off) reaches it at once, unsigned, carrying none of what is staged; and what Save signs after a
// drag is the canonical text of what the screen shows. A fake daemon (tests/app/fake-daemon.ts, mode kinds) and a
// disposable software key stand in for the broker and Touch ID; staged.test.sh verifies the signatures afterwards with
// the broker's own verifier and message functions.
import AppKit
import CryptoKit
import SwiftUI

@main struct StagedChecks {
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
        let vectorsPath = URL(fileURLWithPath: CommandLine.arguments[2])
        let light = NSAppearance(named: .aqua)!
        func shoot<V: View>(_ view: V, _ name: String, width: CGFloat = Metrics.panelWidth) throws -> Shot {
            try renderShot(view, width: width, name: name, appearance: light, directory: directory)
        }

        // What reaches the broker, call by call; what Touch ID was asked to sign, message by message.
        let client = SocketClient()
        var sent: [(method: String, params: JSONObject)] = []
        let call: KindsSave.Call = { sent.append(($0, $1)); return try client.call($0, $1) }
        func writes() -> [String] { sent.map(\.method).filter { $0 != "kinds.get" } }
        let key = P256.Signing.PrivateKey()
        var signed: [String] = []
        let sign: (String) throws -> Data = { message in signed.append(message); return try key.signature(for: Data(message.utf8)).derRepresentation }

        let state = GaddiState(version: "test")
        state.connected = true; state.keyReady = true
        func refresh() throws {
            var snapshot = state.snapshot
            snapshot.kinds = KindsView(try call("kinds.get", [:]))
            state.update(snapshot)
        }
        try refresh()
        // The host's two paths run in StagedHost, the code AppController runs. Only the hooks are the test's: the
        // broker's queue is one the test steps by hand (so a refresh can be held back), Touch ID is a software key.
        var queued: [() -> Void] = []
        func pump() { while !queued.isEmpty { queued.removeFirst()() } }
        var errors: [String] = []
        var prompts: [String] = []
        let host = StagedHost(state: state, hooks: StagedHost.Hooks(
            call: call,
            work: { queued.append($0) },
            main: { $0() },
            refresh: { do { try refresh() } catch { errors.append(error.localizedDescription) } },
            authenticated: { reason, operation in
                // As AppController.authenticated: only when connected, key ready and not busy; busy until it is done.
                guard state.canDecide else { return }
                state.busy = true; prompts.append(reason)
                queued.append {
                    do { try operation(sign); try refresh() } catch { errors.append(error.localizedDescription) }
                    state.busy = false
                }
            }))
        state.actions.tighten = host.tighten
        state.actions.save = host.save
        state.tab = .allowed
        state.expanded = ["delete"]
        check(state.kinds?.allowed.map(\.kind) == ["script"] && state.kinds?.switches.first { $0.kind == "checkout" }?.sites == ["https://shop.example.test"],
              "the tabs start from the broker's settings")

        // ------------------------------------------------------------ loosening: staged, nothing sent
        var shot = try shoot(GaddiView(state: state, surface: .panel), "staged-0")
        shot.toggles.first { $0.label == "Posting and publishing" }!.press()
        shot = try shoot(GaddiView(state: state, surface: .panel), "staged-1")
        shot.all.first { $0.role == .field && $0.label == "Add a site, such as shop.example.com" }!.submit!("drafts.example.test")
        // A site row dragged onto another switch's tile, and onto Test zones: the payload the row's drag carries.
        shot = try shoot(GaddiView(state: state, surface: .window, width: 980), "staged-2", width: 980)
        let deleting = shot.all.first { $0.role == .drop && $0.label == "Deleting" }!
        let zones = shot.all.first { $0.role == .drop && $0.label == "Test zones" }!
        check(deleting.enabled && zones.enabled, "a switch's tile and Test zones take a dropped site")
        let droppedOnSwitch = deleting.drop!(GaddiState.dragPrefix + "https://shop.example.test")
        let droppedOnZones = zones.drop!(GaddiState.dragPrefix + "https://shop.example.test")
        // STAGED-DROP: a link or plain text dragged in from another app is not Gaddi's payload.
        let beforeForeign = state.staged
        let foreign = ["https://elsewhere.example.test", "elsewhere.example.test", "https://elsewhere.example.test/page?x=1"]
        let foreignTaken = foreign.contains { deleting.drop!($0) || zones.drop!($0) }
        check(!foreignTaken && state.staged == beforeForeign,
              "STAGED-DROP: text or a link dragged from another app stages nothing")
        pump()
        check(writes().isEmpty && signed.isEmpty, "STAGED: a loosening never reaches the broker before Save, not even as a preview")
        check(droppedOnSwitch && droppedOnZones && state.staged.count == 4
              && state.staged.kinds.modes == ["post": "allow"]
              && state.staged.kinds.added == ["delete": ["https://drafts.example.test", "https://shop.example.test"]]
              && state.staged.zones == ["https://shop.example.test"],
              "a switch turned on, a site typed in and a site dragged onto a switch and onto Test zones are staged")
        shot = try shoot(GaddiView(state: state, surface: .panel), "staged-3")
        check(shot.strings.contains("4 changes") && shot.buttons.contains { $0.label == "Save with Touch ID" && $0.enabled && $0.style == "filled" }
              && shot.toggles.first { $0.label == "Posting and publishing" }?.on == true,
              "the Save bar counts what is staged, and the switch shows on")
        let words = Staging.changes(state.staged).map(\.words)
        check(words.count == 4 && words.prefix(3).allSatisfy(shot.strings.contains) && !shot.strings.contains(words[3])
              && shot.buttons.contains { $0.label == "Show all 4" },
              "STAGED-WORDS: the Save bar lists what Save signs, in the Touch ID sheet's words")
        // What can go wrong is part of those words, so it is on the Save bar and on the Touch ID sheet whichever tab
        // or surface Save is pressed from.
        check(["script", "checkout", "upload", "delete", "post", "signin"].allSatisfy { kind in
                  !KindWords.risk(kind).isEmpty && Staging.Change.on(kind).words.hasSuffix(KindWords.risk(kind))
                      && Staging.Change.site(kind, "https://a.example.test").words.hasSuffix(KindWords.risk(kind))
                      && Staging.prompt([.on(kind)]).contains(KindWords.risk(kind)) }
              && Staging.prompt([.on("post")]).contains("Other people may see it before you do."),
              "STAGED-WORDS: a kind turned on is named with what can go wrong, on the bar and on the sheet")

        // ------------------------------------------------------------ tightening: at once, unsigned, alone
        sent.removeAll()
        shot.toggles.first { $0.label == "Page scripts" }!.press()
        pump()
        let tightening = sent.filter { $0.method == "kinds.set" }
        check(errors.isEmpty && state.saveError == nil && tightening.count == 1 && tightening[0].params["proof"] == nil
              && (tightening[0].params["kinds"] as? JSONObject).map { ($0 as NSDictionary) == (["checkout": ["sites": ["https://shop.example.test"]]] as NSDictionary) } == true
              && signed.isEmpty && state.kinds?.allowed.isEmpty == true && state.staged.count == 4 && state.tightening == 0,
              "STAGED: a tightening reaches the broker at once, unsigned, and carries none of what is staged")

        // ------------------------------------------------------------ reordering tiles: nothing sent, nothing signed
        sent.removeAll()
        let before = KindsDraft(base: state.kinds!, edits: state.staged.kinds).canonical
        state.moveTile(group: "everyday", ids: state.ordered("everyday", KindWords.everyday), index: 0, by: 1)
        state.commitOrder("seen", ["delete", "post"])
        check(state.ordered("everyday", KindWords.everyday).first == "checkout" && writes().isEmpty && signed.isEmpty
              && KindsDraft(base: state.kinds!, edits: state.staged.kinds).canonical == before,
              "reordering tiles by drag sends nothing, signs nothing and leaves the signed text as it was")

        // ------------------------------------------------------------ remove, then Save before the refresh (S1)
        state.expanded = ["checkout", "delete"]
        shot = try shoot(GaddiView(state: state, surface: .panel), "staged-4a")
        shot.buttons.first { $0.label == "Remove shop.example.test from Cart and checkout" }!.press()
        // STAGED-STALE: while the removal is on its way, Save is unavailable on screen and in the host.
        shot = try shoot(GaddiView(state: state, surface: .panel), "staged-4w")
        let waiting = shot.buttons.first { $0.label == "Save with Touch ID" }
        waiting?.press(); host.save()
        check(state.tightening == 1 && waiting?.enabled == false && prompts.isEmpty && signed.isEmpty && queued.count == 1
              && shot.strings.contains("Saving waits until your last removal has reached Gaddi."),
              "STAGED-STALE: Save is unavailable while a removal is on its way")
        pump()
        check(state.kinds?.switches.first { $0.kind == "checkout" }?.sites == [] && state.tightening == 0 && state.saveError == nil,
              "the removal applied, and Save is available again once the screen shows it")

        // ------------------------------------------------------------ Save: one press, everything signed
        sent.removeAll()
        let base = state.kinds!
        let shown = KindsDraft(base: base, edits: state.staged.kinds)
        shot = try shoot(GaddiView(state: state, surface: .panel), "staged-4")
        shot.buttons.first { $0.label == "Save with Touch ID" }!.press()
        // While Touch ID is up: the sheet's reason, and the bar it points to.
        let pressed = try shoot(GaddiView(state: state, surface: .panel), "staged-4b")
        let listed = Staging.changes(state.staged).map(\.words)
        pump()
        let set = sent.filter { $0.method == "kinds.set" }
        let zoneAdds = sent.filter { $0.method == "zones.add" }
        check(errors.isEmpty && state.saveError == nil && set.count == 1 && zoneAdds.count == 1 && signed.count == 2,
              "Save sends each staged loosening once, signed")
        check(shown.canonical == "delete@https://drafts.example.test\ndelete@https://shop.example.test\npost=allow"
              && signed.first == "kinds.set|\(kindsDigest(shown.canonical))|\((set.first?.params["proof"] as? JSONObject)?["ts"] as? Int64 ?? -1)",
              "after a drag, Save signs the canonical text of what the screen shows, the dropped site included")
        check(!shown.canonical.contains("checkout@") && state.kinds?.switches.first { $0.kind == "checkout" }?.sites == [],
              "STAGED-STALE: a Save after a removal never brings the removed site back")
        check(signed.last?.hasPrefix("zones.add|https://shop.example.test|") == true && (zoneAdds.first?.params["proof"] as? JSONObject)?["sig"] != nil,
              "a site dropped on Test zones is saved with its own zones.add signature")
        // STAGED-WORDS: what was signed, read back into changes, is exactly what the bar listed in the sheet's words.
        let baseLines = Set(kindsCanonical(base.switches).split(separator: "\n").map(String.init))
        var signedLines: [String] = []
        for (kind, item) in set.first?.params["kinds"] as? JSONObject ?? [:] {
            let item = item as? JSONObject ?? [:]
            if item["mode"] as? String == "allow" { signedLines.append("\(kind)=allow") }
            signedLines += (item["sites"] as? [String] ?? []).map { "\(kind)@\($0)" }
        }
        var fromSigned: [String] = Set(signedLines).subtracting(baseLines).sorted().map { line in
            if line.hasSuffix("=allow") { return Staging.Change.on(String(line.dropLast(6))).words }
            let parts = line.split(separator: "@", maxSplits: 1).map(String.init)
            return Staging.Change.site(parts[0], parts[1]).words
        }
        fromSigned += zoneAdds.map { Staging.Change.zone($0.params["site"] as! String).words }
        check(Set(fromSigned) == Set(listed) && fromSigned.count == listed.count && listed.allSatisfy(pressed.strings.contains),
              "STAGED-WORDS: the Save bar lists what Save signs, in the Touch ID sheet's words")
        check(prompts == ["Save 4 changes: " + listed.prefix(3).joined(separator: "; ") + " and 1 more, listed in Gaddi"]
              && pressed.buttons.contains { $0.label == "Show fewer" },
              "STAGED-WORDS: a sheet that counts what it does not name is shown only while the bar lists every change")
        check(state.staged.isEmpty && state.kinds?.switches.first { $0.kind == "delete" }?.sites == ["https://drafts.example.test", "https://shop.example.test"]
              && state.kinds?.allowed.map(\.kind) == ["post"], "after Save the tabs show what the broker now holds, and nothing is staged")

        // ------------------------------------------------------------ two removals in quick succession (S1)
        sent.removeAll()
        state.expanded = ["delete"]
        shot = try shoot(GaddiView(state: state, surface: .panel), "staged-5")
        shot.buttons.first { $0.label == "Remove drafts.example.test from Deleting" }!.press()
        shot.buttons.first { $0.label == "Remove shop.example.test from Deleting" }!.press()
        check(state.tightening == 2, "two removals pressed before either refresh are both on their way")
        pump()
        check(errors.isEmpty && state.saveError == nil && state.kinds?.switches.first { $0.kind == "delete" }?.sites == []
              && sent.filter { $0.method == "kinds.set" }.allSatisfy { $0.params["proof"] == nil } && signed.count == 2,
              "STAGED-STALE: two removals in quick succession both apply, unsigned")

        // ------------------------------------------------------------ the re-read after Touch ID (S1)
        shot = try shoot(GaddiView(state: state, surface: .panel), "staged-6")
        shot.toggles.first { $0.label == "Deleting" }!.press()
        // Posting is turned off behind this screen's back (another Gaddi, the command line), and the screen has not
        // been redrawn: Save must not sign the view from before.
        _ = try call("kinds.set", ["kinds": [:] as JSONObject])
        shot = try shoot(GaddiView(state: state, surface: .panel), "staged-7")
        shot.buttons.first { $0.label == "Save with Touch ID" }!.press()
        pump()
        check(signed.count == 2 && sent.filter { $0.method == "kinds.set" && $0.params["proof"] != nil }.isEmpty
              && state.saveError == StagedHost.lookAgain && state.kinds?.allowed.isEmpty == true && state.staged.kinds.modes == ["delete": "allow"],
              "STAGED-STALE: after Touch ID, Save re-reads the switches and signs nothing that differs from the screen")

        let vectors: JSONObject = [
            "publicKey": key.publicKey.pemRepresentation,
            "set": ["kinds": set[0].params["kinds"]!, "proof": set[0].params["proof"]!, "canonical": shown.canonical],
            "zone": ["site": zoneAdds[0].params["site"]!, "proof": zoneAdds[0].params["proof"]!],
            "tightening": tightening[0].params["kinds"]!,
        ]
        try JSONSerialization.data(withJSONObject: vectors).write(to: vectorsPath)
        print("== app staged: \(passed) passed, 0 failed")
    }
}
