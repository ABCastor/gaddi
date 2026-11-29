// KIND-SETTINGS, KIND-SIGNED and KIND-CARD in the app: the switches in Allowed, Save, kinds.changed and the two card
// additions. Rendered offscreen and read through the views' probes; a fake daemon (tests/app/fake-daemon.ts, mode kinds)
// and a disposable software key stand in for the broker and Touch ID, so neither the user's key nor the live socket is
// ever used. The signatures written here are verified afterwards by kinds.test.sh with the broker's own verifier.
import AppKit
import CryptoKit
import SwiftUI

@main struct KindsChecks {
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
        let arguments = CommandLine.arguments
        let directory = URL(fileURLWithPath: arguments[1], isDirectory: true)
        let vectorsPath = URL(fileURLWithPath: arguments[2])
        // Pictures for the reader: written to GADDI_KINDS_SHOTS too when it is set.
        let shots = ProcessInfo.processInfo.environment["GADDI_KINDS_SHOTS"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        if let shots { try FileManager.default.createDirectory(at: shots, withIntermediateDirectories: true) }
        func shoot<V: View>(_ view: V, _ width: CGFloat, _ name: String, _ appearance: NSAppearance, shot: String? = nil) throws -> Shot {
            let taken = try renderShot(view, width: width, name: name, appearance: appearance, directory: directory)
            if let shot, let shots { try FileManager.default.copyItem(at: directory.appendingPathComponent("\(name).png"), to: shots.appendingPathComponent(shot)) }
            return taken
        }
        func across(_ shot: Shot) -> Bool { shot.controlsFit(within: shot.root.bounds) }
        // Words a non-programmer should never have to read.
        let jargon = try NSRegularExpression(pattern: "\\b(eval|kinds?|origins?|hold|holds|held)\\b", options: [.caseInsensitive])
        func plain(_ strings: [String]) -> Bool {
            let bad = strings.filter { jargon.firstMatch(in: $0, range: NSRange($0.startIndex..., in: $0)) != nil }
            if !bad.isEmpty { print("JARGON \(bad)") }
            return bad.isEmpty
        }
        let light = NSAppearance(named: .aqua)!, dark = NSAppearance(named: .darkAqua)!

        // ------------------------------------------------------------ the switches, from a KindsView
        func view(_ modes: [String: String] = [:], sites: [String: [String]] = [:]) -> KindsView {
            let asked = ["script": 19, "checkout": 9, "upload": 5, "delete": 4, "post": 0, "signin": 1]
            let rows: [JSONObject] = switchableKinds.map { kind in
                var row: JSONObject = ["kind": kind, "mode": modes[kind] ?? "ask", "asked7d": asked[kind]!, "sites": sites[kind] ?? []]
                if kind == "upload" { row["sitesFrom"] = "uploads.remember" }
                if kind == "signin" { row["sitesFrom"] = "signin.remember" }
                return row
            }
            return KindsView(["switches": rows, "alwaysAsks": ["money", "send", "account", "extension", "custom"].map { ["kind": $0, "asked7d": 1] },
                              "settings": [:], "canonical": "", "digest": ""])!
        }
        /// The Allowed tab over a view, with what its actions were asked to do.
        final class Recorder { var calls: [String] = [] }
        func allowedState(_ kinds: KindsView, expanded: Set<String> = [], keyReady: Bool = true, recorder: Recorder) -> GaddiState {
            let state = GaddiState(version: "test")
            state.connected = true; state.keyReady = keyReady
            var snapshot = Snapshot(); snapshot.kinds = kinds
            state.update(snapshot)
            state.expanded = expanded
            state.tab = .allowed
            // What the tightening changes, line by line (the order of the signed text is checked on its own below).
            state.actions.tighten = { recorder.calls.append("tighten " + $0.canonical.split(separator: "\n").sorted().joined(separator: " ")) }
            state.actions.revokeUpload = { recorder.calls.append("revoke upload \($0)") }
            state.actions.revokeSignin = { recorder.calls.append("revoke signin \($0)") }
            state.actions.save = { recorder.calls.append("save") }
            return state
        }
        let names = switchableKinds.map(KindWords.name)
        let base = view()
        let allowed = view(["script": "allow", "checkout": "allow"], sites: ["post": ["https://blog.example.test"], "upload": ["https://files.example.test"]])
        for (theme, appearance) in [("light", light), ("dark", dark)] {
            for width: CGFloat in [528, Metrics.panelWidth - 2 * Metrics.edge] {
                let tag = "\(theme)-\(Int(width))"
                let recorder = Recorder()
                let state = allowedState(base, recorder: recorder)
                let pane = try shoot(AllowedTab(state: state), width, "kinds-default-\(tag)", appearance, shot: tag == "light-528" ? "settings-default.png" : nil)
                let shown = pane.strings
                check(["Everyday", "Seen by others", "Always asks"].allSatisfy(shown.contains)
                      && KindWords.alwaysAsk.allSatisfy { shown.contains(KindWords.name($0)) && shown.contains(KindWords.line($0)) }
                      && pane.texts.filter { $0.label == "always asks" }.count == KindWords.alwaysAsk.count,
                      "default-\(tag): the pane names both groups, the fixed one as one sentence")
                check(names.allSatisfy { name in pane.toggles.contains { $0.label == name } } && switchableKinds.allSatisfy { shown.contains(KindWords.line($0)) },
                      "default-\(tag): six rows, each with its name and one line of what it covers and what can go wrong")
                check(shown.contains("asked 19× this week") && shown.contains("asked once this week") && !shown.contains { $0.hasPrefix("asked 0") },
                      "default-\(tag): each row says how often it asked in the last 7 days")
                check(pane.toggles.count == 6 && pane.toggles.allSatisfy { $0.on == false && $0.enabled },
                      "default-\(tag): every row has a switch, each off (asks)")
                check(Set(pane.buttons.map(\.label)) == Set(names) && !shown.contains { $0.hasSuffix("changes") || $0 == "1 change" },
                      "default-\(tag): no other controls; nothing to save yet")
                check(pane.textsFit() && across(pane), "default-\(tag): every line and control fits")
                check(plain(shown + pane.buttons.map(\.label)), "default-\(tag): no programmer words")
                pane.toggles.first { $0.label == "Page scripts" }!.press()
                check(state.staged.kinds.modes == ["script": "allow"] && recorder.calls.isEmpty,
                      "default-\(tag): a switch turned on stages that row only, and sends nothing")

                let openRecorder = Recorder()
                let openState = allowedState(allowed, expanded: ["post", "upload"], recorder: openRecorder)
                let open = try shoot(AllowedTab(state: openState), width, "kinds-allowed-\(tag)", appearance, shot: tag == "light-528" ? "settings-allowed.png" : nil)
                check(switchableKinds.compactMap { kind in open.toggles.first { $0.label == KindWords.name(kind) }?.on } == [true, true, false, false, false, false],
                      "allowed-\(tag): the two allowed switches are on")
                check(open.strings.contains("1 site") && open.strings.contains("blog.example.test") && open.strings.contains("files.example.test")
                      && open.strings.contains(KindWords.sitesNote("upload")),
                      "allowed-\(tag): an open list shows each allowed site, and says remembered uploads are removed at once")
                let removes = open.buttons.filter { $0.label.hasPrefix("Remove ") }
                check(removes.map(\.label).sorted() == ["Remove blog.example.test from Posting and publishing", "Remove files.example.test from File uploads"],
                      "allowed-\(tag): one Remove per site")
                check(open.textsFit() && across(open), "allowed-\(tag): every line and control fits")
                check(plain(open.strings + open.buttons.map(\.label)), "allowed-\(tag): no programmer words")
                open.buttons.first { $0.label == "File uploads" }!.press()
                removes.first { $0.label.hasSuffix("File uploads") }!.press()
                open.buttons.first { $0.label == "Posting and publishing" }!.press()
                removes.first { $0.label.hasSuffix("Posting and publishing") }!.press()
                check(openRecorder.calls == ["revoke upload https://files.example.test", "tighten checkout=allow script=allow"]
                      && openState.expanded.isEmpty && openState.staged.isEmpty,
                      "allowed-\(tag): the list and Remove each do exactly their own thing")
            }
        }
        // The Save bar says what it needs. A loosening is staged; Save asks Touch ID once.
        var looser = KindsEdits(); looser.modes["post"] = "allow"
        let draftLoose = KindsDraft(base: allowed, edits: looser)
        do {
            let recorder = Recorder()
            let state = allowedState(allowed, recorder: recorder)
            state.setSwitch("post", on: true)
            let signedPane = try shoot(GaddiView(state: state, surface: .panel), Metrics.panelWidth, "kinds-save-signed", light)
            let save = signedPane.buttons.first { $0.label.hasPrefix("Save") }
            let post = signedPane.toggles.first { $0.label == "Posting and publishing" }
            check(save?.label == "Save with Touch ID" && save?.style == "filled" && save?.enabled == true && signedPane.strings.contains("1 change")
                  && post?.on == true && signedPane.strings.contains("not saved") && recorder.calls.isEmpty,
                  "a change that lets agents do more says Save needs Touch ID, and which row changed")
            save?.press()
            check(recorder.calls == ["save"], "Save asks to save once")
            let keyless = allowedState(allowed, expanded: ["post", "upload"], keyReady: false, recorder: Recorder())
            keyless.setSwitch("post", on: true)
            let keylessShot = try shoot(GaddiView(state: keyless, surface: .panel), Metrics.panelWidth, "kinds-save-keyless", light)
            check(keylessShot.buttons.first { $0.label == "Save with Touch ID" }?.enabled == false, "without a signing key a loosening Save is disabled")
            check(keylessShot.buttons.filter { $0.label.hasPrefix("Remove ") }.sorted { $0.label < $1.label }.map(\.enabled) == [true, false]
                  && keylessShot.buttons.first { $0.label.hasSuffix("from File uploads") }?.enabled == false,
                  "without a signing key a remembered upload site cannot be removed here, a switch's own site can")
            let tightRecorder = Recorder()
            let tightState = allowedState(allowed, recorder: tightRecorder)
            tightState.setSwitch("script", on: false)
            let tightPane = try shoot(GaddiView(state: tightState, surface: .panel), Metrics.panelWidth, "kinds-tighten", light)
            check(tightRecorder.calls == ["tighten checkout=allow post@https://blog.example.test"] && tightState.staged.isEmpty
                  && !tightPane.buttons.contains { $0.label.hasPrefix("Save") },
                  "a change that only makes agents ask more saves without Touch ID")
            state.saveError = "Not saved: a refused host or an address the user protected cannot be allowed"
            let refusedPane = try shoot(GaddiView(state: state, surface: .panel), Metrics.panelWidth, "kinds-refused", light)
            check(refusedPane.strings.contains("Not saved: a refused host or an address the user protected cannot be allowed")
                  && refusedPane.buttons.contains { $0.label == "Save with Touch ID" && $0.enabled } && refusedPane.strings.contains("not saved"),
                  "a broker refusal is shown, and the edits stay unsaved")
        }

        // ------------------------------------------------------------ the draft and the signed text
        check(KindsView(["switches": []]) == nil && KindsView(["switches": [["kind": "script", "mode": "never", "sites": [], "asked7d": 0]]]) == nil
              && KindsView(["switches": [["kind": "script", "mode": "ask", "sites": [], "asked7d": 0], ["kind": "script", "mode": "ask", "sites": [], "asked7d": 0]]]) == nil
              && KindsView(["switches": [["kind": "script", "mode": "ask", "sites": [], "asked7d": 0, "sitesFrom": "elsewhere"]]]) == nil,
              "a malformed or ambiguous settings view is refused whole")
        check(KindsDraft(base: allowed, edits: KindsEdits()).canonical == "checkout=allow\npost@https://blog.example.test\nscript=allow",
              "the signed text lists allowed switches and their own sites, sorted, and leaves the remembered upload sites out")
        check((draftLoose.settings as NSDictionary) == (["script": ["mode": "allow"], "checkout": ["mode": "allow"],
                "post": ["mode": "allow", "sites": ["https://blog.example.test"]]] as NSDictionary), "Save sends the complete new settings")
        let reset = KindsDraft(base: allowed, edits: KindsDraft.reset(allowed))
        check(reset.isDefault && reset.changed && reset.settings.isEmpty
              && reset.switches.first { $0.kind == "upload" }?.sites == ["https://files.example.test"],
              "Reset to defaults puts every switch on Ask and clears their sites; remembered upload sites keep their own Remove")
        var removed = KindsEdits(); removed.removed["post"] = ["https://blog.example.test"]
        check(KindsDraft(base: allowed, edits: removed).canonical == "checkout=allow\nscript=allow", "a removed site leaves the signed text")
        check(KindsDraft(base: allowed, edits: KindsEdits()).changed == false, "no edits, nothing to save")
        // Edits sit on top of the broker's latest view: a change made elsewhere is never undone by an unrelated Save.
        let elsewhere = view(["script": "allow", "checkout": "allow", "delete": "allow"], sites: ["post": ["https://blog.example.test"]])
        check(KindsDraft(base: elsewhere, edits: looser).settings["delete"] != nil, "a pending edit keeps what changed elsewhere since")
        var vectors: [JSONObject] = [base, allowed, elsewhere].map { v in
            let draft = KindsDraft(base: v, edits: KindsEdits())
            return ["settings": draft.settings, "canonical": draft.canonical, "digest": draft.digest]
        }
        vectors.append(["settings": draftLoose.settings, "canonical": draftLoose.canonical, "digest": draftLoose.digest])
        check(try kindsSetMessage(digest: draftLoose.digest, timestamp: 1_700_000_000_000) == "kinds.set|\(draftLoose.digest)|1700000000000",
              "Touch ID signs kinds.set, the digest of the settings shown, and the time")

        // ------------------------------------------------------------ cards
        let key = P256.Signing.PrivateKey()
        func card(_ object: JSONObject, name: String, shot: String? = nil) throws -> (Shot, [String]) {
            var choices: [String] = []
            let taken = try shoot(ApprovalTile(approval: Approval(object)!, enabled: true) { choices.append($0) }, 528, name, light, shot: shot)
            for button in taken.buttons { button.press() }
            return (taken, choices)
        }
        let expires = Date().addingTimeInterval(540).timeIntervalSince1970 * 1000
        let scriptObject: JSONObject = ["id": "script1", "kind": "eval", "tab": 12, "caller": "codex", "detail": "document.querySelector('#size-m').click()",
            "url": "https://shop.example.test/item/42", "reason": "page script that can change the page", "holdKind": "script",
            "alwaysKind": ["kind": "script", "site": "https://shop.example.test"], "grantRules": ["script https://shop.example.test"],
            "context": ["agent": "Pi", "chat": "Fixture shopping", "why": "Pick the medium size"],
            "allows": "This one action, once, within 10 minutes at most.", "expiresAt": expires]
        for width: CGFloat in [528, Metrics.panelWidth - 2 * Metrics.edge] {
            let taken = try shoot(ApprovalTile(approval: Approval(scriptObject)!, enabled: true) { _ in }, width, "card-script-\(Int(width))", light,
                                  shot: width == 528 ? "card-script.png" : nil)
            check(taken.textsFit(within: taken.frame(taken.tiles[0])) && taken.controlsFit(within: taken.frame(taken.tiles[0])),
                  "script card at \(Int(width)): every line and both buttons fit")
        }
        let (scriptCard, scriptChoices) = try card(scriptObject, name: "card-script-choices")
        check(scriptCard.buttons.map(\.label) == ["Deny", "Allow once", "Always allow scripts on shop.example.test"],
              "a script card offers Allow once and Always allow scripts on its site")
        check(scriptChoices == ["deny", "grant", "remember"], "the card's three buttons route to deny, once and always")
        let stakes = ["This moves money.", "This sends a message as you.", "This changes account security."]
        check(!scriptCard.strings.contains(where: stakes.contains), "a script card carries no at-stake line")
        check(plain(scriptCard.buttons.map(\.label) + stakes), "the new card words are plain")
        let script = Approval(scriptObject)!
        let once = try script.signingMessage(verb: "grant", timestamp: 1_700_000_000_000)
        check(try script.signingMessage(verb: "grant", timestamp: 1_700_000_000_000, remember: true) == once + "|remember-kind|script|https://shop.example.test",
              "Always allow <kind> signs remember-kind with the kind and the exact site")
        let ts = Int64(Date().timeIntervalSince1970 * 1000)
        let always = try script.signingMessage(verb: "grant", timestamp: ts, remember: true)
        var cardVectors: JSONObject = ["approval": scriptObject, "publicKey": key.publicKey.pemRepresentation,
            "always": ["ts": ts, "sig": try key.signature(for: Data(always.utf8)).derRepresentation.base64EncodedString()]]
        var plainScript = scriptObject; plainScript["alwaysKind"] = nil
        let (plainCard, _) = try card(plainScript, name: "card-script-plain")
        check(plainCard.buttons.map(\.label) == ["Deny", "Approve with Touch ID"], "a card the broker offers no Always allow shows none, as before")
        do { _ = try Approval(plainScript)!.signingMessage(verb: "grant", timestamp: 1, remember: true); check(false, "a card without the offer cannot sign Always") }
        catch { check(true, "a card without the offer cannot sign Always") }
        var foreign = scriptObject; foreign["alwaysKind"] = ["kind": "money", "site": "https://shop.example.test"]
        check(Approval(foreign)!.alwaysAllow == nil, "an offer for a kind without a switch is ignored")
        foreign["alwaysKind"] = ["kind": "script", "site": "https://shop.example.test/path"]
        check(Approval(foreign)!.alwaysAllow == nil, "an offer for anything but an exact site is ignored")
        var long = scriptObject; long["alwaysKind"] = ["kind": "checkout", "site": "https://a-very-long-shop-name.subdomain.example.test"]
        let longCard = try shoot(ApprovalTile(approval: Approval(long)!, enabled: true) { _ in }, Metrics.panelWidth - 2 * Metrics.edge, "card-long-site", light)
        check(longCard.buttons.contains { $0.label == "Always allow cart and checkout on this site" && $0.help?.contains("https://a-very-long-shop-name.subdomain.example.test") == true }
              && across(longCard), "a site too long for the button says this site and names it in the tooltip")
        // An older Always allow (a remembered upload) keeps its own button and signed form.
        let upload: JSONObject = ["id": "up1", "kind": "upload", "tab": 7, "detail": "a.png (1 KB)", "caller": "pi", "url": "https://files.example.test/new",
            "site": "https://files.example.test", "rememberable": true, "reason": "upload of a local file", "holdKind": "upload", "expiresAt": expires]
        let (uploadCard, _) = try card(upload, name: "card-upload")
        let uploadAlways = try Approval(upload)!.signingMessage(verb: "grant", timestamp: 1, remember: true)
        check(uploadCard.buttons.map(\.label) == ["Deny", "Allow once", "Always allow uploads on this site"]
              && uploadAlways.hasSuffix("|remember|https://files.example.test"),
              "an upload card keeps its existing Always allow and signature")
        let payObject: JSONObject = ["id": "pay1", "kind": "click", "tab": 12, "caller": "codex", "detail": "Pay now", "url": "https://shop.example.test/checkout/payment",
            "reason": "verb:pay now", "holdKind": "money", "atStake": "This moves money.",
            "context": ["agent": "Pi", "chat": "Fixture shopping", "why": "Finish the order"],
            "allows": "This one action, once, within 10 minutes at most.", "expiresAt": expires]
        for width: CGFloat in [528, Metrics.panelWidth - 2 * Metrics.edge] {
            let taken = try shoot(ApprovalTile(approval: Approval(payObject)!, enabled: true) { _ in }, width, "card-payment-\(Int(width))", light,
                                  shot: width == 528 ? "card-payment.png" : nil)
            check(taken.textsFit(within: taken.frame(taken.tiles[0])), "payment card at \(Int(width)): every line fits")
        }
        let (payCard, _) = try card(payObject, name: "card-payment-choices")
        let payTexts = payCard.strings
        check(payTexts.contains("This moves money.") && payTexts.firstIndex(of: "This moves money.")! < payTexts.firstIndex { $0.hasPrefix("Why  ") }!,
              "a payment card shows its at-stake line under where it happens")
        check(payCard.buttons.map(\.label) == ["Deny", "Approve with Touch ID"], "a payment card offers no lasting choice")
        var quiet = payObject; quiet["atStake"] = nil
        check(!(try shoot(ApprovalTile(approval: Approval(quiet)!, enabled: true) { _ in }, 528, "card-payment-quiet", light)).strings.contains("This moves money."),
              "the at-stake line appears only when the broker sends it")

        // ------------------------------------------------------------ Save and kinds.changed against the fake daemon
        let client = SocketClient()
        var methods: [String] = []
        let call: KindsSave.Call = { methods.append($0); return try client.call($0, $1) }
        guard let start = KindsView(try call("kinds.get", [:])) else { fatalError("fake daemon sent no settings") }
        check(start.allowed.map(\.kind) == ["script"], "the pane reads the broker's settings")
        var signed: [String] = []
        let signer: (String) throws -> Data = { message in signed.append(message); return try key.signature(for: Data(message.utf8)).derRepresentation }
        var loosen = KindsEdits(); loosen.modes["post"] = "allow"
        let loose = KindsDraft(base: start, edits: loosen)
        do { _ = try KindsSave.save(loose, call: call, sign: nil); check(false, "a loosening save without Touch ID is refused before sending") }
        catch { check(signed.isEmpty && !methods.contains("kinds.set"), "a loosening save without Touch ID is refused before sending") }
        let afterLoose = try KindsSave.save(loose, call: call, sign: signer)
        check(signed.count == 1 && signed[0].hasPrefix("kinds.set|\(loose.digest)|") && afterLoose.allowed.map(\.kind) == ["script", "post"],
              "a loosening Save previews, then sends kinds.set signed over the digest of the settings shown")
        let message = signed[0]
        cardVectors["kinds"] = ["settings": loose.settings, "message": message, "ts": Int64(message.split(separator: "|")[2])!,
            "sig": try key.signature(for: Data(message.utf8)).derRepresentation.base64EncodedString()]
        var tighten = KindsEdits(); tighten.modes["script"] = "ask"; tighten.removed["checkout"] = ["https://shop.example.test"]
        let tight = KindsDraft(base: afterLoose, edits: tighten)
        let afterTight = try KindsSave.save(tight, call: call, sign: signer)
        check(signed.count == 1 && afterTight.allowed.map(\.kind) == ["post"] && afterTight.switches.first { $0.kind == "checkout" }!.sites.isEmpty,
              "a Save that only takes authority away sends no signature")
        _ = try call("test.kinds-lie", [:])
        var lie = KindsEdits(); lie.modes["checkout"] = "allow"
        do { _ = try KindsSave.save(KindsDraft(base: afterTight, edits: lie), call: call, sign: signer); check(false, "a preview naming other settings is refused before Touch ID signs") }
        catch { check(signed.count == 1, "a preview naming other settings is refused before Touch ID signs") }
        _ = try call("test.kinds-refuse", [:])
        let refusedDraft = KindsDraft(base: afterTight, edits: lie)
        var refusal = ""
        do { _ = try KindsSave.save(refusedDraft, call: call, sign: signer) } catch { refusal = error.localizedDescription }
        let unchanged = KindsView(try call("kinds.get", [:]))!
        check(refusal == "a refused host or an address the user protected cannot be allowed" && unchanged == afterTight
              && KindsDraft(base: unchanged, edits: lie).changed, "a broker refusal reaches the pane and nothing is marked saved")
        // kinds.changed: the model refreshes on the event, well before its five-second poll.
        let model = BrowserModel()
        var snapshots: [Snapshot] = [], changedAt: Date?, seenAt: Date?
        let done = DispatchSemaphore(value: 0)
        model.onSnapshot = { snapshot in
            snapshots.append(snapshot)
            if snapshots.count == 1 { changedAt = Date(); DispatchQueue.global().async { _ = try? client.call("test.kinds-change") } }
            if snapshot.kinds?.allowed.map(\.kind) == ["delete", "post"] && snapshots.count > 1 { seenAt = Date(); done.signal() }
        }
        model.onEvent = { name, _ in if name == "kinds.changed" { print("EVENT kinds.changed") } }
        model.start()
        let waited = done.wait(timeout: .now() + 4)
        model.stop()
        check(waited == .success && seenAt!.timeIntervalSince(changedAt!) < 2, "kinds.changed updates the settings the pane shows")
        let redrawn = GaddiState(version: "test")
        redrawn.connected = true; redrawn.keyReady = true
        var eventSnapshot = Snapshot(); eventSnapshot.kinds = snapshots.last!.kinds!
        redrawn.update(eventSnapshot)
        let updated = try shoot(AllowedTab(state: redrawn), 528, "kinds-event", light)
        check(switchableKinds.compactMap { kind in updated.toggles.first { $0.label == KindWords.name(kind) }?.on }
              == [false, false, false, true, true, false], "the pane redrawn from the event shows the change")

        // ------------------------------------------------------------ the header (was: the menu's Allowed row)
        do {
            let state = allowedState(view(["script": "allow", "checkout": "allow"]), recorder: Recorder())
            state.tab = .allowed
            let on = try shoot(GaddiView(state: state, surface: .panel), Metrics.panelWidth, "kinds-header", light)
            check(on.strings.contains("2 of 6 run without asking · 5 always ask"), "the header says how many switches are on")
            let none = allowedState(base, recorder: Recorder()); none.tab = .allowed
            check((try shoot(GaddiView(state: none, surface: .panel), Metrics.panelWidth, "kinds-header-none", light)).strings
                    .contains("0 of 6 run without asking · 5 always ask"), "and says none when every switch asks")
        }

        cardVectors["canonical"] = vectors
        try JSONSerialization.data(withJSONObject: cardVectors).write(to: vectorsPath)
        print("PNG directory: \(directory.path)")
        print("== app kinds: \(passed) passed, 0 failed")
    }
}
