// Renders Gaddi's panel and window offscreen (after Crossfeed's CrossfeedSnapshot): the very view tree the app hosts,
// in an NSHostingView inside a window that is never ordered on screen, drawn into a bitmap. No pointer, focus or
// screen is touched, and no broker or key is used: every snapshot below is synthetic.
//
//   bash app/render.sh <output directory>
import AppKit
import SwiftUI

@main struct Render {
    static func main() throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "renders", isDirectory: true)
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let fixtures = try Fixtures(scratch: out.appendingPathComponent(".fixtures", isDirectory: true))
        var written: [String] = []
        func shot(_ name: String, _ state: GaddiState, surface: Surface, width: CGFloat? = nil, dark: Bool,
                  prepare: ((GaddiState) -> Void)? = nil) throws {
            let appearance = NSAppearance(named: dark ? .darkAqua : .aqua)!
            let image = MainActor.assumeIsolated {
                compose(state: state, surface: surface, width: width, appearance: appearance, prepare: prepare)
            }
            let file = out.appendingPathComponent("\(name)-\(dark ? "dark" : "light").png")
            try image.write(to: file)
            written.append(file.lastPathComponent)
        }
        for dark in [false, true] {
            // His kind of setup: four switches on, two off, a dozen sites, two zones, one sandbox.
            for tab in GaddiTab.allCases {
                try shot("panel-\(tab.rawValue)", fixtures.setup(tab: tab), surface: .panel, dark: dark)
                try shot("window-\(tab.rawValue)", fixtures.setup(tab: tab), surface: .window, width: 980, dark: dark)
            }
            try shot("panel-now-empty", fixtures.empty(), surface: .panel, dark: dark)
            try shot("panel-now-three", fixtures.three(), surface: .panel, dark: dark)
            try shot("window-now-three", fixtures.three(), surface: .window, width: 980, dark: dark)
            try shot("panel-now-disconnected", fixtures.disconnected(), surface: .panel, dark: dark)
            try shot("panel-allowed-unsaved", fixtures.unsaved(tab: .allowed), surface: .panel, dark: dark)
            try shot("panel-sites-unsaved", fixtures.unsaved(tab: .sites), surface: .panel, dark: dark)
            try shot("window-allowed-unsaved", fixtures.unsaved(tab: .allowed), surface: .window, width: 980, dark: dark)
            try shot("window-narrow-now", fixtures.three(), surface: .window, width: 420, dark: dark)
            try shot("panel-allowed-middrag", fixtures.setup(tab: .allowed), surface: .panel, dark: dark) { state in
                // A tile carried halfway down its group, as the pointer would leave it: lifted, the others making room.
                // The group's tiles fold while one is carried, so the drag is laid out again on the folded heights.
                let unfolded = state.heightProbe("everyday").heights
                state.drag = GroupDrag(group: "everyday", ids: KindWords.everyday, index: 0, heights: unfolded, startTop: 0, top: 0)
                RunLoop.current.run(until: Date().addingTimeInterval(0.15))
                let heights = state.heightProbe("everyday").heights
                state.drag = GroupDrag(group: "everyday", ids: KindWords.everyday, index: 0, heights: heights, startTop: 0,
                                       top: (heights[0] + Metrics.gap) * 0.9)
            }
            // The fix round: closed tiles, the folded Always asks open, the Save bar's full list, the take-back control,
            // a small capture in the window.
            try shot("panel-allowed-closed", fixtures.closed(), surface: .panel, dark: dark)
            try shot("panel-allowed-always-open", fixtures.closed(), surface: .panel, dark: dark) { $0.expanded = [AlwaysAsksTile.id] }
            try shot("panel-allowed-unsaved-list", fixtures.unsaved(tab: .allowed), surface: .panel, dark: dark) { $0.saveListOpen = true }
            try shot("panel-more-takeback", fixtures.setup(tab: .more), surface: .panel, dark: dark) { $0.confirmTakeBack = true }
            try shot("window-now-small-capture", fixtures.small(), surface: .window, width: 980, dark: dark)
        }
        print(written.sorted().joined(separator: "\n"))
        print("\(written.count) renders in \(out.path)")
    }

    @MainActor
    static func compose(state: GaddiState, surface: Surface, width: CGFloat?, appearance: NSAppearance,
                        prepare: ((GaddiState) -> Void)?) -> NSImage {
        let host = NSHostingView(rootView: GaddiView(state: state, surface: surface, width: width))
        host.appearance = appearance
        let w = surface == .panel ? Metrics.panelWidth : (width ?? 760)
        host.frame = NSRect(x: 0, y: 0, width: w, height: 800)
        let window = NSWindow(contentRect: host.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.appearance = appearance
        window.contentView = host
        host.frame = NSRect(x: 0, y: 0, width: w, height: ceil(host.fittingSize.height))
        host.layoutSubtreeIfNeeded()
        RunLoop.current.run(until: Date().addingTimeInterval(0.15))
        if let prepare {
            prepare(state)
            RunLoop.current.run(until: Date().addingTimeInterval(0.15))
            host.layoutSubtreeIfNeeded()
        }
        host.frame = NSRect(x: 0, y: 0, width: w, height: ceil(host.fittingSize.height))
        host.layoutSubtreeIfNeeded()
        let content = bitmap(host)
        // The panel sits on a quiet backdrop with its rounded edge and shadow, as it does under the menu bar; the
        // window gets its title bar strip.
        let pad: CGFloat = 24
        let chrome: CGFloat = surface == .window ? 28 : 0
        let size = NSSize(width: w + pad * 2, height: host.frame.height + chrome + pad * 2)
        let image = NSImage(size: size)
        image.lockFocus()
        appearance.performAsCurrentDrawingAppearance {
            (appearance.name == .darkAqua ? NSColor(white: 0.08, alpha: 1) : NSColor(srgbRed: 0.80, green: 0.80, blue: 0.84, alpha: 1)).setFill()
            NSRect(origin: .zero, size: size).fill()
            let frame = NSRect(x: pad, y: pad, width: w, height: host.frame.height + chrome)
            let shape = NSBezierPath(roundedRect: frame, xRadius: 12, yRadius: 12)
            NSGraphicsContext.saveGraphicsState()
            let shadow = NSShadow(); shadow.shadowBlurRadius = 18; shadow.shadowOffset = NSSize(width: 0, height: -6)
            shadow.shadowColor = NSColor.black.withAlphaComponent(0.25); shadow.set()
            CF.sunkNS.setFill(); shape.fill()
            NSGraphicsContext.restoreGraphicsState()
            NSGraphicsContext.saveGraphicsState()
            shape.addClip()
            if chrome > 0 {
                CF.sunkNS.setFill(); NSRect(x: pad, y: frame.maxY - chrome, width: w, height: chrome).fill()
                for (i, color) in [NSColor.systemRed, .systemYellow, .systemGreen].enumerated() {
                    color.withAlphaComponent(0.85).setFill()
                    NSBezierPath(ovalIn: NSRect(x: pad + 14 + CGFloat(i) * 20, y: frame.maxY - 19, width: 12, height: 12)).fill()
                }
                let title = NSAttributedString(string: "Gaddi", attributes: [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: CF.inkNS])
                title.draw(at: NSPoint(x: pad + w / 2 - title.size().width / 2, y: frame.maxY - 20))
            }
            content.draw(in: NSRect(x: pad, y: pad, width: w, height: host.frame.height))
            NSGraphicsContext.restoreGraphicsState()
            NSColor.black.withAlphaComponent(appearance.name == .darkAqua ? 0.5 : 0.12).setStroke()
            shape.lineWidth = 0.5; shape.stroke()
        }
        image.unlockFocus()
        return image
    }

    @MainActor static func bitmap(_ host: NSView) -> NSImage {
        let scale: CGFloat = 2
        let size = host.bounds.size
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale),
                                   bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                   colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        rep.size = size
        host.cacheDisplay(in: host.bounds, to: rep)
        let image = NSImage(size: size)
        image.addRepresentation(rep)
        return image
    }
}

extension NSImage {
    func write(to url: URL) throws {
        let scale: CGFloat = 2
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale),
                                   bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                   colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        rep.size = size
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        draw(in: NSRect(origin: .zero, size: size))
        NSGraphicsContext.restoreGraphicsState()
        try rep.representation(using: .png, properties: [:])!.write(to: url)
    }
}

/// Synthetic snapshots only: example.test hosts, invented agents and chats.
struct Fixtures {
    let picture: URL
    let smallPicture: URL

    init(scratch: URL) throws {
        smallPicture = scratch.appendingPathComponent("small.jpg")
        let small = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 260, pixelsHigh: 130, bitsPerSample: 8, samplesPerPixel: 4,
                                     hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: small)
        NSColor(white: 0.97, alpha: 1).setFill(); NSRect(x: 0, y: 0, width: 260, height: 130).fill()
        NSColor(white: 0.86, alpha: 1).setFill()
        for row in 0..<3 { NSRect(x: 16, y: 100 - row * 22, width: 180 - row * 30, height: 9).fill() }
        NSColor(srgbRed: 0.75, green: 0.18, blue: 0.16, alpha: 1).setFill()
        NSBezierPath(roundedRect: NSRect(x: 150, y: 14, width: 96, height: 32), xRadius: 6, yRadius: 6).fill()
        NSAttributedString(string: "Delete", attributes: [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: NSColor.white])
            .draw(at: NSPoint(x: 176, y: 21))
        NSGraphicsContext.restoreGraphicsState()
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)
        try small.representation(using: .jpeg, properties: [.compressionFactor: 0.9])!.write(to: smallPicture)
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)
        picture = scratch.appendingPathComponent("capture.jpg")
        let width = 640, height = 300
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height, bitsPerSample: 8, samplesPerPixel: 4,
                                      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        NSColor(white: 0.97, alpha: 1).setFill(); NSRect(x: 0, y: 0, width: width, height: height).fill()
        NSColor(white: 0.86, alpha: 1).setFill()
        for row in 0..<5 { NSRect(x: 40, y: 230 - row * 34, width: 380 - row * 40, height: 12).fill() }
        NSColor(srgbRed: 0.13, green: 0.36, blue: 0.80, alpha: 1).setFill()
        NSBezierPath(roundedRect: NSRect(x: 420, y: 46, width: 160, height: 44), xRadius: 8, yRadius: 8).fill()
        NSAttributedString(string: "Pay now", attributes: [.font: NSFont.systemFont(ofSize: 18, weight: .semibold), .foregroundColor: NSColor.white])
            .draw(at: NSPoint(x: 466, y: 57))
        NSGraphicsContext.restoreGraphicsState()
        try bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.9])!.write(to: picture)
    }

    private var expires: Double { Date().addingTimeInterval(540).timeIntervalSince1970 * 1000 }

    func kinds(on: [String], sites: [String: [String]], uploads: [String], signins: [String]) -> KindsView {
        let asked = ["script": 3, "checkout": 2, "upload": 0, "delete": 6, "post": 12, "signin": 1]
        let rows: [JSONObject] = switchableKinds.map { kind in
            var row: JSONObject = ["kind": kind, "mode": on.contains(kind) ? "allow" : "ask", "asked7d": asked[kind]!,
                                   "sites": kind == "upload" ? uploads : kind == "signin" ? signins : sites[kind] ?? []]
            if kind == "upload" { row["sitesFrom"] = "uploads.remember" }
            if kind == "signin" { row["sitesFrom"] = "signin.remember" }
            return row
        }
        let fixed: [JSONObject] = [["kind": "money", "asked7d": 2], ["kind": "send", "asked7d": 4], ["kind": "account", "asked7d": 0],
                                   ["kind": "extension", "asked7d": 0], ["kind": "custom", "asked7d": 1]]
        return KindsView(["switches": rows, "alwaysAsks": fixed])!
    }

    func base(tab: GaddiTab) -> GaddiState {
        let state = GaddiState(version: "3.0")
        state.connected = true; state.keyReady = true; state.connectionText = "Connected"
        state.extensionConnected = true
        state.tab = tab
        return state
    }

    func setupSnapshot() -> Snapshot {
        var snapshot = Snapshot()
        snapshot.kinds = kinds(on: ["script", "checkout", "upload", "signin"],
                               sites: ["checkout": ["https://shop.example.test", "https://books.example.test"],
                                       "post": ["https://blog.example.test", "https://notes.example.test", "https://forum.example.test"],
                                       "delete": ["https://drafts.example.test"]],
                               uploads: ["https://files.example.test", "https://photos.example.test:8443"],
                               signins: ["https://accounts.example.test", "https://tickets.example.test"])
        snapshot.rememberedUploads = ["https://files.example.test", "https://photos.example.test:8443"]
        snapshot.rememberedSignins = ["https://accounts.example.test", "https://tickets.example.test"]
        snapshot.rememberedSends = [SendPermission(["site": "https://chat.example.test", "kind": "press", "reason": "enter-submits:send"])!,
                                    SendPermission(["site": "https://team.example.test", "kind": "click", "reason": "verb:send"])!]
        snapshot.zones = ["https://sandbox.example.test", "https://staging.example.test"]
        snapshot.sandbox = ["https://sandbox.example.test"]
        snapshot.grants = [SessionGrant(["id": "g1", "caller": "codex", "label": "Update the release notes",
            "rules": ["post https://blog.example.test/releases", "upload https://files.example.test/notes"],
            "expiresAt": Date().addingTimeInterval(5400).timeIntervalSince1970 * 1000])!]
        snapshot.ownerNotices = [OwnerNotice(["id": "own-key", "tab": 42, "origin": "https://accounts.example.test", "step": "password",
            "reason": "finish signing in (security key, passkey or phone)", "expiresAt": expires])!]
        snapshot.remote = RemoteStatus(["enabled": true, "fingerprint": String(repeating: "0123456789abcdef", count: 4),
                                        "enabledAt": "2026-11-20T09:30:00.000Z"])!
        snapshot.remoteDecisions = [RemoteDecision(["id": "pa1", "kind": "click", "caller": "Pi", "url": "https://blog.example.test/new",
            "detail": "Publish", "status": "used", "by": "remote", "decidedAt": "2026-11-29T08:02:00.000Z"])!]
        snapshot.approvals = [Approval(scriptCard)!]
        return snapshot
    }

    var scriptCard: JSONObject {
        ["id": "script1", "kind": "eval", "tab": 12, "caller": "codex", "detail": "document.querySelector('#size-m').click()",
         "url": "https://shop.example.test/item/42", "reason": "page script that can change the page",
         "alwaysKind": ["kind": "script", "site": "https://shop.example.test"],
         "context": ["agent": "Pi", "chat": "Weekend order", "why": "Pick the medium size"],
         "allows": "This one action, once, within 10 minutes at most.", "expiresAt": expires]
    }

    func setup(tab: GaddiTab) -> GaddiState {
        let state = base(tab: tab)
        state.update(setupSnapshot())
        state.expanded = ["checkout", "post"]
        return state
    }

    func empty() -> GaddiState {
        let state = base(tab: .now)
        var snapshot = Snapshot()
        snapshot.kinds = kinds(on: [], sites: [:], uploads: [], signins: [])
        state.update(snapshot)
        return state
    }

    func three() -> GaddiState {
        let state = base(tab: .now)
        var snapshot = setupSnapshot()
        snapshot.ownerNotices = []
        let pay: JSONObject = ["id": "pay1", "kind": "click", "tab": 12, "caller": "codex", "detail": "Pay now",
            "url": "https://shop.example.test/checkout/payment", "reason": "verb:pay now", "atStake": "This moves money.",
            "context": ["agent": "Pi", "chat": "Weekend order", "why": "Finish the order", "project": "Home supplies"],
            "allows": "This one action, once, within 10 minutes at most.", "expiresAt": expires,
            "imagePath": picture.path, "box": ["x": 420, "y": 210, "width": 160, "height": 44]]
        let upload: JSONObject = ["id": "up1", "kind": "upload", "tab": 7, "detail": "avatar.png (24 KB)", "caller": "claude-code",
            "url": "https://www.profile.example.test/settings", "site": "https://www.profile.example.test", "rememberable": true,
            "reason": "upload of a local file", "context": ["agent": "Claude Code", "chat": "Refresh the profile", "why": "Use the new photo"],
            "scope": ["covers": ["https://www.profile.example.test"], "hint": "Covers only www.profile.example.test; profile.example.test is not included."],
            "allows": "This one action, once, within 10 minutes at most.", "expiresAt": expires]
        snapshot.approvals = [Approval(scriptCard)!, Approval(pay)!, Approval(upload)!]
        snapshot.remoteApprovable = ["up1"]
        state.update(snapshot)
        return state
    }

    func closed() -> GaddiState {
        let state = setup(tab: .allowed)
        state.expanded = []
        return state
    }

    /// A capture smaller than the window's card: drawn at its own size, never scaled up.
    func small() -> GaddiState {
        let state = base(tab: .now)
        var snapshot = setupSnapshot()
        snapshot.ownerNotices = []
        let delete: JSONObject = ["id": "del1", "kind": "click", "tab": 12, "caller": "codex", "detail": "Delete forever",
            "url": "https://drafts.example.test/post/9", "reason": "verb:delete forever",
            "context": ["agent": "Pi", "chat": "Tidy the drafts", "why": "Remove the empty draft"],
            "allows": "This one action, once, within 10 minutes at most.", "expiresAt": expires,
            "imagePath": smallPicture.path, "box": ["x": 150, "y": 84, "width": 96, "height": 32]]
        snapshot.approvals = [Approval(delete)!]
        state.update(snapshot)
        return state
    }

    func disconnected() -> GaddiState {
        let state = setup(tab: .now)
        state.connected = false
        state.connectionText = "Cannot reach the Gaddi broker"
        state.extensionConnected = nil
        return state
    }

    func unsaved(tab: GaddiTab) -> GaddiState {
        let state = setup(tab: tab)
        state.expanded = ["delete", "post"]
        var staged = Staged()
        staged.kinds.modes["post"] = "allow"
        staged.kinds.added["delete"] = ["https://old-drafts.example.test"]
        staged.zones = ["https://qa.example.test"]
        staged.sandboxes = ["https://qa.example.test"]
        state.staged = staged
        return state
    }
}
