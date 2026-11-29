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
        let committer = Committer(call: call)

        let state = GaddiState(version: "test")
        state.connected = true; state.keyReady = true
        func refresh() throws {
            var snapshot = state.snapshot
            snapshot.kinds = KindsView(try call("kinds.get", [:]))
            state.update(snapshot)
        }
        try refresh()
        // The host's two paths, as AppController wires them: a tightening is sent at once; Save signs what is staged.
        var errors: [String] = []
        state.actions.tighten = { draft in
            do { try committer.tighten(draft); try refresh() } catch { errors.append(error.localizedDescription) }
        }
        var saved: [String] = []
        state.actions.save = {
            do {
                saved = try committer.save(state.staged, base: state.kinds, sign: sign)
                state.discard(); try refresh()
            } catch { errors.append(error.localizedDescription) }
        }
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
        check(Staging.prompt(state.staged).contains("posting") && Staging.prompt(state.staged).contains("deleting on drafts.example.test, shop.example.test")
              && Staging.prompt(state.staged).contains("make shop.example.test a test zone"),
              "the Touch ID sheet names every staged change")

        // ------------------------------------------------------------ tightening: at once, unsigned, alone
        sent.removeAll()
        shot.toggles.first { $0.label == "Page scripts" }!.press()
        let tightening = sent.filter { $0.method == "kinds.set" }
        check(errors.isEmpty && tightening.count == 1 && tightening[0].params["proof"] == nil
              && (tightening[0].params["kinds"] as? JSONObject).map { ($0 as NSDictionary) == (["checkout": ["sites": ["https://shop.example.test"]]] as NSDictionary) } == true
              && signed.isEmpty && state.kinds?.allowed.isEmpty == true && state.staged.count == 4,
              "STAGED: a tightening reaches the broker at once, unsigned, and carries none of what is staged")

        // ------------------------------------------------------------ reordering tiles: nothing sent, nothing signed
        sent.removeAll()
        let before = KindsDraft(base: state.kinds!, edits: state.staged.kinds).canonical
        state.moveTile(group: "everyday", ids: state.ordered("everyday", KindWords.everyday), index: 0, by: 1)
        state.commitOrder("seen", ["delete", "post"])
        check(state.ordered("everyday", KindWords.everyday).first == "checkout" && writes().isEmpty && signed.isEmpty
              && KindsDraft(base: state.kinds!, edits: state.staged.kinds).canonical == before,
              "reordering tiles by drag sends nothing, signs nothing and leaves the signed text as it was")

        // ------------------------------------------------------------ Save: one press, everything signed
        sent.removeAll()
        let shown = KindsDraft(base: state.kinds!, edits: state.staged.kinds)
        shot = try shoot(GaddiView(state: state, surface: .panel), "staged-4")
        shot.buttons.first { $0.label == "Save with Touch ID" }!.press()
        let set = sent.filter { $0.method == "kinds.set" }
        let zoneAdds = sent.filter { $0.method == "zones.add" }
        check(errors.isEmpty && saved.isEmpty && set.count == 1 && zoneAdds.count == 1 && signed.count == 2,
              "Save sends each staged loosening once, signed")
        check(shown.canonical == "checkout@https://shop.example.test\ndelete@https://drafts.example.test\ndelete@https://shop.example.test\npost=allow"
              && signed.first == "kinds.set|\(kindsDigest(shown.canonical))|\((set.first?.params["proof"] as? JSONObject)?["ts"] as? Int64 ?? -1)",
              "after a drag, Save signs the canonical text of what the screen shows, the dropped site included")
        check(signed.last?.hasPrefix("zones.add|https://shop.example.test|") == true && (zoneAdds.first?.params["proof"] as? JSONObject)?["sig"] != nil,
              "a site dropped on Test zones is saved with its own zones.add signature")
        check(state.staged.isEmpty && state.kinds?.switches.first { $0.kind == "delete" }?.sites == ["https://drafts.example.test", "https://shop.example.test"]
              && state.kinds?.allowed.map(\.kind) == ["post"], "after Save the tabs show what the broker now holds, and nothing is staged")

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
