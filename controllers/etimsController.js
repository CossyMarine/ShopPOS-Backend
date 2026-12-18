import mongoose from "mongoose";
import Receipt from "../models/Receipt.js";
import { runEtimsBatch, submitOne } from "../utils/etimsWorker.js";
import { badRequest } from "../utils/AppError.js";

const SOLD = ["paid", "credit"];
const SALE_SEL = "billId paidAt totalDue status etims.status etims.attempts etims.nextAttemptAt etims.lastError etims.invoiceNo";

export const getEtimsStatus = async (req, res, next) => {
  try {
    const d = process.env.ETIMS_GO_LIVE;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d || "") || (process.env.ETIMS_PROVIDER || "none") === "none") {
      return res.json({ configured: false });
    }
    const live = new Date(`${d}T00:00:00+03:00`);
    const b = req.query.branch;
    if (b && !mongoose.isValidObjectId(b)) throw badRequest("Invalid branch id");
    const scope = { paidAt: { $gte: live }, ...(b ? { branch: new mongoose.Types.ObjectId(b) } : {}) };

    const [counts, failedSales, failedCredit, changed] = await Promise.all([
      Receipt.aggregate([
        { $match: { ...scope, status: { $in: SOLD } } },
        { $group: { _id: { $ifNull: ["$etims.status", "pending"] }, n: { $sum: 1 } } },
      ]),
      Receipt.find({ ...scope, status: { $in: SOLD }, $or: [{ "etims.status": { $in: ["failed", "rejected"] } }, { "etims.status": "pending", "etims.attempts": { $gt: 0 } }] })
        .select(SALE_SEL).sort({ paidAt: -1 }).limit(50).lean(),
      Receipt.find({ ...scope, status: "voided", "etims.creditNote.status": { $in: ["pending", "failed", "rejected"] }, "etims.creditNote.attempts": { $gt: 0 } })
        .select("billId paidAt etims.creditNote").limit(50).lean(),
      // Total changed after it was sent (e.g. a partial void): needs a manual credit note
      Receipt.find({ ...scope, status: { $in: SOLD }, "etims.status": "sent", $expr: { $ne: ["$totalDue", "$etims.sentTotal"] } })
        .select("billId paidAt totalDue etims.sentTotal etims.invoiceNo").limit(50).lean(),
    ]);

    res.json({
      configured: true, goLive: d, provider: process.env.ETIMS_PROVIDER,
      counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
      attention: [
        ...failedSales.map((r) => ({ kind: "sale", id: r._id, billId: r.billId, date: r.paidAt, status: r.etims?.status, attempts: r.etims?.attempts || 0, error: r.etims?.lastError })),
        ...failedCredit.map((r) => ({ kind: "credit_note", id: r._id, billId: r.billId, date: r.paidAt, status: r.etims.creditNote.status, attempts: r.etims.creditNote.attempts, error: r.etims.creditNote.lastError })),
        ...changed.map((r) => ({ kind: "changed", id: r._id, billId: r.billId, date: r.paidAt, status: "needs credit note", error: `Sent as ${r.etims.sentTotal}, now ${r.totalDue}. Issue a credit note with your provider.` })),
      ],
    });
  } catch (e) { next(e); }
};

export const retryEtims = async (req, res, next) => {
  try {
    const kind = req.body?.kind === "credit_note" ? "etims.creditNote" : "etims";
    const r = await Receipt.updateOne(
      { _id: req.params.id, [`${kind}.status`]: { $in: ["pending", "failed", "rejected"] } },
      { $set: { [`${kind}.status`]: "pending", [`${kind}.attempts`]: 0, [`${kind}.nextAttemptAt`]: null, [`${kind}.lastError`]: null, "etims.lockedUntil": null } }
    );
    if (!r.matchedCount) throw badRequest("Nothing to retry for this receipt");
    res.json({ ok: true });
  } catch (e) { next(e); }
};

export const runNow = async (req, res, next) => {
  try { res.json(await runEtimsBatch(20)); } catch (e) { next(e); }
};

// Called by the cashier screen right after payment, before printing.
export const submitNow = async (req, res, next) => {
  try {
    const r = await Receipt.findById(req.params.id).select("branch");
    if (!r) throw badRequest("Receipt not found");
    if (!req.user.isAdmin && String(r.branch) !== String(req.user.branch)) {
      return res.status(403).json({ message: "Not your branch" });
    }
    res.json({ etims: (await submitOne(r._id))?.etims || null });
  } catch (e) { next(e); }
};
