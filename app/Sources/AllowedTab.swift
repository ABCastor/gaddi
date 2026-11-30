// Allowed: what agents may do without asking. Every kind is a tile: the six the user decides carry a switch (on: runs
// without asking), the five that always ask carry a lock. A tile opens to its sites, the places where it runs without
// asking even when its switch is off. Turning on and adding a site are staged for the Save bar (STAGED); turning off
// and removing a site apply at once.
import AppKit
import SwiftUI

/// A site as a row inside a tile: the exact address, a menu of what else to do with it, and Remove. The row can be
/// dragged onto another switch's tile or onto Test zones; the menu does the same without a drag.
struct SiteRow: View {
    /// The mark on what can be carried onto a switch or onto Test zones: not a reorder grip.
    static let carrySymbol = "arrow.up.and.down.and.arrow.left.and.right"
    let site: String
    var note: String? = nil
    let removeLabel: String
    var removeEnabled = true
    /// What else this site may become, by menu: (title, action).
    var also: [(String, () -> Void)] = []
    let remove: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            // DRAG-AFFORDANCE: a site row cannot be reordered; it can be carried onto another switch or onto Test
            // zones, and this mark says so (the reorder grip belongs to the kind tiles).
            Image(systemName: SiteRow.carrySymbol).font(.system(size: 9, weight: .medium)).foregroundStyle(CF.faint)
                .frame(width: 12).accessibilityHidden(true)
                .help("Drag onto another switch or onto Test zones")
            // The exact origin, wrapped when long: never cut short, never wider than its tile.
            Words(ApprovalWords.site(site), size: 12).frame(maxWidth: .infinity, alignment: .leading).layoutPriority(1)
            if let note { Flag(text: note, tone: .hand) }
            if !also.isEmpty {
                Menu {
                    ForEach(Array(also.enumerated()), id: \.offset) { _, item in Button(item.0, action: item.1) }
                } label: {
                    Image(systemName: "ellipsis").font(.system(size: 11, weight: .semibold)).foregroundStyle(CF.quiet)
                        .frame(width: 24, height: 22).contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                .accessibilityLabel("More for \(ApprovalWords.site(site))")
                .probe(ProbeTag(role: .button, label: "More for \(ApprovalWords.site(site))"))
            }
            IconButton(symbol: "minus.circle", label: removeLabel, enabled: removeEnabled, action: remove)
        }
        .frame(minHeight: 26)
        .padding(.leading, 2)
        .background(RoundedRectangle(cornerRadius: 5).fill(CF.surface.opacity(0.6)))
        .draggable(GaddiState.dragPrefix + site) {
            Text(ApprovalWords.site(site)).font(CF.face(12, .medium)).padding(.horizontal, 8).frame(height: 24)
                .background(RoundedRectangle(cornerRadius: 6).fill(CF.tile))
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(ApprovalWords.site(site))
        .accessibilityHint("Drag onto another switch or onto Test zones to allow it there too")
    }
}

/// Highlights a tile while a dragged site hovers over it, and hands the drop to the state.
struct DropTarget: ViewModifier {
    let name: String
    let enabled: Bool
    let accept: (String) -> Bool
    @State private var targeted = false

    func body(content: Content) -> some View {
        content
            .overlay(RoundedRectangle(cornerRadius: Metrics.radius).strokeBorder(CF.machine, lineWidth: 2).opacity(targeted ? 1 : 0))
            .dropDestination(for: String.self) { items, _ in
                guard enabled, let first = items.first else { return false }
                return accept(first)
            } isTargeted: { inside in withAnimation(CF.animation) { targeted = enabled && inside } }
            .probe(ProbeTag(role: .drop, label: name, enabled: enabled, drop: accept))
    }
}

extension View {
    func dropTarget(_ name: String, enabled: Bool, accept: @escaping (String) -> Bool) -> some View {
        modifier(DropTarget(name: name, enabled: enabled, accept: accept))
    }
}

/// One of the six switches.
/// DENSITY: in the panel a closed tile shows its name, its switch and its flags; its sentence (with the risk) shows when
/// it is open, and always while its switch is turned on and not saved, so the risk is on screen before Touch ID. In
/// the window the sentence always shows. While a tile of its group is carried, every tile shows closed.
struct SwitchTile: View {
    let entry: KindSwitch
    @ObservedObject var state: GaddiState
    var surface: Surface = .window
    var group = ""

    var body: some View {
        let pendingOn = state.staged.kinds.modes[entry.kind] == "allow"
        let added = state.staged.kinds.added[entry.kind] ?? []
        let carrying = state.drag?.group == group && !group.isEmpty
        let open = state.expanded.contains(entry.kind) && !carrying
        let on = entry.mode == "allow"
        let sentence = surface == .window && !carrying || open || pendingOn
        TileChrome(tint: pendingOn || !added.isEmpty ? CF.machine.opacity(0.45) : nil) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 6) {
                    Button { state.toggleOpen(entry.kind) } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold)).foregroundStyle(CF.faint)
                                .rotationEffect(.degrees(open ? 90 : 0)).frame(width: 10)
                            Text(KindWords.name(entry.kind)).font(CF.face(13.5, .semibold)).foregroundStyle(CF.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(KindWords.name(entry.kind)), \(open ? "hide" : "show") its sites")
                    .probe(ProbeTag(role: .button, label: KindWords.name(entry.kind), font: CF.nsFace(13.5, .semibold),
                                    action: { state.toggleOpen(entry.kind) }))
                    GSwitch(name: KindWords.name(entry.kind), on: on, pending: pendingOn, enabled: state.canStage) { state.setSwitch(entry.kind, on: $0) }
                        .padding(.trailing, -6)
                }
                let asked = KindWords.asked(entry.asked7d)
                if asked != nil || !entry.sites.isEmpty || pendingOn || !added.isEmpty {
                    FlowLayout(spacing: 4, rowSpacing: 4) {
                        if pendingOn || !added.isEmpty { Flag(text: "not saved", tone: .hand) }
                        if !entry.sites.isEmpty { Flag(text: KindWords.sites(entry.sites.count), tone: .machine) }
                        if let asked { Flag(text: asked, tone: .quiet) }
                    }
                    .padding(.leading, 16).padding(.top, -4)
                }
                if sentence { Words(KindWords.line(entry.kind), size: 12, color: CF.quiet).padding(.leading, 16) }
                if open { sites(added: added, on: on || pendingOn, saved: !pendingOn) }
            }
        }
        .dropTarget(KindWords.name(entry.kind), enabled: entry.listed && state.canStage) { state.drop($0, on: .kind(entry.kind)) }
    }

    /// DENSITY: the words over the sites follow the switch: never "even with the switch off" beside a switch that is on.
    static func sitesHeading(on: Bool, empty: Bool, saved: Bool = true) -> String {
        // A switch turned on and not saved yet runs nothing more until Save.
        if on && !saved { return empty ? "Once saved, it runs without asking everywhere." : "Once saved, it runs without asking everywhere. Until then, and if you turn it off, it runs on:" }
        switch (on, empty) {
        case (false, true): return "No sites: with the switch off, it asks everywhere."
        case (false, false): return "Runs without asking on these sites, even with the switch off:"
        case (true, true): return "On, so it runs without asking everywhere. No sites are kept for when it is off."
        case (true, false): return "On, so it runs without asking everywhere. If you turn it off, it still runs on:"
        }
    }

    @ViewBuilder private func sites(added: Set<String>, on: Bool, saved: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Words(Self.sitesHeading(on: on, empty: entry.sites.isEmpty, saved: saved), size: 11.5, color: CF.faint)
            ForEach(entry.sites, id: \.self) { site in
                SiteRow(site: site, note: added.contains(site) ? "not saved" : nil,
                        removeLabel: "Remove \(ApprovalWords.site(site)) from \(KindWords.name(entry.kind))",
                        removeEnabled: entry.listed ? state.canRemove : state.canDecide,
                        also: also(site)) { state.removeSite(site, from: entry) }
            }
            if entry.listed {
                SiteField(placeholder: "Add a site, such as shop.example.com", button: "Add", enabled: state.canStage) { state.addSite($0, to: entry.kind) }
            } else {
                Words(KindWords.sitesNote(entry.kind), size: 11.5, color: CF.faint)
            }
        }
        .padding(.top, 2).padding(.leading, 16)
        .transition(.opacity.combined(with: .offset(y: -4)))
    }

    /// The non-drag way to what a drop does: allow this site for another switch, or make it a test zone.
    private func also(_ site: String) -> [(String, () -> Void)] {
        var items: [(String, () -> Void)] = []
        for other in state.kinds?.switches ?? [] where other.kind != entry.kind && other.listed && !other.sites.contains(site) {
            items.append(("Also allow \(KindWords.short(other.kind)) here", { state.stage(site, on: .kind(other.kind)) }))
        }
        if !state.snapshot.zones.contains(site) { items.append(("Make it a test zone", { state.stage(site, on: .zones) })) }
        return items
    }
}

/// One of the kinds that always ask: a lock, its sentence, and where it is waived anyway.
struct LockTile: View {
    let kind: String
    @ObservedObject var state: GaddiState

    var body: some View {
        let sends = kind == "send" ? state.snapshot.rememberedSends : []
        TileChrome {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 6) {
                    // The lock stands where a switch tile has its chevron: no switch, it always asks.
                    Image(systemName: "lock.fill").font(.system(size: 9)).foregroundStyle(CF.faint)
                        .frame(width: 10, height: 30)
                        .accessibilityLabel("\(KindWords.name(kind)) always asks")
                        .probe(ProbeTag(role: .text, label: "always asks"))
                    Words(KindWords.name(kind), size: 13.5, weight: .semibold).frame(maxWidth: .infinity, alignment: .leading)
                }
                let asked = KindWords.asked(state.kinds?.alwaysAsked[kind] ?? 0)
                let sandboxes = kind == "money" ? state.snapshot.sandbox.count : 0
                let zones = kind == "account" ? state.snapshot.zones.count : 0
                if asked != nil || !sends.isEmpty || sandboxes > 0 || zones > 0 {
                    FlowLayout(spacing: 4, rowSpacing: 4) {
                        if !sends.isEmpty { Flag(text: KindWords.sites(Set(sends.map(\.site)).count), tone: .machine) }
                        if sandboxes > 0 { Flag(text: sandboxes == 1 ? "1 sandbox" : "\(sandboxes) sandboxes", tone: .spare) }
                        if zones > 0 { Flag(text: zones == 1 ? "1 test zone" : "\(zones) test zones", tone: .spare) }
                        if let asked { Flag(text: asked, tone: .quiet) }
                    }
                    .padding(.leading, 16).padding(.top, -4)
                }
                Words(KindWords.line(kind), size: 12, color: CF.quiet).padding(.leading, 16)
                // Remembered sends are this tile's sites; revoking one is signed, as it always was.
                ForEach(sends, id: \.revokeKey) { rule in
                    SiteRow(site: rule.site, note: nil, removeLabel: "Require approval again for \(rule.label.lowercased()) on \(ApprovalWords.site(rule.site))",
                            removeEnabled: state.canDecide) { state.actions.revokeSend(rule) }
                        .overlay(alignment: .trailing) {
                            Words(rule.label, size: 11, color: CF.faint, lines: 1).padding(.trailing, 32).allowsHitTesting(false)
                        }
                        .padding(.leading, 16)
                }
            }
        }
    }
}

extension SendPermission { var revokeKey: String { "\(site)|\(kind)|\(reason)" } }

/// DENSITY: in the panel the five kinds that always ask fold into one tile that names them with their locks and
/// flags; it opens to the five tiles with their sentences.
struct AlwaysAsksTile: View {
    @ObservedObject var state: GaddiState
    static let id = "always"

    var body: some View {
        let open = state.expanded.contains(Self.id)
        TileChrome {
            VStack(alignment: .leading, spacing: 5) {
                Button { state.toggleOpen(Self.id) } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold)).foregroundStyle(CF.faint)
                            .rotationEffect(.degrees(open ? 90 : 0)).frame(width: 10)
                        Text(open ? "Hide what each covers" : "What each covers").font(CF.face(12, .semibold)).foregroundStyle(CF.quiet)
                        Spacer(minLength: 4)
                    }
                    .frame(minHeight: 22)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(open ? "Hide what each kind that always asks covers" : "Show what each kind that always asks covers")
                .probe(ProbeTag(role: .button, label: open ? "Hide what each covers" : "What each covers", action: { state.toggleOpen(Self.id) }))
                if !open {
                    ForEach(state.ordered("always", KindWords.alwaysAsk), id: \.self) { kind in
                        HStack(alignment: .center, spacing: 6) {
                            Image(systemName: "lock.fill").font(.system(size: 8)).foregroundStyle(CF.faint).frame(width: 10)
                                .accessibilityHidden(true)
                            Words(KindWords.name(kind), size: 12.5, weight: .medium, lines: 1)
                            Spacer(minLength: 4)
                            LockFlags(kind: kind, state: state)
                        }
                        // The lock stands in the chevron's column and the name on the kind names' edge.
                        .frame(minHeight: 20)
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("\(KindWords.name(kind)) always asks")
                    }
                }
            }
        }
    }
}

/// The flags beside a kind that always asks: where it is waived anyway, and how often it asked.
struct LockFlags: View {
    let kind: String
    @ObservedObject var state: GaddiState
    var body: some View {
        let sends = kind == "send" ? state.snapshot.rememberedSends : []
        let asked = KindWords.asked(state.kinds?.alwaysAsked[kind] ?? 0)
        let sandboxes = kind == "money" ? state.snapshot.sandbox.count : 0
        let zones = kind == "account" ? state.snapshot.zones.count : 0
        HStack(spacing: 4) {
            if !sends.isEmpty { Flag(text: KindWords.sites(Set(sends.map(\.site)).count), tone: .machine) }
            if sandboxes > 0 { Flag(text: sandboxes == 1 ? "1 sandbox" : "\(sandboxes) sandboxes", tone: .spare) }
            if zones > 0 { Flag(text: zones == 1 ? "1 test zone" : "\(zones) test zones", tone: .spare) }
            if let asked { Flag(text: asked, tone: .quiet) }
        }
    }
}

struct AllowedTab: View {
    @ObservedObject var state: GaddiState
    var surface: Surface = .window

    private func group(_ id: String, title: String, kinds: [String]) -> some View {
        // COUNTS: the group counts what is saved; what is staged is counted beside it as not saved.
        let saved = state.kinds?.switches ?? []
        let switches = state.draft?.switches ?? []
        let entries = state.ordered(id, kinds).compactMap { kind in switches.first { $0.kind == kind } }
        let running = saved.filter { kinds.contains($0.kind) && $0.mode == "allow" }.count
        let pending = Staging.changes(state.staged).filter {
            switch $0 { case .on(let kind), .site(let kind, _): return kinds.contains(kind); default: return false }
        }.count
        return VStack(alignment: .leading, spacing: 0) {
            SectionTitle(text: title, trailing: "\(running) of \(entries.count) run without asking", note: pending == 0 ? nil : "\(pending) not saved")
            ReorderStack(group: id, items: entries.map { entry in
                ReorderItem(id: entry.kind, name: KindWords.name(entry.kind),
                            content: AnyView(SwitchTile(entry: entry, state: state, surface: surface, group: id)))
            }, state: state)
        }
    }

    var body: some View {
        if state.kinds == nil {
            Words(state.connected ? "This Gaddi does not report its switches yet." : "The switches appear once Gaddi is connected.",
                  size: 13, color: CF.quiet).padding(.horizontal, 8).padding(.vertical, 14)
        } else {
            VStack(alignment: .leading, spacing: 0) {
                group("everyday", title: "Everyday", kinds: KindWords.everyday)
                group("seen", title: "Seen by others", kinds: KindWords.seenByOthers)
                if surface == .panel {
                    SectionTitle(text: "Always asks", trailing: "no switch")
                    AlwaysAsksTile(state: state)
                    if state.expanded.contains(AlwaysAsksTile.id) { always.padding(.top, Metrics.gap) }
                } else {
                    SectionTitle(text: "Always asks", trailing: "no switch")
                    always
                }
            }
        }
    }

    private var always: some View {
        ReorderStack(group: "always", items: state.ordered("always", KindWords.alwaysAsk).map { kind in
            ReorderItem(id: kind, name: KindWords.name(kind), content: AnyView(LockTile(kind: kind, state: state)))
        }, state: state)
    }
}
