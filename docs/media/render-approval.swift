// The README's approval picture: the shipping card (ApprovalTile, app/Sources/NowTab.swift) drawn offscreen from a
// synthetic request and a synthetic page capture. Nothing is shown on screen, and no broker, key or browser is used.
//
//   bash docs/media/render.sh approval
import AppKit
import SwiftUI

@main struct ReadmeApproval {
    static func main() throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let args = CommandLine.arguments
        guard args.count == 3 else { fatalError("usage: render <scratch directory> <output png>") }
        let scratch = URL(fileURLWithPath: args[1], isDirectory: true)
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)

        // A page capture as the broker stores it: a JPEG in device pixels, with the target's box in those pixels.
        let capture = scratch.appendingPathComponent("readme-capture.jpg")
        let width = 640, height = 300
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height, bitsPerSample: 8, samplesPerPixel: 4,
                                      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        NSColor(white: 0.98, alpha: 1).setFill(); NSRect(x: 0, y: 0, width: width, height: height).fill()
        NSAttributedString(string: "Release notes 2.4", attributes: [.font: NSFont.systemFont(ofSize: 22, weight: .semibold),
                                                                     .foregroundColor: NSColor(white: 0.15, alpha: 1)])
            .draw(at: NSPoint(x: 40, y: 236))
        NSColor(white: 0.86, alpha: 1).setFill()
        for row in 0..<4 { NSRect(x: 40, y: 196 - row * 30, width: 420 - row * 50, height: 11).fill() }
        NSColor(srgbRed: 0.13, green: 0.36, blue: 0.80, alpha: 1).setFill()
        NSBezierPath(roundedRect: NSRect(x: 440, y: 40, width: 160, height: 44), xRadius: 8, yRadius: 8).fill()
        NSAttributedString(string: "Publish", attributes: [.font: NSFont.systemFont(ofSize: 18, weight: .semibold), .foregroundColor: NSColor.white])
            .draw(at: NSPoint(x: 487, y: 51))
        NSGraphicsContext.restoreGraphicsState()
        try bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.9])!.write(to: capture)

        // A synthetic request. The expiry is fixed so the picture does not change with the clock (the time shown
        // follows the renderer's time zone).
        let expires = ISO8601DateFormatter().date(from: "2026-01-01T12:10:00Z")!.timeIntervalSince1970 * 1000
        let request: JSONObject = ["id": "readme1", "kind": "click", "tab": 7, "caller": "codex", "detail": "Publish",
            "url": "https://docs.example.com/drafts/release-notes", "reason": "verb:publish",
            "alwaysKind": ["kind": "post", "site": "https://docs.example.com"],
            "context": ["agent": "Codex", "chat": "Release notes", "why": "Publish the corrected notes"],
            "allows": "This one action, once, within 10 minutes at most.", "expiresAt": expires,
            "imagePath": capture.path, "box": ["x": 440, "y": 216, "width": 160, "height": 44]]
        guard let approval = Approval(request) else { fatalError("Invalid fixture") }

        let (png, size) = MainActor.assumeIsolated { () -> (Data, String) in
            let appearance = NSAppearance(named: .aqua)!
            let root = NSHostingView(rootView: ApprovalTile(approval: approval, enabled: true) { _ in }
                .frame(width: 528).padding(24).background(CF.sunk))
            root.appearance = appearance
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 576, height: 400), styleMask: .borderless,
                                  backing: .buffered, defer: false)
            window.appearance = appearance
            window.contentView = root
            for _ in 0..<2 {
                root.frame = NSRect(origin: .zero, size: root.fittingSize)
                window.setContentSize(root.fittingSize)
                root.layoutSubtreeIfNeeded()
                RunLoop.current.run(until: Date().addingTimeInterval(0.05))
            }
            let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(root.bounds.width * 2), pixelsHigh: Int(root.bounds.height * 2),
                                       bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .calibratedRGB,
                                       bytesPerRow: 0, bitsPerPixel: 0)!.retagging(with: .sRGB)!
            rep.size = root.bounds.size
            root.cacheDisplay(in: root.bounds, to: rep)
            return (rep.representation(using: .png, properties: [:])!, "\(rep.pixelsWide)x\(rep.pixelsHigh)")
        }
        try png.write(to: URL(fileURLWithPath: args[2]))
        print("Rendered the shipping approval card, \(size).")
    }
}
