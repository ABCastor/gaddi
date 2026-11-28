// KIND-SETTINGS, KIND-SIGNED and KIND-CARD in the app: the settings pane, Save, kinds.changed and the two card additions.
// Rendered offscreen; a fake daemon (tests/app/fake-daemon.ts, mode kinds) and a disposable software key stand in for the
// broker and Touch ID, so neither the user's key nor the live socket is ever used. The signatures written here are
// verified afterwards by kinds.test.sh with the broker's own verifier and message functions.
import AppKit
import CryptoKit

@main struct KindsChecks {
    static func main() throws {
        _ = NSApplication.shared
        var passed = 0
        func check(_ condition: Bool, _ label: String) {
            guard condition else { fputs("FAIL \(label)\n", stderr); exit(1) }
            passed += 1; print("PASS \(label)")
        }
        let arguments = CommandLine.arguments
        let directory = URL(fileURLWithPath: arguments[1], isDirectory: true)
        Typeface.register(URL(fileURLWithPath: arguments[2], isDirectory: true))
        let vectorsPath = URL(fileURLWithPath: arguments[3])
        // Pictures for the reader: written to GADDI_KINDS_SHOTS too when it is set.
        let shots = ProcessInfo.processInfo.environment["GADDI_KINDS_SHOTS"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        if let shots { try FileManager.default.createDirectory(at: shots, withIntermediateDirectories: true) }

        func descendants(_ view: NSView) -> [NSView] { view.subviews.flatMap { [$0] + descendants($0) } }
        func texts(_ view: NSView) -> [String] { descendants(view).compactMap { $0 as? NSTextField }.map(\.stringValue) }
        func buttons(_ view: NSView) -> [PanelButton] { descendants(view).compactMap { $0 as? PanelButton } }
        func render(_ view: NSView, width: CGFloat, name: String, appearance: NSAppearance, shot: String? = nil) throws {
            view.appearance = appearance
            view.widthAnchor.constraint(equalToConstant: width).isActive = true
            view.frame = NSRect(x: 36, y: 36, width: width, height: view.fittingSize.height)
            view.layoutSubtreeIfNeeded()
            let page = NSView(frame: NSRect(x: 0, y: 0, width: width + 72, height: view.frame.height + 72))
            page.appearance = appearance; page.wantsLayer = true; page.addSubview(view)
            page.layoutSubtreeIfNeeded()
            view.setFrameSize(NSSize(width: width, height: view.fittingSize.height))
            page.setFrameSize(NSSize(width: width + 72, height: view.frame.height + 72))
            page.layoutSubtreeIfNeeded()
            let image = page.bitmapImageRepForCachingDisplay(in: page.bounds)!
            appearance.performAsCurrentDrawingAppearance {
                page.layer?.backgroundColor = Palette.paper.cgColor
                page.cacheDisplay(in: page.bounds, to: image)
            }
            let png = image.representation(using: .png, properties: [:])!
            try png.write(to: directory.appendingPathComponent("\(name).png"))
            if let shot, let shots { try png.write(to: shots.appendingPathComponent(shot)) }
        }
        func fits(_ label: NSTextField, within view: NSView) -> Bool {
            let rect = label.convert(label.alignmentRect(forFrame: label.bounds), to: view)
            let measured = label.cell!.cellSize(forBounds: NSRect(x: 0, y: 0, width: label.bounds.width, height: 10000))
            let fits = !label.isHidden && rect.width > 0 && rect.height > 0
                && view.bounds.insetBy(dx: -1, dy: -1).contains(rect) && measured.height <= label.bounds.height + 1
                && (label.maximumNumberOfLines != 1 || measured.width <= label.bounds.width + 1)
            if !fits { print("TEXT GEOMETRY \(label.stringValue): rect=\(rect), needed=\(measured), container=\(view.bounds)") }
            return fits
        }
        func across(_ button: NSView, _ view: NSView) -> Bool {
            let frame = button.convert(button.bounds, to: view)
            return frame.minX >= -1 && frame.maxX <= view.bounds.width + 1 && frame.width >= button.intrinsicContentSize.width - 1
        }
        // Words a non-programmer should never have to read.
        let jargon = try NSRegularExpression(pattern: "\\b(eval|kinds?|origins?|hold|holds|held)\\b", options: [.caseInsensitive])
        func plain(_ strings: [String]) -> Bool {
            let bad = strings.filter { jargon.firstMatch(in: $0, range: NSRange($0.startIndex..., in: $0)) != nil }
            if !bad.isEmpty { print("JARGON \(bad)") }
            return bad.isEmpty
        }
        let light = NSAppearance(named: .aqua)!, dark = NSAppearance(named: .darkAqua)!

        // ------------------------------------------------------------ the pane, from a KindsView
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
        let fixed = "Paying, sending messages, account and security changes, Chrome extensions and anything you protected yourself always ask you."
        let names = ["Page scripts", "Cart and checkout", "File uploads", "Deleting", "Posting and sharing", "Signing in"]
        let base = view()
        let allowed = view(["script": "allow", "checkout": "allow"], sites: ["post": ["https://blog.example.test"], "upload": ["https://files.example.test"]])
        for (theme, appearance) in [("light", light), ("dark", dark)] {
            for width: CGFloat in [528, 408] {
                let tag = "\(theme)-\(Int(width))"
                var calls: [String] = []
                let pane = KindsPane(KindsDraft(base: base, edits: KindsEdits()), loosens: nil, expanded: [], error: nil,
                    canSave: true, canSign: true, canRemove: true,
                    setMode: { calls.append("mode \($0) \($1)") }, toggle: { calls.append("toggle \($0)") },
                    remove: { calls.append("remove \($0.kind) \($1)") }, reset: { calls.append("reset") }, save: { calls.append("save") })
                try render(pane, width: width, name: "kinds-default-\(tag)", appearance: appearance,
                           shot: tag == "light-528" ? "settings-default.png" : nil)
                let shown = texts(pane)
                check(shown.contains(KindsPane.title) && shown.contains("Always asks you") && shown.contains(fixed) && shown.contains("Your choice"),
                      "default-\(tag): the pane names both groups, the fixed one as one sentence")
                check(names.allSatisfy(shown.contains) && switchableKinds.allSatisfy { shown.contains(KindWords.line($0)) },
                      "default-\(tag): six rows, each with its name and one line of what it covers and what can go wrong")
                check(shown.contains("Asked 19 times in the last 7 days") && shown.contains("Asked once in the last 7 days")
                      && shown.contains("Not asked in the last 7 days"), "default-\(tag): each row says how often it asked in the last 7 days")
                let all = buttons(pane)
                let modes = all.filter { ["Ask", "Allow"].contains($0.title) }
                check(modes.count == 12 && modes.filter { $0.image != nil }.map(\.title) == Array(repeating: "Ask", count: 6),
                      "default-\(tag): every row has Ask and Allow, Ask marked as chosen")
                check(all.count == 14 && all.contains { $0.title == "Reset to defaults" && !$0.isEnabled } && all.contains { $0.title == "Save" && !$0.isEnabled },
                      "default-\(tag): no other controls; nothing to save or reset yet")
                check(descendants(pane).compactMap { $0 as? NSTextField }.allSatisfy { fits($0, within: pane) }
                      && all.allSatisfy { across($0, pane) }, "default-\(tag): every line and control fits")
                check(plain(shown + all.map(\.title)), "default-\(tag): no programmer words")
                modes.first { $0.title == "Allow" }!.performClick(nil)
                check(calls == ["mode script allow"], "default-\(tag): Allow selects that row's switch only")

                calls = []
                let open = KindsPane(KindsDraft(base: allowed, edits: KindsEdits()), loosens: nil, expanded: ["post", "upload"], error: nil,
                    canSave: true, canSign: true, canRemove: true,
                    setMode: { calls.append("mode \($0) \($1)") }, toggle: { calls.append("toggle \($0)") },
                    remove: { calls.append("remove \($0.kind) \($1)") }, reset: { calls.append("reset") }, save: { calls.append("save") })
                try render(open, width: width, name: "kinds-allowed-\(tag)", appearance: appearance,
                           shot: tag == "light-528" ? "settings-allowed.png" : nil)
                let openTexts = texts(open), openButtons = buttons(open)
                check(openButtons.filter { $0.image != nil && ["Ask", "Allow"].contains($0.title) }.map(\.title) == ["Allow", "Allow", "Ask", "Ask", "Ask", "Ask"],
                      "allowed-\(tag): the two allowed switches show Allow as chosen")
                check(openButtons.contains { $0.title == "Allowed on 1 site" } && openTexts.contains("https://blog.example.test")
                      && openTexts.contains("https://files.example.test")
                      && openTexts.contains("These are your remembered upload sites. Remove asks for Touch ID and applies at once."),
                      "allowed-\(tag): an open list shows each allowed site, and says remembered uploads are removed at once")
                check(openButtons.filter { $0.title == "Remove" }.count == 2 && openButtons.contains { $0.title == "Reset to defaults" && $0.isEnabled },
                      "allowed-\(tag): one Remove per site; Reset is offered")
                check(descendants(open).compactMap { $0 as? NSTextField }.allSatisfy { fits($0, within: open) }
                      && openButtons.allSatisfy { across($0, open) }, "allowed-\(tag): every line and control fits")
                check(plain(openTexts + openButtons.map(\.title)), "allowed-\(tag): no programmer words")
                for button in openButtons where button.title == "Remove" || button.title.hasPrefix("Allowed on") || button.title == "Reset to defaults" {
                    button.performClick(nil)
                }
                check(calls == ["toggle upload", "remove upload https://files.example.test", "toggle post", "remove post https://blog.example.test", "reset"],
                      "allowed-\(tag): the list, Remove and Reset each do exactly their own thing")
            }
        }
        // The Save button says what it needs, from the broker's preview.
        func pane(_ draft: KindsDraft, loosens: Bool?, error: String? = nil, canSign: Bool = true, save: @escaping () -> Void = {}) -> KindsPane {
            KindsPane(draft, loosens: loosens, expanded: [], error: error, canSave: true, canSign: canSign, canRemove: true,
                      setMode: { _, _ in }, toggle: { _ in }, remove: { _, _ in }, reset: {}, save: save)
        }
        var looser = KindsEdits(); looser.modes["post"] = "allow"
        let draftLoose = KindsDraft(base: allowed, edits: looser)
        var saves = 0
        let signedPane = pane(draftLoose, loosens: true) { saves += 1 }
        try render(signedPane, width: 528, name: "kinds-save-signed", appearance: light)
        let save = buttons(signedPane).first { $0.title.hasPrefix("Save") }!
        check(save.title == "Save with Touch ID" && save.image != nil && save.isEnabled
              && texts(signedPane).contains("Saving lets agents do more without asking, so it needs Touch ID.")
              && texts(signedPane).contains("Not asked in the last 7 days · changed, not saved yet"),
              "a change that lets agents do more says Save needs Touch ID, and which row changed")
        save.performClick(nil)
        check(saves == 1, "Save asks to save once")
        check(buttons(pane(draftLoose, loosens: true, canSign: false)).first { $0.title == "Save with Touch ID" }?.isEnabled == false,
              "without a signing key a loosening Save is disabled")
        let keyless = KindsPane(KindsDraft(base: allowed, edits: KindsEdits()), loosens: nil, expanded: ["post", "upload"], error: nil,
            canSave: true, canSign: false, canRemove: true, setMode: { _, _ in }, toggle: { _ in }, remove: { _, _ in }, reset: {}, save: {})
        check(buttons(keyless).filter { $0.title == "Remove" }.map(\.isEnabled) == [false, true],
              "without a signing key a remembered upload site cannot be removed here, a switch's own site can")
        check(buttons(pane(draftLoose, loosens: nil)).first { $0.title == "Save" }?.isEnabled == false
              && texts(pane(draftLoose, loosens: nil)).contains("Checking what saving needs…"), "until the broker answers, Save waits")
        var tighter = KindsEdits(); tighter.modes["script"] = "ask"
        let tightPane = pane(KindsDraft(base: allowed, edits: tighter), loosens: false)
        check(buttons(tightPane).contains { $0.title == "Save" && $0.image == nil && $0.isEnabled }
              && texts(tightPane).contains("Saving only makes agents ask more, so it needs no Touch ID."),
              "a change that only makes agents ask more saves without Touch ID")
        let refusedPane = pane(draftLoose, loosens: true, error: "a refused host or an address the user protected cannot be allowed")
        try render(refusedPane, width: 408, name: "kinds-refused", appearance: light)
        check(texts(refusedPane).contains("Not saved: a refused host or an address the user protected cannot be allowed")
              && buttons(refusedPane).contains { $0.title == "Save with Touch ID" && $0.isEnabled }
              && texts(refusedPane).contains { $0.hasSuffix("changed, not saved yet") },
              "a broker refusal is shown, and the edits stay unsaved")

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
        func card(_ object: JSONObject, name: String, shot: String? = nil) throws -> (ApprovalCard, [String]) {
            var choices: [String] = []
            let view = ApprovalCard(Approval(object)!, enabled: true) { choices.append($0) }
            try render(view, width: 528, name: name, appearance: light, shot: shot)
            for button in buttons(view) { button.performClick(nil) }
            return (view, choices)
        }
        let expires = Date().addingTimeInterval(540).timeIntervalSince1970 * 1000
        let scriptObject: JSONObject = ["id": "script1", "kind": "eval", "tab": 12, "caller": "codex", "detail": "document.querySelector('#size-m').click()",
            "url": "https://shop.example.test/item/42", "reason": "page script that can change the page", "holdKind": "script",
            "alwaysKind": ["kind": "script", "site": "https://shop.example.test"], "grantRules": ["script https://shop.example.test"],
            "context": ["agent": "Pi", "chat": "Fixture shopping", "why": "Pick the medium size"],
            "allows": "This one action, once, within 10 minutes at most.", "expiresAt": expires]
        for width: CGFloat in [528, 408] {
            let view = ApprovalCard(Approval(scriptObject)!, enabled: true) { _ in }
            try render(view, width: width, name: "card-script-\(Int(width))", appearance: light, shot: width == 528 ? "card-script.png" : nil)
            check(descendants(view).compactMap { $0 as? NSTextField }.allSatisfy { fits($0, within: view) } && buttons(view).allSatisfy { across($0, view) },
                  "script card at \(Int(width)): every line and both buttons fit")
        }
        let (scriptCard, scriptChoices) = try card(scriptObject, name: "card-script-choices")
        check(buttons(scriptCard).map(\.title) == ["Deny", "Allow once", "Always allow scripts on shop.example.test"],
              "a script card offers Allow once and Always allow scripts on its site")
        check(scriptChoices == ["deny", "grant", "remember"], "the card's three buttons route to deny, once and always")
        let stakes = ["This moves money.", "This sends a message as you.", "This changes account security."]
        check(!texts(scriptCard).contains(where: stakes.contains), "a script card carries no at-stake line")
        check(plain(buttons(scriptCard).map(\.title) + stakes), "the new card words are plain")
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
        check(buttons(plainCard).map(\.title) == ["Deny", "Approve with Touch ID"], "a card the broker offers no Always allow shows none, as before")
        do { _ = try Approval(plainScript)!.signingMessage(verb: "grant", timestamp: 1, remember: true); check(false, "a card without the offer cannot sign Always") }
        catch { check(true, "a card without the offer cannot sign Always") }
        var foreign = scriptObject; foreign["alwaysKind"] = ["kind": "money", "site": "https://shop.example.test"]
        check(Approval(foreign)!.alwaysAllow == nil, "an offer for a kind without a switch is ignored")
        foreign["alwaysKind"] = ["kind": "script", "site": "https://shop.example.test/path"]
        check(Approval(foreign)!.alwaysAllow == nil, "an offer for anything but an exact site is ignored")
        var long = scriptObject; long["alwaysKind"] = ["kind": "checkout", "site": "https://a-very-long-shop-name.subdomain.example.test"]
        let longCard = ApprovalCard(Approval(long)!, enabled: true) { _ in }
        try render(longCard, width: 408, name: "card-long-site", appearance: light)
        check(buttons(longCard).contains { $0.title == "Always allow cart and checkout on this site" && $0.toolTip?.contains("https://a-very-long-shop-name.subdomain.example.test") == true }
              && buttons(longCard).allSatisfy { across($0, longCard) }, "a site too long for the button says this site and names it in the tooltip")
        // An older Always allow (a remembered upload) keeps its own button and signed form.
        let upload: JSONObject = ["id": "up1", "kind": "upload", "tab": 7, "detail": "a.png (1 KB)", "caller": "pi", "url": "https://files.example.test/new",
            "site": "https://files.example.test", "rememberable": true, "reason": "upload of a local file", "holdKind": "upload", "expiresAt": expires]
        let (uploadCard, _) = try card(upload, name: "card-upload")
        let uploadAlways = try Approval(upload)!.signingMessage(verb: "grant", timestamp: 1, remember: true)
        check(buttons(uploadCard).map(\.title) == ["Deny", "Allow once", "Always allow uploads on this site"]
              && uploadAlways.hasSuffix("|remember|https://files.example.test"),
              "an upload card keeps its existing Always allow and signature")
        let payObject: JSONObject = ["id": "pay1", "kind": "click", "tab": 12, "caller": "codex", "detail": "Pay now", "url": "https://shop.example.test/checkout/payment",
            "reason": "verb:pay now", "holdKind": "money", "atStake": "This moves money.",
            "context": ["agent": "Pi", "chat": "Fixture shopping", "why": "Finish the order"],
            "allows": "This one action, once, within 10 minutes at most.", "expiresAt": expires]
        for width: CGFloat in [528, 408] {
            let view = ApprovalCard(Approval(payObject)!, enabled: true) { _ in }
            try render(view, width: width, name: "card-payment-\(Int(width))", appearance: light, shot: width == 528 ? "card-payment.png" : nil)
            check(descendants(view).compactMap { $0 as? NSTextField }.allSatisfy { fits($0, within: view) }, "payment card at \(Int(width)): every line fits")
        }
        let (payCard, _) = try card(payObject, name: "card-payment-choices")
        let payTexts = texts(payCard)
        check(payTexts.contains("This moves money.") && payTexts.firstIndex(of: "This moves money.")! < payTexts.firstIndex { $0.hasPrefix("Why  ") }!,
              "a payment card shows its at-stake line under where it happens")
        check(buttons(payCard).map(\.title) == ["Deny", "Approve with Touch ID"], "a payment card offers no lasting choice")
        var quiet = payObject; quiet["atStake"] = nil
        check(!texts(ApprovalCard(Approval(quiet)!, enabled: true) { _ in }).contains("This moves money."), "the at-stake line appears only when the broker sends it")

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
        let updated = KindsPane(KindsDraft(base: snapshots.last!.kinds!, edits: KindsEdits()), loosens: nil, expanded: [], error: nil,
            canSave: true, canSign: true, canRemove: true, setMode: { _, _ in }, toggle: { _ in }, remove: { _, _ in }, reset: {}, save: {})
        check(buttons(updated).filter { $0.image != nil && ["Ask", "Allow"].contains($0.title) }.map(\.title) == ["Ask", "Ask", "Ask", "Allow", "Allow", "Ask"],
              "the pane redrawn from the event shows the change")

        // ------------------------------------------------------------ the menu
        let menu = ApprovalMenu(target: NSApp, open: #selector(NSApplication.hide(_:)), remembered: #selector(NSApplication.hide(_:)), quit: #selector(NSApplication.hide(_:)))
        let rows = menu.menu.items
        menu.update(connected: true, connectionText: "Connected", count: 0, grants: 0, remote: false, errorText: nil, allowedKinds: ["script", "checkout"])
        check(rows[5].title == "Open Gaddi…" && rows[7].title == "Allowed without asking: scripts, cart and checkout" && !rows[7].isHidden,
              "the menu says which switches are on Allow, below the rows it had")
        menu.update(connected: true, connectionText: "Connected", count: 0, grants: 0, remote: false, errorText: nil)
        check(rows[7].isHidden, "and says nothing when every switch asks")

        cardVectors["canonical"] = vectors
        try JSONSerialization.data(withJSONObject: cardVectors).write(to: vectorsPath)
        print("PNG directory: \(directory.path)")
        print("== app kinds: \(passed) passed, 0 failed")
    }
}
