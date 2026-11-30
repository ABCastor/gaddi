// Sites: the same authority seen by place. Test zones first (each with its sandbox switch), then every site that has
// any allowance, a flag per kind allowed there. Making a zone or a sandbox is staged for the Save bar (STAGED);
// removing a zone, ending a sandbox and removing a flag apply at once.
import AppKit
import SwiftUI

/// A flag with its own Remove: one allowance on one site.
struct RemovableFlag: View {
    let text: String
    var tone: Flag.Tone = .machine
    let label: String
    var enabled = true
    let remove: () -> Void
    var body: some View {
        HStack(spacing: 2) {
            Flag(text: text, tone: tone)
            IconButton(symbol: "xmark", label: label, enabled: enabled, action: remove).frame(width: 20)
        }
    }
}

/// Every place with an allowance, and what is allowed there.
struct SiteAllowance: Identifiable, Equatable {
    struct Item: Equatable { let text: String; let kind: String; let send: SendPermission?; let pending: Bool }
    let site: String
    var items: [Item]
    var id: String { site }

    static func all(_ state: GaddiState) -> [SiteAllowance] {
        var bySite: [String: [Item]] = [:]
        for entry in state.draft?.switches ?? [] {
            let added = state.staged.kinds.added[entry.kind] ?? []
            for site in entry.sites { bySite[site, default: []].append(Item(text: KindWords.short(entry.kind), kind: entry.kind, send: nil, pending: added.contains(site))) }
        }
        for rule in state.snapshot.rememberedSends {
            bySite[rule.site, default: []].append(Item(text: rule.label.lowercased(), kind: "send", send: rule, pending: false))
        }
        // SITES-ALL: every allowance is listed, also on a site that is a test zone: a script or checkout entry there
        // outlives the zone, so it must be visible and removable here.
        return bySite.keys.sorted { ApprovalWords.site($0) < ApprovalWords.site($1) }
            .map { SiteAllowance(site: $0, items: bySite[$0]!) }
    }
}

struct ZoneTile: View {
    let site: String
    let saved: Bool
    @ObservedObject var state: GaddiState

    var body: some View {
        let boxed = state.snapshot.sandbox.contains(site) || state.staged.sandboxes.contains(site)
        let boxPending = state.staged.sandboxes.contains(site)
        TileChrome(tint: saved && !boxPending ? nil : CF.between.opacity(0.6)) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .top, spacing: 6) {
                    FlowLayout(spacing: 4, rowSpacing: 4) {
                        Words(ApprovalWords.site(site), size: 13.5, weight: .semibold, lines: 1).frame(height: 20).padding(.trailing, 2)
                        Flag(text: "test zone", tone: .spare).frame(height: 20)
                        if boxed { Flag(text: "sandbox", tone: .hand).frame(height: 20) }
                        if !saved || boxPending { Flag(text: "not saved", tone: .hand).frame(height: 20) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    IconButton(symbol: "minus.circle", label: "Remove the test zone \(ApprovalWords.site(site))", enabled: state.canRemove) { state.removeZone(site) }
                }
                HStack(spacing: 6) {
                    Words("Payments and messages too", size: 12, color: boxed ? CF.ink : CF.quiet).frame(maxWidth: .infinity, alignment: .leading)
                    GSwitch(name: "Payments and messages too on \(ApprovalWords.site(site))", on: boxed, pending: boxPending,
                            enabled: boxed ? state.canRemove : state.canStage) { state.setSandbox(site, on: $0) }
                        .padding(.trailing, -6)
                }
            }
        }
    }
}

struct SiteTile: View {
    let allowance: SiteAllowance
    @ObservedObject var state: GaddiState

    var body: some View {
        TileChrome(vertical: 8) {
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: SiteRow.carrySymbol).font(.system(size: 9, weight: .medium)).foregroundStyle(CF.faint)
                    .frame(width: 12, height: 20).accessibilityHidden(true)
                    .help("Drag onto Test zones, or onto a switch in Allowed")
                FlowLayout(spacing: 4, rowSpacing: 4) {
                    Words(ApprovalWords.site(allowance.site), size: 13, weight: .semibold, lines: 1).frame(height: 20).padding(.trailing, 4)
                    if state.snapshot.zones.contains(allowance.site) { Flag(text: "test zone", tone: .spare).frame(height: 20) }
                    ForEach(Array(allowance.items.enumerated()), id: \.offset) { _, item in
                        RemovableFlag(text: item.pending ? "\(item.text) · not saved" : item.text, tone: item.pending ? .hand : .machine,
                                      label: "Remove \(item.text) on \(ApprovalWords.site(allowance.site))",
                                      enabled: item.send != nil || ["upload", "signin"].contains(item.kind) ? state.canDecide : state.canRemove) {
                            remove(item)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Menu {
                    ForEach((state.kinds?.switches ?? []).filter { $0.listed && !$0.sites.contains(allowance.site) && !(state.staged.kinds.added[$0.kind]?.contains(allowance.site) ?? false) }, id: \.kind) { entry in
                        Button("Allow \(KindWords.short(entry.kind)) here") { state.stage(allowance.site, on: .kind(entry.kind)) }
                    }
                    Button("Make it a test zone") { state.stage(allowance.site, on: .zones) }
                } label: {
                    Image(systemName: "plus.circle").font(.system(size: 11, weight: .medium)).foregroundStyle(CF.quiet)
                        .frame(width: 24, height: 20).contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                // The borderless menu draws its label about 2 pt above the row's first line: centred on the site name.
                .offset(y: 2)
                .accessibilityLabel("Allow more on \(ApprovalWords.site(allowance.site))")
                .probe(ProbeTag(role: .button, label: "Allow more on \(ApprovalWords.site(allowance.site))"))
            }
        }
        .draggable(GaddiState.dragPrefix + allowance.site) {
            Text(ApprovalWords.site(allowance.site)).font(CF.face(12, .medium)).padding(.horizontal, 8).frame(height: 24)
                .background(RoundedRectangle(cornerRadius: 6).fill(CF.tile))
        }
        .accessibilityHint("Drag onto Test zones, or onto a switch in Allowed")
    }

    private func remove(_ item: SiteAllowance.Item) {
        if let send = item.send { state.actions.revokeSend(send); return }
        guard let entry = state.kinds?.switches.first(where: { $0.kind == item.kind }) else { return }
        state.removeSite(allowance.site, from: entry)
    }
}

/// Left to right, wrapping (Crossfeed's Flow).
struct FlowLayout: Layout {
    var spacing: CGFloat
    var rowSpacing: CGFloat
    private func place(_ width: CGFloat, _ subviews: Subviews) -> (points: [CGPoint], size: CGSize) {
        var points: [CGPoint] = [], x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > width { x = 0; y += row + rowSpacing; row = 0 }
            points.append(CGPoint(x: x, y: y))
            x += size.width + spacing; row = max(row, size.height); widest = max(widest, x - spacing)
        }
        return (points, CGSize(width: widest, height: y + row))
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        // An unbounded or unknown width asks for the ideal: the flags laid out at the panel's width.
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil }
        let laid = place(width ?? Metrics.panelWidth - 2 * Metrics.edge, subviews)
        return CGSize(width: width ?? laid.size.width, height: laid.size.height)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let laid = place(bounds.width, subviews)
        for (view, point) in zip(subviews, laid.points) {
            view.place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y), proposal: .unspecified)
        }
    }
}

struct SitesTab: View {
    @ObservedObject var state: GaddiState
    var wide = false

    private var zones: some View {
        let saved = state.snapshot.zones
        let all = saved + state.staged.zones.filter { !saved.contains($0) }
        return VStack(alignment: .leading, spacing: Metrics.gap) {
            let pending = all.count - saved.count + state.staged.sandboxes.count
            SectionTitle(text: "Test zones", trailing: saved.isEmpty ? nil : (saved.count == 1 ? "1 zone" : "\(saved.count) zones"),
                         note: pending == 0 ? nil : "\(pending) not saved")
            VStack(alignment: .leading, spacing: Metrics.gap) {
                Words(all.isEmpty
                      ? "Make a site you only use for testing a test zone: agents sign in, upload, post, delete and change account or security settings there without asking. Payments and sending messages still ask."
                      : "Agents sign in, upload, post, delete and change account or security settings here without asking, until you remove the zone. Payments and messages still ask. A zone covers whichever account is signed in, so use it only for test accounts.",
                      size: 12, color: CF.quiet)
                    .padding(.horizontal, 4)
                ForEach(all, id: \.self) { site in
                    ZoneTile(site: site, saved: saved.contains(site), state: state)
                }
                if !state.snapshot.sandbox.isEmpty || !state.staged.sandboxes.isEmpty {
                    Words("On a sandbox, agents also pay, buy, order, transfer and send messages without asking, and Stripe test checkouts run too. Every page of a sandbox shows a red band. Use it only for sites with test data and test payment keys.",
                          size: 12, weight: .medium, color: CF.humanText)
                        .padding(.horizontal, 4)
                }
                SiteField(placeholder: "Add a test zone, such as staging.example.com", button: "Add", enabled: state.canStage) { state.addZone($0) }
            }
            .padding(6)
            .background(RoundedRectangle(cornerRadius: Metrics.radius + 2).fill(CF.betweenWash.opacity(0.5)))
            .dropTarget("Test zones", enabled: state.canStage) { state.drop($0, on: .zones) }
        }
    }

    private var sites: some View {
        let allowances = SiteAllowance.all(state)
        return VStack(alignment: .leading, spacing: Metrics.gap) {
            let saved = allowances.filter { $0.items.contains { !$0.pending } }.count
            let pending = allowances.reduce(0) { $0 + $1.items.filter(\.pending).count }
            SectionTitle(text: "Sites", trailing: saved == 0 ? nil : (saved == 1 ? "1 site" : "\(saved) sites"),
                         note: pending == 0 ? nil : "\(pending) not saved")
            if allowances.isEmpty {
                Words("No site has an allowance of its own. Add one from a switch in Allowed, or from a card’s Always allow.", size: 12, color: CF.quiet)
                    .padding(.horizontal, 4)
            }
            ForEach(allowances) { allowance in SiteTile(allowance: allowance, state: state) }
        }
    }

    var body: some View {
        if wide {
            HStack(alignment: .top, spacing: 12) {
                zones.frame(maxWidth: .infinity, alignment: .topLeading)
                sites.frame(maxWidth: .infinity, alignment: .topLeading)
            }
        } else {
            VStack(alignment: .leading, spacing: Metrics.gap) { zones; sites }
        }
    }
}
