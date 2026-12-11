// The page capture on a card. Coordinates come from the broker in JPEG pixels, with a top-left origin. Only the raster
// is loaded from disk; the app draws the target outline itself, so nothing the page renders can move or fake the mark.
import AppKit
import SwiftUI

final class ApprovalPictureView: NSView {
    private let picture: NSImage
    let pixels: NSSize
    /// The target outline, or a drag's start and end marks (DRAG-PICTURE), in capture pixels.
    private let marks: [ApprovalBox]
    /// The region the view keeps in sight: the target, or the smallest rectangle holding both ends of a drag.
    private let box: ApprovalBox
    var isDrag: Bool { marks.count == 2 }
    override var isFlipped: Bool { true }
    init?(_ approval: Approval) {
        // DRAG-PICTURE: a drag is drawn only with both of its marks, never one of them as if it were the whole action.
        let marks = approval.drag.map { [$0.from, $0.to] } ?? approval.box.map { [$0] } ?? []
        guard let path = approval.imagePath, !marks.isEmpty, approval.box == nil || approval.drag == nil,
              let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
              data.starts(with: [0xff, 0xd8]), let bitmap = NSBitmapImageRep(data: data), let raster = bitmap.cgImage,
              raster.width > 0, raster.height > 0,
              marks.allSatisfy({ $0.x + $0.width <= Double(raster.width) && $0.y + $0.height <= Double(raster.height) }) else { return nil }
        pixels = NSSize(width: raster.width, height: raster.height)
        picture = NSImage(cgImage: raster, size: pixels); self.marks = marks
        let minX = marks.map(\.x).min()!, minY = marks.map(\.y).min()!
        let maxX = marks.map { $0.x + $0.width }.max()!, maxY = marks.map { $0.y + $0.height }.max()!
        box = ApprovalBox(["x": minX, "y": minY, "width": maxX - minX, "height": maxY - minY])!
        super.init(frame: .zero)
        setAccessibilityLabel(marks.count == 2 ? "Page capture with where the drag starts (1) and lets go (2) outlined, joined by an arrow"
            : "Page capture with the action target outlined")
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
    /// The height at a width: the capture's own aspect, never above 360 points or its own pixel height, so a wide
    /// capture never reserves an empty tall slot.
    func height(at width: CGFloat) -> CGFloat { min(width * pixels.height / pixels.width, min(360, pixels.height)) }
    /// The smallest a target may be drawn. A narrow tile that would shrink it further takes a closer look instead.
    static let smallestTarget = NSSize(width: 65, height: 20)
    /// Where the capture and its target go in the view, and which part of the capture is shown (in capture pixels,
    /// top-left origin). The whole capture when its target stays readable; otherwise a closer look around the target,
    /// never above one point per pixel and never so close that the target and its mark leave the picture. A drag's
    /// target is the region holding both of its marks, so neither end leaves the picture.
    private func layout(in bounds: NSRect) -> (image: NSRect, target: NSRect, shown: NSRect, scale: CGFloat, from: NSPoint)? {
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
        return (image, target, NSRect(origin: from, size: shown), scale, from)
    }
    /// The target's rectangle in view coordinates, for drawing and for tests.
    func targetFrame(in bounds: NSRect) -> (image: NSRect, target: NSRect)? {
        layout(in: bounds).map { ($0.image, $0.target) }
    }
    /// Each mark's rectangle in view coordinates: the target, or a drag's start then its end.
    func markFrames(in bounds: NSRect) -> [NSRect] {
        guard let l = layout(in: bounds) else { return [] }
        return marks.map { NSRect(x: l.image.minX + ($0.x - l.from.x) * l.scale, y: l.image.minY + ($0.y - l.from.y) * l.scale,
                                  width: $0.width * l.scale, height: $0.height * l.scale) }
    }
    static let ringOffset: CGFloat = 6
    override func draw(_ dirtyRect: NSRect) {
        guard let (image, target, shown, _, _) = layout(in: bounds) else { return }
        NSGraphicsContext.saveGraphicsState()
        let frame = NSBezierPath(roundedRect: image, xRadius: 6, yRadius: 6)
        frame.addClip()
        // (An image's own coordinates start at its bottom-left corner.)
        let source = NSRect(x: shown.minX, y: pixels.height - shown.maxY, width: shown.width, height: shown.height)
        picture.draw(in: image, from: source, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        let rings = (isDrag ? markFrames(in: bounds) : [target]).map { $0.insetBy(dx: -Self.ringOffset, dy: -Self.ringOffset) }
        // Quiet the page around the target so the eye lands where the click will. A drag's two ends each stay clear,
        // or the region holding both when they touch (an even-odd veil would cover where they overlap).
        let veil = NSBezierPath(rect: image)
        let holes = rings.count == 2 && rings[0].intersects(rings[1]) ? [rings[0].union(rings[1])] : rings
        for hole in holes { veil.append(NSBezierPath(roundedRect: hole, xRadius: 8, yRadius: 8)) }
        veil.windingRule = .evenOdd
        CF.onWarmNS.withAlphaComponent(0.55).setFill(); veil.fill()
        if rings.count == 2 { drawArrow(from: rings[0], to: rings[1]) }
        for (index, ring) in rings.enumerated() {
            let mark = NSBezierPath(roundedRect: ring, xRadius: 8, yRadius: 8)
            CF.onWarmNS.setStroke(); mark.lineWidth = 7; mark.stroke()
            // DRAG-PICTURE: where the drag lets go is dashed, where it picks up solid, as on the phone.
            if index == 1 { mark.setLineDash([6, 4], count: 2, phase: 0) }
            CF.humanNS.setStroke(); mark.lineWidth = 2.5; mark.stroke()
        }
        if rings.count == 2 {
            drawBadge("1", at: rings[0], awayFrom: rings[1], within: image)
            drawBadge("2", at: rings[1], awayFrom: rings[0], within: image)
        }
        NSGraphicsContext.restoreGraphicsState()
        CF.ruleNS.setStroke(); frame.lineWidth = 1; frame.stroke()
    }
    /// The drag's direction: a line from the edge of the start's ring to an arrowhead at the edge of the end's ring.
    private func drawArrow(from start: NSRect, to end: NSRect) {
        let a = NSPoint(x: start.midX, y: start.midY), b = NSPoint(x: end.midX, y: end.midY)
        let length = hypot(b.x - a.x, b.y - a.y)
        let gapA = max(start.width, start.height) / 2, gapB = max(end.width, end.height) / 2
        guard length > gapA + gapB + 6 else { return }
        let ux = (b.x - a.x) / length, uy = (b.y - a.y) / length
        let head = min(16, (length - gapA - gapB) / 2)
        let tip = NSPoint(x: b.x - ux * gapB, y: b.y - uy * gapB)
        let base = NSPoint(x: tip.x - ux * head, y: tip.y - uy * head)
        let line = NSBezierPath(); line.move(to: NSPoint(x: a.x + ux * gapA, y: a.y + uy * gapA)); line.line(to: base)
        line.lineCapStyle = .round
        CF.onWarmNS.setStroke(); line.lineWidth = 6; line.stroke()
        CF.humanNS.setStroke(); line.lineWidth = 2.5; line.stroke()
        let arrow = NSBezierPath(); arrow.move(to: tip)
        arrow.line(to: NSPoint(x: base.x - uy * head * 0.7, y: base.y + ux * head * 0.7))
        arrow.line(to: NSPoint(x: base.x + uy * head * 0.7, y: base.y - ux * head * 0.7)); arrow.close()
        CF.onWarmNS.setStroke(); arrow.lineWidth = 3; arrow.stroke()
        CF.humanNS.setFill(); arrow.fill()
    }
    /// The mark's number, just outside its ring at the corner away from the arrow; at the picture's edge, at a corner
    /// beside the arrow; in a corner of the picture, pulled inside it. Never on the arrow itself (as on the phone).
    private func drawBadge(_ text: String, at ring: NSRect, awayFrom other: NSRect, within image: NSRect) {
        let size: CGFloat = 18
        let ax: CGFloat = ring.midX < other.midX ? -1 : 1, ay: CGFloat = ring.midY < other.midY ? -1 : 1
        func centre(_ sx: CGFloat, _ sy: CGFloat) -> NSPoint {
            NSPoint(x: ring.midX + sx * (ring.width / 2 + size * 0.4), y: ring.midY + sy * (ring.height / 2 + size * 0.4))
        }
        let room = image.insetBy(dx: size / 2, dy: size / 2)
        let away = centre(ax, ay)
        let point = [away, centre(ax, -ay), centre(-ax, ay)].first { room.contains($0) }
            ?? NSPoint(x: min(max(away.x, room.minX), room.maxX), y: min(max(away.y, room.minY), room.maxY))
        let badge = NSRect(x: point.x - size / 2, y: point.y - size / 2, width: size, height: size)
        let circle = NSBezierPath(ovalIn: badge)
        CF.humanNS.setFill(); circle.fill()
        CF.onWarmNS.setStroke(); circle.lineWidth = 2; circle.stroke()
        let label = NSAttributedString(string: text, attributes: [.font: NSFont.systemFont(ofSize: 11, weight: .semibold), .foregroundColor: NSColor.white])
        let measured = label.size()
        label.draw(at: NSPoint(x: badge.midX - measured.width / 2, y: badge.midY - measured.height / 2))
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
