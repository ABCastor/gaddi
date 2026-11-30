// Tiles reorder within their group by drag, with Crossfeed's physics (CrossfeedCore SectionOrder.swift BlockMotion,
// Apache 2.0, same author): the carried tile follows the pointer 1:1 on one axis, every other tile sits at the blend of
// the two orders either side of it, release settles on the nearest order on a 200 ms curve (150 ms with Reduce
// Motion), Escape or a lost pointer settles back. The keyboard and screen-reader way is Move up / Move down (context
// menu and accessibility actions). The order is remembered locally, per group, in the app's own defaults.
import AppKit
import SwiftUI

enum BlockMotion {
    static let slop: CGFloat = 7

    static func tops(order: [Int], heights: [CGFloat], gap: CGFloat) -> [CGFloat] {
        var tops = [CGFloat](repeating: 0, count: heights.count)
        var y: CGFloat = 0
        for index in order where heights.indices.contains(index) { tops[index] = y; y += heights[index] + gap }
        return tops
    }
    static func order(_ order: [Int], moving: Int, to slot: Int) -> [Int] {
        var result = order.filter { $0 != moving }
        result.insert(moving, at: max(0, min(slot, result.count)))
        return result
    }
    struct Frame: Equatable { var tops: [CGFloat]; var nearest: Int }
    /// The frame drawn with the dragged tile's top at `top`.
    static func frame(order: [Int], dragged: Int, top: CGFloat, heights: [CGFloat], gap: CGFloat) -> Frame {
        let count = order.count
        guard count > 1, order.contains(dragged), heights.count >= count else {
            return Frame(tops: tops(order: order, heights: heights, gap: gap), nearest: order.firstIndex(of: dragged) ?? 0)
        }
        let states = (0..<count).map { tops(order: self.order(order, moving: dragged, to: $0), heights: heights, gap: gap) }
        let stops = states.map { $0[dragged] }
        let clamped = min(max(top, stops[0]), stops[count - 1])
        var k = 0
        while k + 1 < count - 1, stops[k + 1] <= clamped { k += 1 }
        let span = stops[k + 1] - stops[k]
        let t = span > 0 ? (clamped - stops[k]) / span : 0
        var blended = (0..<heights.count).map { states[k][$0] + (states[k + 1][$0] - states[k][$0]) * t }
        blended[dragged] = clamped
        return Frame(tops: blended, nearest: t < 0.5 ? k : k + 1)
    }
    static func stop(order: [Int], dragged: Int, slot: Int, heights: [CGFloat], gap: CGFloat) -> CGFloat {
        tops(order: self.order(order, moving: dragged, to: slot), heights: heights, gap: gap)[dragged]
    }
}

/// The order of each group's tiles. Only order is kept; which tiles exist comes from the broker.
struct OrderStore {
    var defaults: UserDefaults?
    static func key(_ group: String) -> String { "tileOrder." + group }
    func saved(_ group: String) -> [String] { defaults?.stringArray(forKey: Self.key(group)) ?? [] }
    func save(_ group: String, _ order: [String]) { defaults?.set(order, forKey: Self.key(group)) }
    static func merged(saved: [String], available: [String]) -> [String] {
        let present = Set(available)
        var seen = Set<String>()
        return (saved.filter { present.contains($0) } + available).filter { seen.insert($0).inserted }
    }
}

/// One tile carried, or settling after release.
struct GroupDrag: Equatable {
    var group: String
    var ids: [String]
    var index: Int
    var heights: [CGFloat]
    var startTop: CGFloat
    var top: CGFloat
    var settling = false
}

/// What the layout last measured, so a drag knows the tiles' heights without asking SwiftUI.
final class HeightsProbe { var heights: [CGFloat] = [] }

/// Places tiles from the top down; while one is carried, every tile sits where BlockMotion's frame puts it.
struct ReorderLayout: Layout {
    var dragged: Int?
    var top: CGFloat
    var gap: CGFloat
    var probe: HeightsProbe?

    var animatableData: CGFloat {
        get { top }
        set { top = newValue }
    }

    private func heights(_ subviews: Subviews, width: CGFloat) -> [CGFloat] {
        subviews.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)).height }
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? Metrics.panelWidth - 2 * Metrics.edge
        let h = heights(subviews, width: width)
        return CGSize(width: width, height: max(0, h.reduce(0, +) + gap * CGFloat(max(0, h.count - 1))))
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let h = heights(subviews, width: bounds.width)
        probe?.heights = h
        let order = Array(h.indices)
        let tops = dragged.map { BlockMotion.frame(order: order, dragged: $0, top: top, heights: h, gap: gap).tops }
            ?? BlockMotion.tops(order: order, heights: h, gap: gap)
        for (index, subview) in subviews.enumerated() {
            subview.place(at: CGPoint(x: bounds.minX, y: bounds.minY + tops[index]), anchor: .topLeading,
                          proposal: ProposedViewSize(width: bounds.width, height: h[index]))
        }
    }
}

struct ReorderItem: Identifiable {
    let id: String
    let name: String
    let content: AnyView
}

/// A group of tiles the user can put in his own order.
struct ReorderStack: View {
    let group: String
    let items: [ReorderItem]
    @ObservedObject var state: GaddiState
    private var probe: HeightsProbe { state.heightProbe(group) }

    var body: some View {
        let drag = state.drag?.group == group ? state.drag : nil
        ReorderLayout(dragged: drag?.index, top: drag?.top ?? 0, gap: Metrics.gap, probe: probe) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                let carried = drag?.index == index
                let lifted = carried && drag?.settling == false
                item.content
                    .background(RoundedRectangle(cornerRadius: Metrics.radius).fill(carried ? CF.tile : Color.clear))
                    // DRAG-AFFORDANCE: the reorder grip sits on what can be reordered (Crossfeed's grip): on the
                    // carried tile, and under the pointer, never on a site row.
                    .modifier(GripMark(lifted: lifted))
                    .scaleEffect(lifted && !CF.reducedMotion ? 1.02 : 1)
                    .shadow(color: CF.liftShadow.opacity(lifted ? 1 : 0), radius: lifted ? 12 : 0, y: lifted ? 4 : 0)
                    .animation(CF.settle, value: lifted)
                    .zIndex(carried ? 1 : 0)
                    .gesture(DragGesture(minimumDistance: BlockMotion.slop, coordinateSpace: .named("reorder-" + group))
                        .onChanged { value in move(index, by: value.translation.height) }
                        .onEnded { _ in release() })
                    .contextMenu {
                        Button("Move up") { state.moveTile(group: group, ids: items.map(\.id), index: index, by: -1) }.disabled(index == 0)
                        Button("Move down") { state.moveTile(group: group, ids: items.map(\.id), index: index, by: 1) }.disabled(index == items.count - 1)
                    }
                    .accessibilityAction(named: "Move up") { state.moveTile(group: group, ids: items.map(\.id), index: index, by: -1) }
                    .accessibilityAction(named: "Move down") { state.moveTile(group: group, ids: items.map(\.id), index: index, by: 1) }
            }
        }
        .coordinateSpace(name: "reorder-" + group)
    }

    private func move(_ index: Int, by dy: CGFloat) {
        if state.drag == nil {
            let heights = probe.heights
            guard items.count > 1, heights.count == items.count else { return }
            let start = BlockMotion.tops(order: Array(heights.indices), heights: heights, gap: Metrics.gap)[index]
            state.drag = GroupDrag(group: group, ids: items.map(\.id), index: index, heights: heights, startTop: start, top: start)
        }
        guard var drag = state.drag, drag.group == group, !drag.settling else { return }
        // The group's tiles fold while one is carried (SwitchTile), so the heights change after the first move: the
        // drag follows what is drawn, or the settle would aim at the unfolded places.
        let heights = probe.heights
        if heights.count == drag.heights.count && heights != drag.heights {
            drag.startTop = BlockMotion.tops(order: Array(heights.indices), heights: heights, gap: Metrics.gap)[drag.index]
            drag.heights = heights
        }
        drag.top = drag.startTop + dy
        state.drag = drag
    }

    private func release() {
        guard let drag = state.drag, drag.group == group, !drag.settling else { return }
        let order = Array(drag.ids.indices)
        let nearest = BlockMotion.frame(order: order, dragged: drag.index, top: drag.top, heights: drag.heights, gap: Metrics.gap).nearest
        state.settleDrag(toSlot: nearest, commit: true)
    }
}

/// Crossfeed's grip: a small dotted mark at a tile's top left, on the carried tile and while the pointer is over it.
struct GripMark: ViewModifier {
    let lifted: Bool
    @State private var hovering = false
    func body(content: Content) -> some View {
        content
            .overlay(alignment: .topLeading) {
                Image(systemName: "circle.grid.2x3.fill").font(.system(size: 6)).foregroundStyle(lifted ? CF.ink : CF.faint)
                    .padding(.leading, 3).padding(.top, 8)
                    .opacity(lifted || hovering ? 1 : 0).allowsHitTesting(false).accessibilityHidden(true)
            }
            .onHover { inside in hovering = inside }
    }
}
