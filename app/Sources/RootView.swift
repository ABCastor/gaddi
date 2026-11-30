// The one view tree both surfaces host: the tab strip (after CodexBar's provider switcher, MIT, Copyright (c) 2026
// Peter Steinberger, as restyled in Crossfeed), a header line, the tab's tiles on the sunk ground, the Save bar while
// anything is staged, and in the menu bar panel the footer rows. The window uses its width: two columns of tiles.
import AppKit
import SwiftUI

struct TabButton: View {
    let tab: GaddiTab
    let selected: Bool
    var count: Int? = nil
    /// The 2 pt mark under the tab: how much of it runs without asking, or that something waits.
    var tick: (fraction: Double, tone: Flag.Tone)? = nil
    let action: () -> Void
    @State private var hovering = false

    private var badge: some View {
        Text("\(count ?? 0)").font(CF.face(9.5, .semibold)).monospacedDigit().foregroundStyle(CF.onWarm)
            .padding(.horizontal, 4).frame(minWidth: 15, minHeight: 15)
            .background(Capsule().fill(CF.human)).offset(x: 12, y: -5)
    }
    private var tickColor: Color {
        guard let tick else { return .clear }
        return tick.tone == .hand ? CF.human : tick.tone == .spare ? CF.between : CF.machine
    }
    private var tickBar: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(CF.rule)
                if let tick, tick.fraction > 0 {
                    Capsule().fill(tickColor).frame(width: max(2, geo.size.width * min(1, tick.fraction)))
                }
            }
        }
        .frame(height: 2).padding(.horizontal, 10).padding(.bottom, 3).opacity(tick == nil ? 0 : 1)
    }
    private var face: some View {
        VStack(spacing: 3) {
            ZStack(alignment: .topTrailing) {
                Image(systemName: tab.symbol).font(.system(size: 15)).frame(height: 17)
                if (count ?? 0) > 0 { badge }
            }
            Text(tab.title).font(CF.face(10.5, selected ? .semibold : .medium)).lineLimit(1).fixedSize()
        }
        .foregroundStyle(selected ? CF.machineText : CF.ink)
        .padding(.horizontal, 10).padding(.top, 6).frame(minWidth: 64).frame(height: 44, alignment: .top)
    }
    private var label: String {
        guard let count, count > 0 else { return tab.title }
        return "\(tab.title), \(count) waiting"
    }

    var body: some View {
        Button(action: action) {
            face
                .background(RoundedRectangle(cornerRadius: 6).fill(selected ? CF.tile : (hovering ? CF.hover : Color.clear)))
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(selected ? CF.tileEdge : Color.clear, lineWidth: 0.5))
                .overlay(alignment: .bottom) { tickBar }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .accessibilityLabel(label)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .probe(ProbeTag(role: .button, label: tab.title, on: selected, action: action))
    }
}

struct TabStrip: View {
    @ObservedObject var state: GaddiState
    var surface: Surface = .panel
    var wide = false
    var body: some View {
        let waiting = state.snapshot.approvals.count
        let switches = state.kinds?.switches ?? []
        let allowed = switches.filter { $0.mode == "allow" }.count
        HStack(spacing: 0) {
            ForEach(Array(GaddiTab.allCases.enumerated()), id: \.element) { index, tab in
                if index > 0 { Spacer(minLength: 0) }
                TabButton(tab: tab, selected: state.tab(surface) == tab, count: tab == .now ? waiting : nil,
                          tick: tab == .now ? (waiting > 0 ? 1 : 0, .hand)
                              : tab == .allowed ? (switches.isEmpty ? 0 : Double(allowed) / Double(switches.count), .machine)
                              : tab == .sites ? (state.snapshot.zones.isEmpty ? 0 : 1, .spare) : nil) { state.choose(tab, on: surface) }
            }
        }
        .frame(maxWidth: wide ? 460 : .infinity)
        .padding(.horizontal, 8).padding(.top, 8)
        .frame(maxWidth: .infinity)
        .frame(height: 58, alignment: .top)
    }
}

/// The tab's one-line summary, and in the panel the button that opens the window.
struct HeaderLine: View {
    @ObservedObject var state: GaddiState
    let surface: Surface

    private var summary: (text: String, tone: Flag.Tone) {
        switch state.tab(surface) {
        case .now:
            let count = state.snapshot.approvals.count
            return count == 0 ? ("Nothing is waiting", .quiet) : (count == 1 ? "1 request is waiting for you" : "\(count) requests are waiting for you", .hand)
        case .allowed:
            let switches = state.kinds?.switches ?? []
            let on = switches.filter { $0.mode == "allow" }.count
            // With the "not saved" flag beside it, the line keeps to the saved count.
            return (state.staged.isEmpty ? "\(on) of \(switches.count) run without asking · \(KindWords.alwaysAsk.count) always ask"
                    : "\(on) of \(switches.count) run without asking", .machine)
        case .sites:
            // COUNTS: saved state only; what is staged is the "not saved" flag beside it.
            let zones = state.snapshot.zones.count, sites = SiteAllowance.all(state).filter { $0.items.contains { !$0.pending } }.count
            return ("\(zones == 1 ? "1 test zone" : "\(zones) test zones") · \(sites == 1 ? "1 site" : "\(sites) sites")", .spare)
        case .more:
            return (state.snapshot.remote.enabled ? "Approving from your phone is on" : "Approving from your phone is off", .quiet)
        }
    }

    var body: some View {
        let summary = summary
        HStack(alignment: .center, spacing: 6) {
            if summary.tone == .hand { Triangle().fill(CF.human).frame(width: 8, height: 7).accessibilityHidden(true) }
            else { Circle().fill(summary.tone == .machine ? CF.machine : summary.tone == .spare ? CF.between : CF.faint).frame(width: 6, height: 6).accessibilityHidden(true) }
            Words(summary.text, size: 12.5, weight: .semibold, color: summary.tone == .hand ? CF.humanText : CF.ink, lines: 1, figures: true)
            if [.allowed, .sites].contains(state.tab(surface)) && !state.staged.isEmpty {
                Flag(text: "\(state.staged.count) not saved", tone: .hand)
            }
            Spacer(minLength: 4)
            if surface == .panel { IconButton(symbol: "macwindow", label: "Open Gaddi in a window", action: state.actions.openWindow) }
        }
        .padding(.leading, 16).padding(.trailing, 10).padding(.top, 6).padding(.bottom, 6)
    }
}

/// STAGED: one bar for everything turned on and not saved. One Touch ID saves all of it.
/// STAGED-WORDS: the bar lists every staged change in the words the Touch ID sheet uses, from the same Staged value
/// Save signs; past three the list folds, and Save opens it before the sheet counts what it does not name.
struct SaveBar: View {
    @ObservedObject var state: GaddiState
    /// How many changes the bar shows at their own height before the list scrolls.
    static let unscrolled = 5
    var body: some View {
        let changes = Staging.changes(state.staged)
        let count = changes.count
        let folds = count > Staging.promptNames
        let shown = folds && !state.saveListOpen ? Array(changes.prefix(Staging.promptNames)) : changes
        VStack(alignment: .leading, spacing: 6) {
            if let error = state.saveError { Words(error, size: 11.5, weight: .medium, color: CF.humanText) }
            HStack(spacing: 6) {
                Words(count == 1 ? "1 change" : "\(count) changes", size: 12.5, weight: .semibold, lines: 1, figures: true)
                    .accessibilityLabel(count == 1 ? "1 change, not saved" : "\(count) changes, not saved")
                Spacer(minLength: 4)
                GButton("Discard", style: .plain, enabled: !state.busy) { state.discard() }
                GButton("Save with Touch ID", style: .filled, symbol: "touchid", enabled: state.canSave, action: state.actions.save)
            }
            // A reading measure: in a wide window the list keeps to about 90 characters a line.
            VStack(alignment: .leading, spacing: 3) {
                let list = VStack(alignment: .leading, spacing: 3) {
                    ForEach(Array(shown.enumerated()), id: \.offset) { _, change in
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Circle().fill(CF.human).frame(width: 4, height: 4).offset(y: -2).accessibilityHidden(true)
                            Words(change.words, size: 11.5)
                        }
                    }
                }
                // STAGED-WORDS: a long list scrolls inside the bar, so every change stays reachable and the buttons
                // stay on screen however small the window is.
                if shown.count > Self.unscrolled { ScrollView(.vertical) { list.frame(maxWidth: .infinity, alignment: .leading) }.frame(height: 150) } else { list }
                if folds {
                    GButton(state.saveListOpen ? "Show fewer" : "Show all \(count)", style: .quiet) {
                        withAnimation(CF.animation) { state.saveListOpen.toggle() }
                    }
                    .padding(.leading, -6)
                }
            }
            .frame(maxWidth: 620, alignment: .leading)
            if state.tightening > 0 { Words("Saving waits until your last removal has reached Gaddi.", size: 11, color: CF.quiet) }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(CF.tile)
        .overlay(alignment: .top) { Rectangle().fill(CF.rule).frame(height: 1) }
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }
}

struct GaddiView: View {
    @ObservedObject var state: GaddiState
    let surface: Surface
    /// The panel's fixed height (the content scrolls inside); nil lays everything out at its own height (renders).
    var height: CGFloat? = nil
    /// A window drawn offscreen at this width; nil in the live window, which follows its own size.
    var width: CGFloat? = nil

    var body: some View {
        Group {
            if surface == .window && width == nil {
                GeometryReader { geo in column(wide: geo.size.width >= Metrics.wide, scrolls: true) }
            } else {
                column(wide: surface == .window && (width ?? 0) >= Metrics.wide, scrolls: height != nil)
                    .frame(width: surface == .panel ? Metrics.panelWidth : width, height: height, alignment: .top)
            }
        }
        .background(CF.sunk)
        .foregroundStyle(CF.ink)
    }

    @ViewBuilder func column(wide: Bool, scrolls: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            TabStrip(state: state, surface: surface, wide: wide)
            HeaderLine(state: state, surface: surface)
            let body = content(wide: wide)
                .padding(.horizontal, wide ? 16 : Metrics.edge).padding(.bottom, 12)
                .frame(maxWidth: wide ? 1120 : .infinity, alignment: .topLeading)
                .frame(maxWidth: .infinity, alignment: .top)
            if scrolls {
                ScrollView(.vertical, showsIndicators: surface == .window) { body }.frame(maxHeight: .infinity)
            } else {
                body
            }
            if !state.staged.isEmpty { SaveBar(state: state) }
            else if let error = state.saveError {
                Words(error, size: 11.5, weight: .medium, color: CF.humanText).padding(.horizontal, 16).padding(.vertical, 6)
            }
            if surface == .panel {
                VStack(alignment: .leading, spacing: 0) {
                    ActionRow(symbol: "macwindow", title: "Open Gaddi window", action: state.actions.openWindow)
                    ActionRow(symbol: nil, title: "Quit Gaddi", shortcut: "⌘Q", action: state.actions.quit)
                }
                .padding(.top, 4).padding(.bottom, 6)
            }
        }
        .animation(CF.animation, value: state.staged.isEmpty)
    }

    @ViewBuilder func content(wide: Bool) -> some View {
        VStack(alignment: .leading, spacing: Metrics.gap) {
            if let trouble = state.trouble { StateLine(text: trouble) }
            if let error = state.errorText { StateLine(text: error) }
            ZStack(alignment: .topLeading) {
                switch state.tab(surface) {
                case .now: NowTab(state: state, wide: wide).id(GaddiTab.now).transition(Self.page)
                case .allowed:
                    if wide {
                        HStack(alignment: .top, spacing: 12) {
                            AllowedTab(state: state, surface: surface).frame(maxWidth: .infinity, alignment: .topLeading)
                            SitesTab(state: state).frame(maxWidth: .infinity, alignment: .topLeading)
                        }
                        .id(GaddiTab.allowed).transition(Self.page)
                    } else {
                        AllowedTab(state: state, surface: surface).id(GaddiTab.allowed).transition(Self.page)
                    }
                case .sites: SitesTab(state: state, wide: wide).id(GaddiTab.sites).transition(Self.page)
                case .more: MoreTab(state: state, wide: wide).id(GaddiTab.more).transition(Self.page)
                }
            }
        }
    }

    static let page = AnyTransition.asymmetric(insertion: .opacity.combined(with: .offset(y: 5)), removal: .opacity)
}
