import AppKit

@main struct PictureChecks {
    static func main() throws {
        _ = NSApplication.shared
        var passed = 0
        func check(_ condition: Bool, _ label: String) {
            guard condition else { fputs("FAIL \(label)\n", stderr); exit(1) }
            passed += 1; print("PASS \(label)")
        }
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let path = directory.appendingPathComponent("fixture.jpg")
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 400, pixelsHigh: 200,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        for y in 0..<200 { for x in 0..<400 {
            let target = x >= 40 && x < 120 && y >= 30 && y < 80
            let offset = y * bitmap.bytesPerRow + x * 4
            bitmap.bitmapData![offset] = 0
            bitmap.bitmapData![offset + 1] = target ? 255 : 0
            bitmap.bitmapData![offset + 2] = target ? 0 : 255
            bitmap.bitmapData![offset + 3] = 255
        } }
        try bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.9])!.write(to: path)
        var object: JSONObject = ["id": "picture", "kind": "click", "detail": "Pay", "imagePath": path.path,
            "box": ["x": 40, "y": 30, "width": 80, "height": 50]]
        guard let view = ApprovalPictureView(Approval(object)!) else { fatalError("valid JPEG rejected") }
        for (width, height) in [(400, 200), (200, 160), (600, 200)] {
            view.frame = NSRect(x: 0, y: 0, width: width, height: height)
            let rendered = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height,
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
            let context = NSGraphicsContext(bitmapImageRep: rendered)!
            NSGraphicsContext.saveGraphicsState()
            context.cgContext.translateBy(x: 0, y: CGFloat(height))
            context.cgContext.scaleBy(x: 1, y: -1)
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context.cgContext, flipped: true)
            view.draw(view.bounds)
            NSGraphicsContext.restoreGraphicsState()
            try rendered.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent("render-\(width).png"))
            guard let frames = view.targetFrame(in: view.bounds) else { fatalError("no target frame") }
            func color(_ x: Double, _ y: Double) -> NSColor {
                rendered.colorAt(x: Int(x), y: Int(y))!.usingColorSpace(.sRGB)!
            }
            // A view too narrow to show the whole capture with a readable target takes a closer look around it.
            check(frames.target.width >= 64.9 && frames.target.height >= 19.9 && view.bounds.insetBy(dx: 4, dy: 4).contains(frames.target),
                  "the target is drawn at least 65×20pt and inside the picture at \(width)px (\(Int(frames.target.width))×\(Int(frames.target.height)))")
            let target = color(frames.target.midX, frames.target.midY)
            check(target.greenComponent > 0.7 && target.redComponent < 0.3,
                  "the target keeps the page's own colours at \(width)px")
            let ring = frames.target.insetBy(dx: -ApprovalPictureView.ringOffset, dy: -ApprovalPictureView.ringOffset)
            let mark = color(ring.minX, frames.target.midY)
            check(mark.redComponent > 0.6 && mark.greenComponent < 0.45 && mark.blueComponent < 0.3,
                  "the app draws its warm mark around the target at \(width)px")
            let halo = color(ring.minX - 2.6, frames.target.midY)
            check(halo.redComponent > 0.85 && halo.greenComponent > 0.85 && halo.blueComponent > 0.85,
                  "a light halo separates the mark from the page at \(width)px")
            let surround = color(frames.image.midX + frames.image.width * 0.35, frames.image.midY)
            check(surround.blueComponent > 0.7 && surround.blueComponent - surround.redComponent > 0.3,
                  "the page around the target stays readable, quieted at \(width)px")
        }
        object.removeValue(forKey: "box")
        check(ApprovalPictureView(Approval(object)!) == nil, "missing box uses old panel")
        object["box"] = ["x": 390, "y": 0, "width": 20, "height": 10]
        check(ApprovalPictureView(Approval(object)!) == nil, "out-of-image box uses old panel")
        object["box"] = ["x": 40, "y": 30, "width": 80, "height": 50]
        object["imagePath"] = directory.appendingPathComponent("missing.jpg").path
        check(ApprovalPictureView(Approval(object)!) == nil, "missing image uses old panel")
        let broken = directory.appendingPathComponent("broken.jpg")
        try Data([0xff, 0xd8, 0, 0]).write(to: broken); object["imagePath"] = broken.path
        check(ApprovalPictureView(Approval(object)!) == nil, "unreadable image uses old panel")
        // DRAG-PICTURE: a drag is drawn with both of its marks, where it picks up (solid, 1) and where it lets go (dashed, 2),
        // joined by an arrow towards the end; neither end ever leaves the picture, and a lone or ambiguous mark draws none.
        let dragPath = directory.appendingPathComponent("drag.jpg")
        let board = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 400, pixelsHigh: 200,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        for y in 0..<200 { for x in 0..<400 {
            let card = x >= 40 && x < 80 && y >= 30 && y < 70, bin = x >= 300 && x < 340 && y >= 140 && y < 180
            let offset = y * board.bytesPerRow + x * 4
            board.bitmapData![offset] = bin ? 214 : 0
            board.bitmapData![offset + 1] = card ? 255 : 0
            board.bitmapData![offset + 2] = card ? 0 : bin ? 143 : 255
            board.bitmapData![offset + 3] = 255
        } }
        try board.representation(using: .jpeg, properties: [.compressionFactor: 0.9])!.write(to: dragPath)
        let from: JSONObject = ["x": 46, "y": 36, "width": 28, "height": 28], to: JSONObject = ["x": 306, "y": 146, "width": 28, "height": 28]
        var dragObject: JSONObject = ["id": "drag", "kind": "click", "detail": "drag Card at 60,50 to Trash at 320,160", "imagePath": dragPath.path,
            "drag": ["from": from, "to": to]]
        guard let dragView = ApprovalPictureView(Approval(dragObject)!) else { fatalError("valid drag picture rejected") }
        check(dragView.isDrag, "ASSERT_DRAG_MARKS: a drag picture keeps both marks")
        for (width, height) in [(400, 200), (200, 160), (600, 200)] {
            dragView.frame = NSRect(x: 0, y: 0, width: width, height: height)
            let rendered = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height,
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
            let context = NSGraphicsContext(bitmapImageRep: rendered)!
            NSGraphicsContext.saveGraphicsState()
            context.cgContext.translateBy(x: 0, y: CGFloat(height))
            context.cgContext.scaleBy(x: 1, y: -1)
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context.cgContext, flipped: true)
            dragView.draw(dragView.bounds)
            NSGraphicsContext.restoreGraphicsState()
            try rendered.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent("drag-\(width).png"))
            func color(_ x: Double, _ y: Double) -> NSColor { rendered.colorAt(x: Int(x), y: Int(y))!.usingColorSpace(.sRGB)! }
            let frames = dragView.markFrames(in: dragView.bounds)
            check(frames.count == 2 && frames.allSatisfy { dragView.bounds.insetBy(dx: 4, dy: 4).contains($0) },
                  "ASSERT_DRAG_MARKS: both ends stay inside the picture at \(width)px \(frames)")
            let start = color(frames[0].midX, frames[0].midY), end = color(frames[1].midX, frames[1].midY)
            check(start.greenComponent > 0.7 && start.redComponent < 0.3, "ASSERT_DRAG_MARKS: mark 1 sits on the card at \(width)px")
            check(end.redComponent > 0.6 && end.blueComponent > 0.4 && end.greenComponent < 0.3, "ASSERT_DRAG_MARKS: mark 2 sits on the bin at \(width)px")
            for frame in frames {
                let ring = frame.insetBy(dx: -ApprovalPictureView.ringOffset, dy: -ApprovalPictureView.ringOffset)
                let mark = color(ring.midX, ring.minY)
                check(mark.redComponent > 0.6 && mark.greenComponent < 0.45 && mark.blueComponent < 0.3,
                      "ASSERT_DRAG_MARKS: the app draws a mark around each end at \(width)px")
            }
            // The arrow: warm along the way from 1 to 2, its head nearer 2 than 1.
            let a = NSPoint(x: frames[0].midX, y: frames[0].midY), b = NSPoint(x: frames[1].midX, y: frames[1].midY)
            let middle = color((a.x + b.x) / 2, (a.y + b.y) / 2)
            check(middle.redComponent > 0.6 && middle.greenComponent < 0.45 && middle.blueComponent < 0.3,
                  "ASSERT_DRAG_DIRECTION: a line joins the two ends at \(width)px")
            func headWidth(_ t: Double) -> Int {
                // Pixels across the line at a fraction t of the way, perpendicular to it, that are the warm colour.
                let length = hypot(b.x - a.x, b.y - a.y), ux = (b.x - a.x) / length, uy = (b.y - a.y) / length
                let p = NSPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
                return (-12...12).filter { k in
                    let c = color(p.x - uy * Double(k), p.y + ux * Double(k))
                    return c.redComponent > 0.6 && c.greenComponent < 0.45 && c.blueComponent < 0.3
                }.count
            }
            // 8pt past each ring along the line: inside the head at the end, the plain line at the start.
            let span = hypot(b.x - a.x, b.y - a.y)
            let pastEnd = (max(frames[1].width, frames[1].height) / 2 + ApprovalPictureView.ringOffset + 8) / span
            let pastStart = (max(frames[0].width, frames[0].height) / 2 + ApprovalPictureView.ringOffset + 8) / span
            check(headWidth(1 - pastEnd) > headWidth(pastStart) + 3,
                  "ASSERT_DRAG_DIRECTION: the arrowhead is at the end where it lets go at \(width)px")
        }
        // A drag is never drawn with one mark as if it were the whole action.
        dragObject["box"] = from
        check(ApprovalPictureView(Approval(dragObject)!) == nil, "ASSERT_DRAG_REFUSED: a box beside drag marks draws no picture")
        dragObject.removeValue(forKey: "box"); dragObject["drag"] = ["from": from]
        check(ApprovalPictureView(Approval(dragObject)!) == nil, "ASSERT_DRAG_REFUSED: half a drag draws no picture")
        dragObject["drag"] = ["from": from, "to": ["x": 390, "y": 146, "width": 28, "height": 28]]
        check(ApprovalPictureView(Approval(dragObject)!) == nil, "ASSERT_DRAG_REFUSED: an end mark outside the image draws no picture")
        print("== app picture: \(passed) passed, 0 failed")
    }
}
