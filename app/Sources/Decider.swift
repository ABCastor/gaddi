// DECISION-REREAD: a card's decision after Touch ID.
import Foundation

/// One decision on a card, after its Touch ID: moved here unchanged from AppController.decide so tests/app/views.swift
/// drives the shipped code (the app passes the broker and the Touch ID key, the check a fake list and a software key).
struct Decider {
    let call: KindsSave.Call
    func decide(_ approval: Approval, verb: String, remember: Bool, sign: (String) throws -> Data) throws {
        let list = try call("approvals.list", [:])
        let current = (list["pending"] as? [JSONObject] ?? [])
            .filter { $0["status"] as? String == "pending" }.compactMap(Approval.init).first { $0.id == approval.id }
        // DECISION-REREAD: the facts approved on screen must still be pending and unchanged after
        // authentication. No new action may inherit a prompt for an earlier one.
        guard let current, !current.expired, current == approval else { throw AppError("This approval has expired, changed or already been resolved") }
        let ts = Int64(Date().timeIntervalSince1970 * 1000)
        let message = try current.signingMessage(verb: verb, timestamp: ts, remember: remember)
        let signature = try sign(message)
        _ = try call("approval.\(verb)", ["id": approval.id, "remember": remember,
            "proof": ["ts": ts, "sig": signature.base64EncodedString()]])
    }
}
