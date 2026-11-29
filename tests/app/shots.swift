// The offscreen camera the app checks share: a production SwiftUI view laid out at a width, in a window that is never
// put on screen, drawn into an sRGB bitmap, with its probes (app/Sources/Probe.swift) to read what it drew.
import AppKit
import SwiftUI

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

nonisolated(unsafe) var shotWindows: [NSWindow] = []

/// The view at `width`, on the panel's own sunken ground, laid out at its own height in a window never put on screen.
@MainActor func renderShot<V: View>(_ view: V, width: CGFloat, name: String, appearance: NSAppearance, directory: URL) throws -> Shot {
    let pad: CGFloat = 12
    let root = NSHostingView(rootView: AnyView(view.frame(width: width).padding(pad).background(CF.sunk)))
    root.appearance = appearance
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width + 2 * pad, height: 200), styleMask: .borderless,
                          backing: .buffered, defer: false)
    window.appearance = appearance
    window.contentView = root
    shotWindows.append(window)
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
