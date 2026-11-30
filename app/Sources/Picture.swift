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
    /// The smallest a target may be drawn. A narrow tile that would shrink it further takes a closer look instead.
    static let smallestTarget = NSSize(width: 65, height: 20)
    /// Where the capture and its target go in the view, and which part of the capture is shown (in capture pixels,
    /// top-left origin). The whole capture when its target stays readable; otherwise a closer look around the target,
    /// never above one point per pixel and never so close that the target and its mark leave the picture.
    private func layout(in bounds: NSRect) -> (image: NSRect, target: NSRect, shown: NSRect)? {
        let fit = min(bounds.width / pixels.width, bounds.height / pixels.height)
        guard fit > 0 else { return nil }
        let room = 2 * (Self.ringOffset + 4)
        let readable = max(Self.smallestTarget.width / box.width, Self.smallestTarget.height / box.height)
        let closest = min(1, (bounds.width - room) / box.width, (bounds.height - room) / box.height)
        let scale = max(fit, min(readable, closest)) /* PICTURE_CLOSER_TEST_POINT */
        let shown = NSSize(width: min(bounds.width / scale, pixels.width), height: min(bounds.height / scale, pixels.height))
        let from = NSPoint(x: min(max(box.x + box.width / 2 - shown.width / 2, 0), pixels.width - shown.width),
                           y: min(max(box.y + box.height / 2 - shown.height / 2, 0), pixels.height - shown.height))
        let image = NSRect(x: (bounds.width - shown.width * scale) / 2, y: (bounds.height - shown.height * scale) / 2,
                           width: shown.width * scale, height: shown.height * scale)
        let target = NSRect(x: image.minX + (box.x - from.x) * scale, y: image.minY + (box.y - from.y) * scale,
                            width: box.width * scale, height: box.height * scale)
        return (image, target, NSRect(origin: from, size: shown))
    }
    /// The target's rectangle in view coordinates, for drawing and for tests.
    func targetFrame(in bounds: NSRect) -> (image: NSRect, target: NSRect)? {
        layout(in: bounds).map { ($0.image, $0.target) }
    }
    static let ringOffset: CGFloat = 6
    override func draw(_ dirtyRect: NSRect) {
        guard let (image, target, shown) = layout(in: bounds) else { return }
        NSGraphicsContext.saveGraphicsState()
        let frame = NSBezierPath(roundedRect: image, xRadius: 6, yRadius: 6)
        frame.addClip()
        // (An image's own coordinates start at its bottom-left corner.)
        let source = NSRect(x: shown.minX, y: pixels.height - shown.maxY, width: shown.width, height: shown.height)
        picture.draw(in: image, from: source, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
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
