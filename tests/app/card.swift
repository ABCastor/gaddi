import AppKit
import SwiftUI

/// Renders the production SwiftUI views offscreen in both appearances, at the panel's tile width and at a window
/// column's, and checks what a reader would see. SwiftUI builds no accessibility tree offscreen, so the checks walk the
/// ProbeView markers every text and control carries (app/Sources/Probe.swift): what a text says, the face it is set
/// in and the frame it was given, and for a control its title, whether it is enabled and the very closure it runs.
/// Pixels are read from the PNG the same view tree drew.
@main struct CardChecks {
    static func main() throws {
        _ = NSApplication.shared
        try MainActor.assumeIsolated { try run() }
    }

    struct Shot {
        let root: NSView
        let rep: NSBitmapImageRep
        var all: [ProbeView] { probes(in: root) }
        var texts: [ProbeView] { all.filter { $0.role == .text } }
        var strings: [String] { texts.map(\.label) }
        var buttons: [ProbeView] { all.filter { $0.role == .button } }
        var toggles: [ProbeView] { all.filter { $0.role == .toggle } }
        var tiles: [ProbeView] { all.filter { $0.role == .tile } }
        func frame(_ view: NSView) -> NSRect { view.convert(view.bounds, to: root) }
        func color(_ point: NSPoint) -> NSColor {
            let y = root.isFlipped ? point.y : root.bounds.height - point.y
            let x = Int(point.x * CGFloat(rep.pixelsWide) / root.bounds.width)
            let row = Int(y * CGFloat(rep.pixelsHigh) / root.bounds.height)
            return rep.colorAt(x: min(max(x, 0), rep.pixelsWide - 1), y: min(max(row, 0), rep.pixelsHigh - 1))!.usingColorSpace(.sRGB)!
        }
        /// Every text holds its words in its own frame, and that frame lies inside `container` (the root when nil).
        func textsFit(within container: NSRect? = nil) -> Bool {
            let box = (container ?? root.bounds).insetBy(dx: -1, dy: -1)
            return texts.allSatisfy { text in
                let ok = text.fits && box.contains(frame(text))
                if !ok { print("TEXT GEOMETRY \(text.label): frame=\(frame(text)), needed=\(text.needed), container=\(box)") }
                return ok
            }
        }
        func controlsFit(within container: NSRect) -> Bool {
            (buttons + toggles).allSatisfy { container.insetBy(dx: -1, dy: -1).contains(frame($0)) }
        }
    }

    static var windows: [NSWindow] = []

    /// The view at `width`, on the panel's own sunken ground, laid out at its own height in a window never put on screen.
    static func render<V: View>(_ view: V, width: CGFloat, name: String, appearance: NSAppearance, directory: URL) throws -> Shot {
        let pad: CGFloat = 12
        let root = NSHostingView(rootView: AnyView(view.frame(width: width).padding(pad).background(CF.sunk)))
        root.appearance = appearance
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width + 2 * pad, height: 200), styleMask: .borderless,
                              backing: .buffered, defer: false)
        window.appearance = appearance
        window.contentView = root
        windows.append(window)
        for _ in 0..<2 {
            window.setContentSize(root.fittingSize)
            root.frame = NSRect(origin: .zero, size: root.fittingSize)
            root.layoutSubtreeIfNeeded()
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        // An sRGB bitmap at twice the size: the theme's colours are written in sRGB, so a pixel reads back as drawn.
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(root.bounds.width * 2), pixelsHigh: Int(root.bounds.height * 2),
                                   bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .calibratedRGB,
                                   bytesPerRow: 0, bitsPerPixel: 0)!.retagging(with: .sRGB)!
        rep.size = root.bounds.size
        root.cacheDisplay(in: root.bounds, to: rep)
        try rep.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent("\(name).png"))
        return Shot(root: root, rep: rep)
    }

    static func run() throws {
        var passed = 0
        func check(_ condition: Bool, _ label: String) {
            guard condition else { fputs("FAIL \(label)\n", stderr); exit(1) }
            passed += 1; print("PASS \(label)")
        }
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let appearances = [("light", NSAppearance(named: .aqua)!), ("dark", NSAppearance(named: .darkAqua)!)]
        // The panel's tile width, and a window column's.
        let panelTile = Metrics.panelWidth - 2 * Metrics.edge
        let widths: [CGFloat] = [528, panelTile]
        func shoot<V: View>(_ view: V, _ width: CGFloat, _ name: String, _ appearance: NSAppearance) throws -> Shot {
            try render(view, width: width, name: name, appearance: appearance, directory: directory)
        }

        // Type: Crossfeed's system faces, no bundled font (was: Literata, Commissioner and Martian Mono resolve).
        let system = NSFont.systemFont(ofSize: 13).familyName
        check(CF.nsFace(14.5, .semibold).familyName == system && CF.nsFace(14.5, .semibold).fontDescriptor.symbolicTraits.contains(.bold),
              "headings use the system face, semibold")
        check(CF.nsFace(12).familyName == system, "interface text uses the system face")
        check(CF.nsCode(11.5).isFixedPitch, "a script is set in the system's fixed-pitch face")
        check(!FileManager.default.fileExists(atPath: Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/Fonts").path),
              "no bundled fonts are registered")

        // A capture with a clearly coloured target, as the broker would store it.
        let path = directory.appendingPathComponent("card-fixture.jpg")
        let width = 480, height = 260
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        for y in 0..<height { for x in 0..<width {
            let target = x >= 150 && x < 300 && y >= 120 && y < 170
            let offset = y * bitmap.bytesPerRow + x * 4
            bitmap.bitmapData![offset] = target ? 240 : 225
            bitmap.bitmapData![offset + 1] = target ? 120 : 225
            bitmap.bitmapData![offset + 2] = target ? 0 : 225
            bitmap.bitmapData![offset + 3] = 255
        } }
        try bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.95])!.write(to: path)
        let approval = Approval(["id": "cardcheck", "kind": "click", "detail": "Pay now",
            "caller": "claude-desktop", "url": "https://shop.example.com/checkout",
            "reason": "verb:pay now", "tab": "12", "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000,
            "imagePath": path.path, "box": ["x": 150, "y": 120, "width": 150, "height": 50]])!

        // The menu bar panel (was: the stable NSMenu). It says what is waiting, and a poll updates the one state the
        // panel draws: the tab, the opened tiles and an error stay where the user left them.
        do {
            let state = GaddiState(version: "test")
            state.connected = true; state.keyReady = true
            var snapshot = Snapshot(); snapshot.approvals = [approval, Approval(["id": "second", "kind": "click", "detail": "Send", "caller": "codex",
                "url": "https://chat.example.com/", "reason": "verb:send", "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000])!]
            state.update(snapshot)
            let host = try shoot(GaddiView(state: state, surface: .panel), Metrics.panelWidth, "panel-waiting", appearances[0].1)
            check(host.strings.contains("2 requests are waiting for you") && host.buttons.contains { $0.label == "Open Gaddi window" }
                  && host.buttons.contains { $0.label == "Quit Gaddi" }, "the stable menu reflects the waiting queue")
            state.tab = .allowed; state.expanded = ["post"]
            state.errorText = "Readable failure"
            state.update(Snapshot())
            check(state.tab == .allowed && state.expanded == ["post"], "polling preserves the tracking menu and every row identity")
            state.tab = .now
            let empty = try shoot(GaddiView(state: state, surface: .panel), Metrics.panelWidth, "panel-empty", appearances[0].1)
            check(empty.strings.contains("Nothing is waiting") && empty.strings.contains("Readable failure")
                  && empty.strings.contains("Nothing is waiting for you. Actions that need your approval appear here."),
                  "an empty queue updates menu state without replacing it or hiding errors")
        }

        check(ApprovalWords.title(approval).verb == "click" && ApprovalWords.title(approval).object == "“Pay now”",
              "the heading says what the agent will do, in words")
        check(ApprovalWords.reason("verb:pay now") == "Held because its name contains “pay now”.", "the reason reads as a sentence")
        check(ApprovalWords.host("https://shop.example.com/checkout") == "shop.example.com/checkout", "the address shows host and path")
        let warmText = appearances.map { _, appearance -> CGFloat in
            var brightness: CGFloat = 0
            appearance.performAsCurrentDrawingAppearance { brightness = CF.onWarmNS.usingColorSpace(.sRGB)!.brightnessComponent }
            return brightness
        }
        check(warmText[0] > 0.9 && warmText[0] == warmText[1], "the warm button's label stays light in both appearances")

        // Warm: the theme's terracotta (the user's hand) as that appearance resolves it, and plainly warm in any case.
        // The reference is a swatch drawn by this same offscreen pipeline, so both sides of the comparison pass through it.
        var humans: [String: NSColor] = [:], grounds: [String: NSColor] = [:], faces: [String: NSColor] = [:]
        for (name, appearance) in appearances {
            let swatch = try shoot(HStack(spacing: 0) { CF.human; CF.tile }.frame(height: 40), 80, "swatch-\(name)", appearance)
            humans[name] = swatch.color(NSPoint(x: 32, y: 32)); faces[name] = swatch.color(NSPoint(x: 72, y: 32))
            grounds[name] = swatch.color(NSPoint(x: 4, y: 4))
        }
        func isWarm(_ pixel: NSColor, _ theme: String) -> Bool {
            let human = humans[theme]!
            return pixel.redComponent - pixel.greenComponent > 0.3 && pixel.redComponent - pixel.blueComponent > 0.4
                && abs(pixel.redComponent - human.redComponent) + abs(pixel.greenComponent - human.greenComponent) + abs(pixel.blueComponent - human.blueComponent) < 0.06
        }
        for (name, appearance) in appearances {
            let shot = try shoot(ApprovalTile(approval: approval, enabled: true) { _ in }, 528, "card-\(name)", appearance)
            let tile = shot.frame(shot.tiles[0])
            check(tile.height > 300 && tile.height < 700, "\(name): the card fits one screenful (\(Int(tile.height))pt)")
            let ground = shot.color(NSPoint(x: 4, y: 4)), expected = grounds[name]!
            check(abs(ground.redComponent - expected.redComponent) + abs(ground.greenComponent - expected.greenComponent)
                  + abs(ground.blueComponent - expected.blueComponent) < 0.03, "\(name): the panel's ground is paper")
            var warm = 0
            for y in stride(from: max(0, shot.rep.pixelsHigh - 220), to: shot.rep.pixelsHigh, by: 1) {
                for x in 0..<shot.rep.pixelsWide where isWarm(shot.rep.colorAt(x: x, y: y)!.usingColorSpace(.sRGB)!, name) { warm += 1 }
            }
            check(warm > 3000, "\(name): the approve button carries the warm human colour (\(warm) px)")
        }

        func make(_ id: String, kind: String = "click", detail: String, reason: String,
                  url: String = "https://workspace.example.com/project/messages", picture: Bool = true, context: JSONObject? = nil) -> Approval {
            var object: JSONObject = ["id": id, "kind": kind, "detail": detail, "caller": "codex",
                "url": url, "tab": "12", "reason": reason,
                "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000]
            if let context { object["context"] = context; object["allows"] = "This one action, once, within 10 minutes at most." }
            if picture {
                object["imagePath"] = path.path
                object["box"] = ["x": 150, "y": 120, "width": 150, "height": 50]
            }
            return Approval(object)!
        }
        struct Fixture { let approval: Approval; let heading: String; let place: String; let reason: String }
        let source = "on workspace.example.com/project/messages"
        let fixtures = [
            Fixture(approval: make("context", detail: "Delete forever", reason: "verb:delete", context: [
                "agent": "Pi", "chat": "Pack WEB-1: delete my Garmin test courses and the duplicate routes from this morning",
                "project": "Fitness App, routes and coach research for the Garmin side",
                "why": "Remove the three test courses I created this morning so only the real routes stay on the watch, as you asked in the routes spec today ok"]),
                heading: "Click “Delete forever”", place: source, reason: "Held because its name contains “delete”."),
            Fixture(approval: make("delete", detail: "Delete forever", reason: "verb:delete"),
                heading: "Click “Delete forever”", place: source, reason: "Held because its name contains “delete”."),
            Fixture(approval: make("send", detail: "Send", reason: "verb:send"),
                heading: "Click “Send”", place: source, reason: "Held because its name contains “send”."),
            Fixture(approval: make("link", detail: "Billing settings -> https://accounts.example.com/billing/settings", reason: "url-pattern:billing"),
                heading: "Click “Billing settings”", place: "\(source), which leads to accounts.example.com/billing/settings",
                reason: "Held because this address is on the protected list."),
            Fixture(approval: make("enter", kind: "press", detail: "Enter", reason: "enter-submits:send"),
                heading: "Press Enter", place: source, reason: "Held because Enter would activate a button or link with “send” in its name."),
            Fixture(approval: make("open", kind: "open", detail: "https://accounts.example.com/billing/settings", reason: "url-pattern:billing",
                url: "https://accounts.example.com/billing/settings", picture: false),
                heading: "Open a new tab", place: "to accounts.example.com/billing/settings", reason: "Held because this address is on the protected list."),
            Fixture(approval: make("goto", kind: "goto", detail: "https://accounts.example.com/billing/settings", reason: "url-pattern:billing", picture: false),
                heading: "Navigate this tab", place: "to accounts.example.com/billing/settings", reason: "Held because this address is on the protected list."),
            Fixture(approval: make("eval-write", kind: "eval", detail: "document.querySelector('#pay')?.click()", reason: "page script that can change the page", picture: false),
                heading: "Run a script", place: source,
                reason: "Held because a script can click, submit, send and navigate on this page, and Gaddi cannot check what it will do. Approve only a script you have read."),
            Fixture(approval: make("extension-disable", kind: "extension.disable", detail: "Fixture extension", reason: "extension:disable", url: "chrome://extensions", picture: false),
                heading: "Disable extension “Fixture extension”", place: "in Chrome", reason: "Held because this action needs your approval."),
            Fixture(approval: make("extension-remove", kind: "extension.uninstall", detail: "Fixture extension", reason: "extension:uninstall", url: "chrome://extensions", picture: false),
                heading: "Remove extension “Fixture extension”", place: "in Chrome", reason: "Held because this action needs your approval."),
            Fixture(approval: make("extension-install", kind: "extension.install", detail: "Fixture extension", reason: "extension:install", url: "", picture: false),
                heading: "Install extension “Fixture extension”", place: "in Chrome", reason: "Held because this action needs your approval."),
            Fixture(approval: make("unnamed", detail: "", reason: "manual-review:control"),
                heading: "Click an unnamed control", place: source, reason: "Held because this action needs your approval."),
            Fixture(approval: make("unnamed-link", detail: "-> https://accounts.example.com/billing/settings", reason: "url-pattern:billing"),
                heading: "Click an unnamed control", place: "\(source), which leads to accounts.example.com/billing/settings",
                reason: "Held because this address is on the protected list."),
            Fixture(approval: make("guarded-key", kind: "press", detail: "Control+Enter", reason: "key:Control+Enter on workspace.example.com", picture: false),
                heading: "Press Control+Enter", place: source, reason: "Held because Control+Enter is guarded on this site."),
            Fixture(approval: make("long-name", detail: "Delete forever all selected messages and their attachments from the shared project archive", reason: "verb:delete"),
                heading: "Click “Delete forever all selected messages and their attachments from the shared project archive”", place: source,
                reason: "Held because its name contains “delete”."),
        ]
        check(ApprovalWords.title(make("unnamed-untrimmed", detail: " -> https://accounts.example.com/billing", reason: "url-pattern:billing")).object == "an unnamed control",
              "an unnamed link is readable with or without leading whitespace")
        for (theme, appearance) in appearances {
            for width in widths {
                for fixture in fixtures {
                    let id = "\(fixture.approval.id)-\(theme)-\(Int(width))"
                    var decisions: [String] = []
                    let shot = try shoot(ApprovalTile(approval: fixture.approval, enabled: true) { decisions.append($0) }, width, "card-\(id)", appearance)
                    let card = shot.frame(shot.tiles[0])
                    let visible = shot.strings
                    check(visible.contains(fixture.heading) && visible.contains(fixture.place) && visible.contains(fixture.reason),
                          "\(id): the full action, address and plain reason are visible")
                    let approval = fixture.approval
                    check(visible.contains(approval.who) && visible.contains { $0.hasPrefix("Why  ") }
                          && (approval.why == nil ? visible.contains("Why  the agent gave no reason")
                              : visible.contains("Why  “\(approval.why!)” (the agent’s words)") && visible.contains("Project  \(approval.project!)")
                                && visible.contains("If you approve  \(approval.allows!)")),
                          "\(id): who asked, the project, why and what approving allows are visible")
                    check(approval.kind != "eval" || visible.contains("Script  \(approval.detail)"), "\(id): the script to run is on the card, as it runs")
                    check(shot.textsFit(within: card), "\(id): every text line fits without clipping")
                    // Every line of the heading paints ink into the PNG, not only the first.
                    let heading = shot.texts.first { $0.label == fixture.heading }!
                    let font = heading.font!
                    let lineHeight = NSLayoutManager().defaultLineHeight(for: font)
                    let headingFrame = shot.frame(heading)
                    let paper = shot.color(NSPoint(x: card.minX + 6, y: card.minY + 6))
                    var allLinesPainted = true
                    let lines = max(1, Int((headingFrame.height / lineHeight).rounded()))
                    for line in 0..<lines {
                        var ink = 0
                        let top = headingFrame.minY + CGFloat(line) * lineHeight
                        for y in stride(from: top, to: min(top + lineHeight, headingFrame.maxY), by: 1) {
                            for x in stride(from: headingFrame.minX + 2, to: headingFrame.maxX - 2, by: 1) {
                                let p = shot.color(NSPoint(x: x, y: y))
                                if abs(p.redComponent - paper.redComponent) + abs(p.greenComponent - paper.greenComponent)
                                    + abs(p.blueComponent - paper.blueComponent) > 0.5 { ink += 1 }
                            }
                        }
                        allLinesPainted = allLinesPainted && ink > 20
                    }
                    check(allLinesPainted, "\(id): every heading line actually paints into the PNG")
                    check(shot.texts.first { $0.label == fixture.reason }?.help == fixture.approval.reason,
                          "\(id): accessibility retains the raw policy reason")
                    let approve = shot.buttons.first { $0.label == "Approve with Touch ID" }
                    let deny = shot.buttons.first { $0.label == "Deny" }
                    check(shot.buttons.count == 2 && approve?.enabled == true && deny?.enabled == true, "\(id): both decisions are available")
                    let approveFrame = shot.frame(approve!)
                    check(isWarm(shot.color(NSPoint(x: approveFrame.minX + 6, y: approveFrame.midY)), theme), "\(id): the approval button is warm")
                    approve!.press(); deny!.press()
                    check(decisions == ["grant", "deny"], "\(id): the buttons retain their decision actions")
                    let pictures = viewDescendants(shot.root).compactMap { $0 as? ApprovalPictureView }
                    check(pictures.count == (fixture.approval.imagePath == nil ? 0 : 1) && card.height > 130 && card.height < 700,
                          "\(id): the complete card fits, with a picture only when one exists (\(Int(card.height))pt)")
                }

                // Two requests: Crossfeed separates tiles by the ground showing between them, not by a rule.
                let pair = try shoot(WaitingList(approvals: [fixtures[1].approval, fixtures[4].approval], enabled: true, actions: GaddiActions()),
                                     width, "card-two-\(theme)-\(Int(width))", appearance)
                let tiles = pair.tiles.map(pair.frame).sorted { $0.minY < $1.minY }
                check(tiles.count == 2 && abs(tiles[1].minY - tiles[0].maxY - Metrics.gap) < 0.5 && tiles.allSatisfy { abs($0.width - width) < 0.5 },
                      "two-\(theme)-\(Int(width)): the production list separates two cards with one rule")
                let ground = grounds[theme]!, face = faces[theme]!
                let between = pair.color(NSPoint(x: tiles[0].midX, y: tiles[0].maxY + Metrics.gap / 2))
                let inside = pair.color(NSPoint(x: tiles[0].midX, y: tiles[0].maxY - 3))
                check(abs(between.redComponent - ground.redComponent) < 0.02 && abs(inside.redComponent - face.redComponent) < 0.02,
                      "two-\(theme)-\(Int(width)): the full-width separator is painted")
                check(pair.textsFit(), "two-\(theme)-\(Int(width)): both cards fit in their scrollable body")

                let empty = try shoot(WaitingList(approvals: [], enabled: true, actions: GaddiActions()), width, "card-empty-\(theme)-\(Int(width))", appearance)
                check(empty.strings == ["Nothing is waiting for you. Actions that need your approval appear here."] && empty.textsFit()
                      && empty.buttons.isEmpty && empty.tiles.isEmpty && !viewDescendants(empty.root).contains { $0 is ApprovalPictureView },
                      "empty-\(theme)-\(Int(width)): the production empty state explains what belongs here")
            }
        }

        // Allowed's switches and their sites (was: the remembered sign-in, send and upload lists).
        func allowedState(signins: [String], uploads: [String], sends: [SendPermission], connected: Bool = true) -> (GaddiState, () -> [String]) {
            let state = GaddiState(version: "test")
            state.connected = connected; state.keyReady = true
            var snapshot = Snapshot()
            let rows: [JSONObject] = switchableKinds.map { kind in
                var row: JSONObject = ["kind": kind, "mode": "ask", "asked7d": 0, "sites": kind == "upload" ? uploads : kind == "signin" ? signins : []]
                if kind == "upload" { row["sitesFrom"] = "uploads.remember" }
                if kind == "signin" { row["sitesFrom"] = "signin.remember" }
                return row
            }
            snapshot.kinds = KindsView(["switches": rows, "alwaysAsks": KindWords.alwaysAsk.map { ["kind": $0] }])!
            snapshot.rememberedSignins = signins; snapshot.rememberedUploads = uploads; snapshot.rememberedSends = sends
            state.update(snapshot)
            state.expanded = ["signin", "upload"]
            var log: [String] = []
            state.actions.revokeSignin = { log.append("signin " + $0) }
            state.actions.revokeUpload = { log.append("upload " + $0) }
            state.actions.revokeSend = { log.append("send \($0.site)|\($0.kind)|\($0.reason)") }
            return (state, { log })
        }

        let signin = Approval(["id": "signincheck", "kind": "signin", "detail": "Fixture login", "caller": "codex", "tab": 7,
            "url": "https://accounts.example.test:8443/login", "site": "https://accounts.example.test:8443",
            "reason": "sign-in needs owner approval", "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000])!
        for (theme, appearance) in appearances {
            for width in widths {
                var choices: [String] = []
                let card = try shoot(ApprovalTile(approval: signin, enabled: true) { choices.append($0) }, width, "signin-\(theme)-\(Int(width))", appearance)
                check(card.buttons.map(\.label).sorted() == ["Allow once", "Always allow on this site", "Deny"].sorted(),
                      "signin-\(theme)-\(Int(width)): only sign-in cards offer both allow choices")
                let tile = card.frame(card.tiles[0])
                check(card.textsFit(within: tile) && card.strings.contains("Sign in with “Fixture login”") && card.controlsFit(within: tile),
                      "signin-\(theme)-\(Int(width)): exact origin and all controls fit")
                for title in ["Allow once", "Always allow on this site", "Deny"] { card.buttons.first { $0.label == title }!.press() }
                check(choices == ["grant", "remember", "deny"], "signin-\(theme)-\(Int(width)): choices route to distinct actions")
                let sites = [signin.site!, "https://long-subdomain.accounts.example.test:9443"]
                let (state, log) = allowedState(signins: sites, uploads: [], sends: [])
                let remembered = try shoot(AllowedTab(state: state), width, "remembered-\(theme)-\(Int(width))", appearance)
                check(remembered.textsFit() && sites.allSatisfy { site in remembered.strings.contains(ApprovalWords.site(site)) },
                      "remembered-\(theme)-\(Int(width)): full origins wrap without clipping")
                for button in remembered.buttons where button.label.hasSuffix("from Sign-ins") { button.press() }
                check(log() == sites.map { "signin " + $0 }, "remembered-\(theme)-\(Int(width)): Revoke selects the exact row origin")
            }
        }
        let sendObject: JSONObject = ["id": "sendcheck", "kind": "press", "detail": "Enter", "caller": "codex", "tab": 7,
            "url": "https://chat.example.test:8443/chat", "site": "https://chat.example.test:8443", "rememberable": true,
            "reason": "enter-submits:send", "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000]
        let send = Approval(sendObject)!
        for (theme, appearance) in appearances {
            for width in widths {
                var choices: [String] = []
                let card = try shoot(ApprovalTile(approval: send, enabled: true) { choices.append($0) }, width, "send-\(theme)-\(Int(width))", appearance)
                check(card.buttons.map(\.label).sorted() == ["Allow once", "Always allow on this site", "Deny"].sorted(),
                      "send-\(theme)-\(Int(width)): eligible sends offer the owner both allow choices")
                for title in ["Allow once", "Always allow on this site", "Deny"] { card.buttons.first { $0.label == title }!.press() }
                check(choices == ["grant", "remember", "deny"], "send choices route to distinct decisions")
                let tile = card.frame(card.tiles[0])
                check(card.textsFit(within: tile) && card.controlsFit(within: tile), "send origin and controls fit")
                let rules = [send.sendPermission!, SendPermission(["site": send.site!, "kind": "click", "reason": "verb:send now"])!]
                let (state, log) = allowedState(signins: [], uploads: [], sends: rules)
                let remembered = try shoot(AllowedTab(state: state), width, "remembered-sends-\(theme)-\(Int(width))", appearance)
                check(remembered.textsFit(), "remembered send rows wrap exact scopes")
                for button in remembered.buttons where button.label.hasPrefix("Require approval again for ") { button.press() }
                check(log() == rules.map { "send \($0.site)|\($0.kind)|\($0.reason)" }, "Revoke selects exact send origin, kind and reason")
            }
        }
        for fields: JSONObject in [["rememberable": false], ["kind": "upload"], ["reason": "enter-submits:pay"]] {
            var object = sendObject; object.merge(fields) { _, new in new }
            let card = try shoot(ApprovalTile(approval: Approval(object)!, enabled: true) { _ in }, panelTile, "ineligible", appearances[0].1)
            check(!card.buttons.contains { $0.label == "Always allow on this site" }, "ineligible actions have no Always control")
        }
        do {
            let (state, log) = allowedState(signins: [], uploads: [], sends: [])
            let empty = try shoot(AllowedTab(state: state), panelTile, "remembered-empty", appearances[0].1)
            let notes = empty.strings.filter { $0 == "No sites: with the switch off, it asks everywhere." }
            check(notes.count == 2, "empty sign-in list explains approval")
            check(!empty.strings.contains { $0.hasPrefix("chat.") } && !empty.buttons.contains { $0.label.hasPrefix("Require approval again") },
                  "empty send list explains approval")
            check(!empty.buttons.contains { $0.label.hasPrefix("Remove ") }, "empty permission lists have no revoke controls")
            for button in empty.buttons { _ = button }
            check(log().isEmpty, "an empty list revoked nothing")
            let (frozen, frozenLog) = allowedState(signins: [signin.site!], uploads: ["https://github.com"], sends: [send.sendPermission!], connected: false)
            let shot = try shoot(AllowedTab(state: frozen), panelTile, "remembered-frozen", appearances[0].1)
            let revokes = shot.buttons.filter { $0.label.hasPrefix("Require approval again") || $0.label.hasPrefix("Remove ") }
            check(revokes.count == 3 && revokes.allSatisfy { !$0.enabled }, "busy/disconnected send revoke is disabled")
            revokes.forEach { $0.press() }
            check(frozenLog().isEmpty, "busy/disconnected revocation is disabled")
        }

        let uploadObject: JSONObject = ["id": "uploadcheck", "kind": "upload", "detail": "preview.png (1 KB)", "caller": "claude-desktop", "tab": 7,
            "url": "https://github.com/ABCastor/gaddi/settings", "site": "https://github.com", "rememberable": true,
            "reason": "upload of a local file", "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000]
        let upload = Approval(uploadObject)!
        for (theme, appearance) in appearances {
            for width in widths {
                var choices: [String] = []
                let card = try shoot(ApprovalTile(approval: upload, enabled: true) { choices.append($0) }, width, "upload-\(theme)-\(Int(width))", appearance)
                check(card.buttons.map(\.label).sorted() == ["Allow once", "Always allow uploads on this site", "Deny"].sorted(), "upload choices name their exact authority")
                for title in ["Allow once", "Always allow uploads on this site", "Deny"] { card.buttons.first { $0.label == title }!.press() }
                check(choices == ["grant", "remember", "deny"], "upload choices route to distinct decisions")
                let tile = card.frame(card.tiles[0])
                check(card.textsFit(within: tile) && card.controlsFit(within: tile), "upload origin and controls fit")
                let sites = ["https://github.com", "https://a-long-upload-hostname.example.test:8443"]
                let (state, log) = allowedState(signins: [], uploads: sites, sends: [])
                let remembered = try shoot(AllowedTab(state: state), width, "remembered-uploads-\(theme)-\(Int(width))", appearance)
                check(remembered.textsFit(), "remembered upload rows wrap exact origins")
                for button in remembered.buttons where button.label.hasSuffix("from File uploads") { button.press() }
                check(log() == sites.map { "upload " + $0 }, "upload Revoke selects the exact origin")
            }
        }
        do {
            var ran = false
            let card = try shoot(ApprovalTile(approval: upload, enabled: false) { _ in ran = true }, panelTile, "upload-disabled", appearances[0].1)
            check(card.buttons.allSatisfy { !$0.enabled }, "busy/disconnected upload choices and revoke are disabled")
            card.buttons.forEach { $0.press() }
            check(!ran, "a disabled upload card decides nothing")
        }

        // Session grants: the request card and what is running unattended.
        let grantApproval = Approval(["id": "grantcheck", "kind": "grant", "caller": "codex", "reason": "session grant",
            "detail": "post on www.linkedin.com/company\nupload on github.com/settings\nfor 3 hours\n“Update the profile”",
            "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000])!
        for (theme, appearance) in appearances {
            for width in widths {
                var choices: [String] = []
                let card = try shoot(ApprovalTile(approval: grantApproval, enabled: true) { choices.append($0) }, width, "grant-\(theme)-\(Int(width))", appearance)
                let visible = card.strings
                check(card.buttons.map(\.label).sorted() == ["Approve with Touch ID", "Deny"].sorted(),
                      "grant-\(theme)-\(Int(width)): approve and deny only, never Always allow")
                check(visible.contains("Work without asking you for 3 hours")
                      && visible.contains("post on www.linkedin.com/company\nupload on github.com/settings")
                      && visible.contains("Why  “Update the profile” (the agent’s words)")
                      && visible.contains("Payments, purchases, sending messages, sign-in and security changes still ask you every time."),
                      "grant-\(theme)-\(Int(width)): the heading, every rule and the fixed sentence are visible")
                check(visible.contains { $0.hasPrefix("decide by ") } && !visible.contains { $0.hasPrefix("until ") },
                      "grant-\(theme)-\(Int(width)): the time shown is the time to answer, not the grant's length")
                let tile = card.frame(card.tiles[0])
                check(card.textsFit(within: tile) && card.controlsFit(within: tile), "grant-\(theme)-\(Int(width)): text and controls fit across the card")
                for title in ["Approve with Touch ID", "Deny"] { card.buttons.first { $0.label == title }!.press() }
                check(choices == ["grant", "deny"], "grant-\(theme)-\(Int(width)): the buttons keep their decisions")
            }
        }
        // GRANT-ORIGIN: a lasting choice says the exact site it covers, and the line naming a sibling it leaves out.
        var scopedGrant: JSONObject = ["id": "grantscope", "kind": "grant", "caller": "pi", "reason": "session grant",
            "detail": "post on app.example.com\nupload on app.example.com/settings\nfor 1 hour",
            "scope": ["covers": ["https://app.example.com", "https://app.example.com/settings"],
                      "hint": "Covers only app.example.com; www.example.com is not included."],
            "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000]
        let zoneUpload: JSONObject = ["id": "zonescope", "kind": "upload", "detail": "avatar.png (1 KB)", "caller": "pi", "tab": 7,
            "url": "https://www.example.com/profile", "site": "https://www.example.com", "rememberable": true, "reason": "upload of a local file",
            "scope": ["covers": ["https://www.example.com"], "hint": "Covers only www.example.com; app.example.com is not included."],
            "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000]
        for (theme, appearance) in appearances {
            for width in widths {
                let grantCard = try shoot(ApprovalTile(approval: Approval(scopedGrant)!, enabled: true) { _ in }, width, "grant-scope-\(theme)-\(Int(width))", appearance)
                check(grantCard.strings.contains("Covers  https://app.example.com, https://app.example.com/settings")
                      && grantCard.strings.contains("Covers only app.example.com; www.example.com is not included."),
                      "grant-scope-\(theme)-\(Int(width)): the exact scope and the sibling it leaves out are visible")
                check(grantCard.textsFit(within: grantCard.frame(grantCard.tiles[0])), "grant-scope-\(theme)-\(Int(width)): the scope lines fit")
                var zoned = 0
                let uploadCard = try shoot(ApprovalTile(approval: Approval(zoneUpload)!, enabled: true, zone: { zoned += 1 }) { _ in }, width,
                                           "zone-scope-\(theme)-\(Int(width))", appearance)
                let zoneButton = uploadCard.buttons.first { $0.label.hasPrefix("Test zone") }
                check(zoneButton?.label == "Test zone: always allow on www.example.com",
                      "zone-scope-\(theme)-\(Int(width)): the zone button names the exact host, www. kept")
                check(uploadCard.strings.contains("Covers  https://www.example.com")
                      && uploadCard.strings.contains("Covers only www.example.com; app.example.com is not included."),
                      "zone-scope-\(theme)-\(Int(width)): Always allow and the zone say what they cover")
                check(uploadCard.controlsFit(within: uploadCard.frame(uploadCard.tiles[0])) && zoneButton.map { $0.fits || $0.lineLimit == nil } == true,
                      "zone-scope-\(theme)-\(Int(width)): the zone button fits its card")
                zoneButton?.press()
                check(zoned == 1, "zone-scope-\(theme)-\(Int(width)): the zone button keeps its action")
            }
        }
        let once = try shoot(ApprovalTile(approval: Approval(["id": "oncescope", "kind": "click", "detail": "Pay now", "caller": "pi", "tab": 7, "reason": "verb:pay",
            "url": "https://www.example.com/cart", "scope": ["covers": ["https://www.example.com"]],
            "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000])!, enabled: true) { _ in }, panelTile, "once-scope", appearances[0].1)
        check(!once.strings.contains { $0.hasPrefix("Covers") }, "a one-time payment card shows no scope")
        scopedGrant["scope"] = nil
        check(!(try shoot(ApprovalTile(approval: Approval(scopedGrant)!, enabled: true) { _ in }, panelTile, "no-scope", appearances[0].1)).strings.contains { $0.hasPrefix("Covers") },
              "a card without a scope from the broker shows none")
        let activeGrants = [
            SessionGrant(["id": "g1", "caller": "codex", "label": "Update the profile",
                "rules": ["upload https://github.com/settings", "post https://www.linkedin.com/company"],
                "expiresAt": Date().addingTimeInterval(10800).timeIntervalSince1970 * 1000])!,
            SessionGrant(["id": "g2", "caller": "claude-code", "rules": ["delete https://shop.example/account/items"],
                "expiresAt": Date().addingTimeInterval(1800).timeIntervalSince1970 * 1000])!,
        ]
        func nowState(grants: [SessionGrant], connected: Bool = true) -> (GaddiState, () -> [String]) {
            let state = GaddiState(version: "test")
            state.connected = connected; state.keyReady = true
            var snapshot = Snapshot(); snapshot.grants = grants
            state.update(snapshot)
            var ended: [String] = []
            state.actions.endGrant = { ended.append($0.id) }
            return (state, { ended })
        }
        for (theme, appearance) in appearances {
            for width in widths {
                let (state, ended) = nowState(grants: activeGrants)
                let list = try shoot(NowTab(state: state), width, "session-grants-\(theme)-\(Int(width))", appearance)
                let texts = list.strings
                let joined = texts.joined(separator: "\n")
                check(texts.contains("Running without asking")
                      && texts.contains { $0.hasPrefix("codex · until ") } && joined.contains("upload on github.com/settings") && joined.contains("post on www.linkedin.com/company")
                      && texts.contains("Described by the agent as: “Update the profile”")
                      && texts.contains { $0.hasPrefix("claude-code · until ") } && joined.contains("delete on shop.example/account/items"),
                      "session-grants-\(theme)-\(Int(width)): who, until when, what is waived and the agent's own words")
                check(list.textsFit(), "session-grants-\(theme)-\(Int(width)): every row fits")
                let ends = list.buttons.filter { $0.label == "End now" }
                check(ends.count == 2, "session-grants-\(theme)-\(Int(width)): one End now per grant")
                for button in ends { button.press() }
                check(ended() == ["g1", "g2"], "session-grants-\(theme)-\(Int(width)): End now selects exactly its grant")
            }
        }
        do {
            let (state, ended) = nowState(grants: [])
            let none = try shoot(NowTab(state: state), panelTile, "session-grants-none", appearances[0].1)
            check(!none.strings.contains("Running without asking") && !none.buttons.contains { $0.label == "End now" } && ended().isEmpty,
                  "the empty grant list explains itself and has no controls")
            let (frozen, frozenEnded) = nowState(grants: activeGrants, connected: false)
            let shot = try shoot(NowTab(state: frozen), panelTile, "session-grants-frozen", appearances[0].1)
            let ends = shot.buttons.filter { $0.label == "End now" }
            ends.forEach { $0.press() }
            check(ends.count == 2 && ends.allSatisfy { !$0.enabled } && frozenEnded().isEmpty, "a disconnected panel cannot end a grant")
        }

        // Test zones (was in app/Tests/main.swift on ZoneList): the sandbox switch, the mark, Remove and the warning.
        do {
            let state = GaddiState(version: "test")
            state.connected = true; state.keyReady = true
            var snapshot = Snapshot(); snapshot.zones = ["https://staging.example.com", "https://test.example.com"]; snapshot.sandbox = ["https://test.example.com"]
            state.update(snapshot)
            let shot = try shoot(SitesTab(state: state), panelTile, "zones", appearances[0].1)
            let switches = shot.toggles.filter { $0.label.hasPrefix("Payments and messages too on ") }
            check(switches.count == 2 && switches.first { $0.label.hasSuffix("staging.example.com") }?.on == false
                  && switches.first { $0.label.hasSuffix("test.example.com") && !$0.label.hasSuffix("staging.example.com") }?.on == true
                  && shot.strings.filter { $0 == "sandbox" }.count == 1 && shot.buttons.filter { $0.label.hasPrefix("Remove the test zone ") }.count == 2,
                  "a zone offers Make sandbox, a sandbox is marked and offers End sandbox, and both can be removed")
            check(shot.strings.contains { $0.hasPrefix("On a sandbox, agents also pay") }, "the section warns what a sandbox allows")
            snapshot.sandbox = []; state.update(snapshot)
            let plain = try shoot(SitesTab(state: state), panelTile, "zones-plain", appearances[0].1)
            check(!plain.strings.contains("sandbox"), "a plain zone is not marked as a sandbox")
        }

        // Approving from the user's other device: the switch, what it allows and never allows, the honest limit, the
        // answers it gave, and the cards it may also answer.
        let phoneKey = String(repeating: "0123456789abcdef", count: 4)
        let phoneOffStatus = RemoteStatus(["enabled": false, "candidate": ["fingerprint": phoneKey]])!
        let phoneNoKeyStatus = RemoteStatus(["enabled": false, "candidate": NSNull()])!
        let phoneOnStatus = RemoteStatus(["enabled": true, "fingerprint": phoneKey, "enabledAt": "2099-01-01T00:00:00.000Z"])!
        let phoneAnswers = [
            RemoteDecision(["id": "pa1", "kind": "click", "caller": "Marcus", "url": "https://example.test/shop", "detail": "Post",
                "status": "used", "by": "remote", "decidedAt": "2099-01-01T14:02:00.000Z"])!,
            RemoteDecision(["id": "pa2", "kind": "upload", "caller": "codex", "url": "https://example.test/profile", "detail": "avatar.png (4 KB)",
                "status": "denied", "by": "remote", "decidedAt": "2099-01-01T13:00:00.000Z"])!,
        ]
        for (theme, appearance) in appearances {
            for width in widths {
                let tag = "phone-off-\(theme)-\(Int(width))"
                var pressed: [String] = []
                let panel = try shoot(PhoneTile(status: phoneOffStatus, decisions: phoneAnswers, canTurnOn: true, canTurnOff: true,
                    turnOn: { pressed.append("on") }, turnOff: { pressed.append("off") }), width, tag, appearance)
                let texts = panel.strings
                check(texts.contains(PhoneTile.title)
                      && texts.contains("Payments, purchases, sign-in, security pages and sending messages always need Touch ID on this Mac.")
                      && texts.contains("The limit: a program running as you on this Mac that can read the phone approver's key could approve these requests too.")
                      && texts.contains("A key from your phone approver is waiting: 0123 4567 89ab cdef. Check that your phone approver shows the same digits."),
                      "\(tag): what it allows, what it never does, the honest limit and the key to compare")
                check(texts.contains { $0.hasPrefix("Approved from phone: Marcus click “Post” on example.test/shop, ") }
                      && texts.contains { $0.hasPrefix("Denied from phone: codex upload “avatar.png (4 KB)” on example.test/profile, ") },
                      "\(tag): what the phone answered is listed")
                check(panel.toggles.count == 1 && panel.toggles[0].label == PhoneTile.title && panel.toggles[0].on == false && panel.toggles[0].enabled
                      && panel.buttons.isEmpty, "\(tag): one usable Turn on… button")
                panel.toggles[0].press()
                check(pressed == ["on"], "\(tag): Turn on… asks to turn on and does nothing else")
                check(panel.textsFit(), "\(tag): every line fits")
            }
        }
        for (theme, appearance) in appearances {
            for width in widths {
                let tag = "phone-on-\(theme)-\(Int(width))"
                var pressed: [String] = []
                let panel = try shoot(PhoneTile(status: phoneOnStatus, decisions: [], canTurnOn: true, canTurnOff: true,
                    turnOn: { pressed.append("on") }, turnOff: { pressed.append("off") }), width, tag, appearance)
                check(panel.strings.contains { $0.hasPrefix("On, since ") && $0.hasSuffix("It answers to the key 0123 4567 89ab cdef. Requests it can answer say so on their card.") },
                      "\(tag): it says it is on, since when, and for which key")
                check(panel.toggles.count == 1 && panel.toggles[0].on == true && panel.toggles[0].enabled, "\(tag): one usable Turn off button")
                panel.toggles[0].press()
                check(pressed == ["off"], "\(tag): Turn off ends it and does nothing else")
                check(panel.textsFit(), "\(tag): every line fits")
            }
        }
        let phoneNoKey = try shoot(PhoneTile(status: phoneNoKeyStatus, decisions: [], canTurnOn: true, canTurnOff: true,
            turnOn: { fatalError("turned on with no key") }, turnOff: { fatalError("turned off while off") }), panelTile, "phone-nokey", appearances[0].1)
        check(phoneNoKey.toggles.allSatisfy { !$0.enabled } && phoneNoKey.strings.contains("No key from a phone approver has been found yet."),
              "with no key waiting, Turn on… is disabled and says why")
        phoneNoKey.toggles.forEach { $0.press() }
        let phoneBusy = try shoot(PhoneTile(status: phoneOffStatus, decisions: [], canTurnOn: false, canTurnOff: true,
            turnOn: { fatalError("busy turn on ran") }, turnOff: { fatalError("busy turn off ran") }), panelTile, "phone-busy", appearances[0].1)
        check(phoneBusy.toggles.allSatisfy { !$0.enabled }, "while the app is busy or cannot sign, Turn on… is disabled")
        phoneBusy.toggles.forEach { $0.press() }
        let phoneFrozen = try shoot(PhoneTile(status: phoneOnStatus, decisions: [], canTurnOn: true, canTurnOff: false,
            turnOn: { fatalError("frozen turn on ran") }, turnOff: { fatalError("frozen turn off ran") }), panelTile, "phone-frozen", appearances[0].1)
        check(phoneFrozen.toggles.allSatisfy { !$0.enabled }, "a disconnected panel cannot turn it off")
        phoneFrozen.toggles.forEach { $0.press() }
        // AUTH-LARGE-GRANT: render the longest native request; the last rule must fit and remain readable.
        let longRules = (1...100).map { "post on app\($0).example.test/" + String(repeating: "p", count: 170) }
        let hundred = Approval(["id": "hundred", "kind": "grant", "caller": "codex", "reason": "session grant",
            "detail": (longRules + ["for 2 hours"]).joined(separator: "\n"),
            "expiresAt": Date().addingTimeInterval(540).timeIntervalSince1970 * 1000])!
        for width in widths {
            let card = try shoot(ApprovalTile(approval: hundred, enabled: true) { _ in }, width, "hundred-rules-\(Int(width))", appearances[0].1)
            check(card.strings.contains(longRules.joined(separator: "\n")) && card.textsFit(within: card.frame(card.tiles[0])),
                  "all 100 longest rules fit at \(Int(width))pt, including rule 100")
            check(card.strings.contains { $0.hasPrefix("100 rules, decide by") }, "the large request states its rule count")
        }

        let phoneCard = try shoot(ApprovalTile(approval: approval, enabled: true, remote: true) { _ in }, 528, "phone-card-light-528", appearances[0].1)
        check(phoneCard.strings.contains("Can also be approved from your phone."), "a request the phone may answer says so")
        check(phoneCard.buttons.map(\.label).sorted() == ["Approve with Touch ID", "Deny"].sorted(), "and its buttons stay Touch ID")
        let plainCard = try shoot(ApprovalTile(approval: approval, enabled: true) { _ in }, 528, "plain-card", appearances[0].1)
        check(!plainCard.strings.contains { $0.contains("phone") }, "a request it may not answer says nothing of the phone")
        let mixed = try shoot(WaitingList(approvals: [approval, signin], enabled: true, remote: [approval.id], actions: GaddiActions()), 528, "mixed", appearances[0].1)
        let mixedSays = mixed.tiles.sorted { mixed.frame($0).minY < mixed.frame($1).minY }.map { tile in
            mixed.texts.contains { $0.label == "Can also be approved from your phone." && mixed.frame(tile).contains(mixed.frame($0)) }
        }
        check(mixedSays.count == 2 && mixedSays.filter { $0 }.count == 1
              && mixed.tiles.first { tile in mixed.texts.contains { $0.label == "Can also be approved from your phone." && mixed.frame(tile).contains(mixed.frame($0)) } }?.label == approval.id,
              "only the request the broker flagged says it can be answered from the phone")

        var ranDisabled = false
        let disabled = try shoot(ApprovalTile(approval: signin, enabled: false) { _ in ranDisabled = true }, panelTile, "signin-disabled", appearances[0].1)
        disabled.buttons.forEach { $0.press() }
        check(disabled.buttons.allSatisfy { !$0.enabled } && !ranDisabled, "busy/disconnected sign-in choices are disabled")

        // Real JPEGs are supplied by the disposable bridge harness when it has run.
        let manifest = directory.deletingLastPathComponent().appendingPathComponent("context-captures/measurements.json")
        if FileManager.default.fileExists(atPath: manifest.path) {
            let captures = try JSONSerialization.jsonObject(with: Data(contentsOf: manifest)) as! [JSONObject]
            var measurements: [JSONObject] = []
            for capture in captures {
                let name = capture["name"] as! String
                let imageWidth = (capture["width"] as! NSNumber).doubleValue
                let imageHeight = (capture["height"] as! NSNumber).doubleValue
                let label = ["small": "Delete forever", "scrolled": "Delete forever", "wide": "Pay now",
                    "top-left": "Send", "bottom-right": "Send", "oversized": "Confirm order"][name]!
                let approval = Approval(["id": name, "kind": "click", "detail": label,
                    "caller": "codex", "url": "https://fixture.example.com/project",
                    "reason": "verb:\(label.lowercased())", "imagePath": capture["imagePath"]!, "box": capture["box"]!])!
                for (theme, appearance) in appearances {
                    for width in widths {
                        let card = try shoot(ApprovalTile(approval: approval, enabled: true) { _ in }, width, "capture-\(name)-\(theme)-\(Int(width))", appearance)
                        let picture = viewDescendants(card.root).compactMap { $0 as? ApprovalPictureView }.first!
                        let frames = picture.targetFrame(in: picture.bounds)!
                        let tile = card.frame(card.tiles[0])
                        let expectedHeight = min(picture.frame.width * imageHeight / imageWidth, min(360, imageHeight))
                        check(abs(picture.frame.height - expectedHeight) < 1 && abs(frames.image.height - picture.frame.height) < 1,
                              "capture-\(name)-\(theme)-\(Int(width)): the image uses its height without a blank slot")
                        check(frames.target.width >= 65 && frames.target.height >= 20 && tile.height < 700,
                              "capture-\(name)-\(theme)-\(Int(width)): target remains at least 65×20pt (\(Int(frames.target.width))×\(Int(frames.target.height))pt)")
                        if theme == "light" {
                            measurements.append(["name": name, "cardWidth": width, "cardHeight": tile.height,
                                "imageWidth": frames.image.width, "imageHeight": frames.image.height,
                                "targetWidth": frames.target.width, "targetHeight": frames.target.height,
                                "targetImageShare": frames.target.width * frames.target.height / (frames.image.width * frames.image.height),
                                "targetCardShare": frames.target.width * frames.target.height / (width * tile.height)])
                        }
                    }
                }
            }
            try JSONSerialization.data(withJSONObject: measurements, options: [.prettyPrinted, .sortedKeys])
                .write(to: directory.appendingPathComponent("capture-panel-measurements.json"))
        } else {
            print("NOTE real capture renders require the disposable bridge fixture manifest")
        }
        print("PNG directory: \(directory.path)")
        print("== app card: \(passed) passed, 0 failed")
    }
}
