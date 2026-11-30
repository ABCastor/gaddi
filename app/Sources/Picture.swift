// The page capture on a card. Coordinates come from the broker in JPEG pixels, with a top-left origin. Only the raster
// is loaded from disk; the app draws the target outline itself, so nothing the page renders can move or fake the mark.
import AppKit
import SwiftUI

final class ApprovalPictureView: NSView {
    private let picture: NSImage
    let pixels: NSSize
    private let box: ApprovalBox
    override var isFlipped: Bool { true }
    init?(_ approval: Approval) {
        guard let path = approval.imagePath, let box = approval.box,
              let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
              data.starts(with: [0xff, 0xd8]), let bitmap = NSBitmapImageRep(data: data), let raster = bitmap.cgImage,
              raster.width > 0, raster.height > 0,
              box.x + box.width <= Double(raster.width), box.y + box.height <= Double(raster.height) else { return nil }
        pixels = NSSize(width: raster.width, height: raster.height)
        picture = NSImage(cgImage: raster, size: pixels); self.box = box
        super.init(frame: .zero)
        setAccessibilityLabel("Page capture with the action target outlined")
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
    /// The height at a width: the capture's own aspect, never above 360 points or its own pixel height, so a wide
    /// capture never reserves an empty tall slot.
    func height(at width: CGFloat) -> CGFloat { min(width * pixels.height / pixels.width, min(360, pixels.height)) }
    /// The target's rectangle in view coordinates, for drawing and for tests.
    func targetFrame(in bounds: NSRect) -> (image: NSRect, target: NSRect)? {
        let scale = min(bounds.width / pixels.width, bounds.height / pixels.height)
        guard scale > 0 else { return nil }
        let image = NSRect(x: (bounds.width - pixels.width * scale) / 2, y: (bounds.height - pixels.height * scale) / 2,
                           width: pixels.width * scale, height: pixels.height * scale)
        let target = NSRect(x: image.minX + box.x * scale, y: image.minY + box.y * scale,
                            width: box.width * scale, height: box.height * scale)
        return (image, target)
    }
    static let ringOffset: CGFloat = 6
    override func draw(_ dirtyRect: NSRect) {
        guard let (image, target) = targetFrame(in: bounds) else { return }
        NSGraphicsContext.saveGraphicsState()
        let frame = NSBezierPath(roundedRect: image, xRadius: 6, yRadius: 6)
        frame.addClip()
        picture.draw(in: image, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        // Quiet the page around the target so the eye lands where the click will.
        let ring = target.insetBy(dx: -Self.ringOffset, dy: -Self.ringOffset)
        let veil = NSBezierPath(rect: image)
        veil.append(NSBezierPath(roundedRect: ring, xRadius: 8, yRadius: 8)); veil.windingRule = .evenOdd
        CF.onWarmNS.withAlphaComponent(0.55).setFill(); veil.fill()
        let mark = NSBezierPath(roundedRect: ring, xRadius: 8, yRadius: 8)
        CF.onWarmNS.setStroke(); mark.lineWidth = 7; mark.stroke()
        CF.humanNS.setStroke(); mark.lineWidth = 2.5; mark.stroke()
        NSGraphicsContext.restoreGraphicsState()
        CF.ruleNS.setStroke(); frame.lineWidth = 1; frame.stroke()
    }
}

/// The capture inside a SwiftUI card, at its own aspect.
struct PictureTile: NSViewRepresentable {
    let view: ApprovalPictureView
    func makeNSView(context: Context) -> ApprovalPictureView { view }
    func updateNSView(_ nsView: ApprovalPictureView, context: Context) { nsView.needsDisplay = true }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: ApprovalPictureView, context: Context) -> CGSize? {
        let width = proposal.width ?? Metrics.panelWidth
        return CGSize(width: width, height: nsView.height(at: width))
    }
}
