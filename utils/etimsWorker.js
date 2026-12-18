import Receipt from "../models/Receipt.js";
import { loadVersions, cfgAt, keDate } from "./tax.js";
import { getAdapter } from "./etims/index.js";
import { buildSalePayload, buildCreditNotePayload } from "./etims/payload.js";

const SOLD = ["paid", "credit"];
const MAX_ATTEMPTS = 10;
const LOCK_MS = 2 * 60 * 1000;
const backoff = (n) => Math.min(60_000 * 2 ** Math.min(n, 10), 6 * 3600_000);
let running = false;

const goLive = () => {
  const d = process.env.ETIMS_GO_LIVE;
  return /^\d{4}-\d{2}-\d{2}$/.test(d || "") ? new Date(`${d}T00:00:00+03:00`) : null;
};
const due = (path) => ({ $or: [{ [path]: null }, { [path]: { $lte: new Date() } }] });

// Atomically take one receipt, so two server instances never send the same one.
const claim = (...conds) => {
  const now = new Date();
  return Receipt.findOneAndUpdate(
    { $and: [...conds, { $or: [{ "etims.lockedUntil": null }, { "etims.lockedUntil": { $lt: now } }] }] },
    { $set: { "etims.lockedUntil": new Date(now.getTime() + LOCK_MS) } },
    { sort: { paidAt: 1 }, new: true }
  );
};

const saleConds = (live) => [
  { status: { $in: SOLD }, paidAt: { $gte: live }, "etims.status": { $in: [null, "pending"] } },
  due("etims.nextAttemptAt"),
];
const creditConds = (live) => [
  { status: "voided", paidAt: { $gte: live }, "etims.status": "sent", "etims.creditNote.status": { $in: [null, "pending"] } },
  due("etims.creditNote.nextAttemptAt"),
];

const failure = (prefix, attempts, err) => {
  const n = attempts + 1;
  return {
    [`${prefix}.status`]: err.retryable === false ? "rejected" : n >= MAX_ATTEMPTS ? "failed" : "pending",
    [`${prefix}.attempts`]: n,
    [`${prefix}.nextAttemptAt`]: new Date(Date.now() + backoff(n)),
    [`${prefix}.lastError`]: String(err.message || err).slice(0, 500),
    "etims.lockedUntil": null,
  };
};

async function sendSale(r, adapter, versions) {
  try {
    const cfg = cfgAt(versions, keDate(r.paidAt));
    if (!cfg.kraPin) throw Object.assign(new Error("Business KRA PIN is not set (Tax > Settings)"), { retryable: true });
    const payload = buildSalePayload(r, cfg);
    const res = await adapter.submitSale(payload);
    await Receipt.updateOne({ _id: r._id }, { $set: {
      "etims.status": "sent", "etims.invoiceNo": res.invoiceNo, "etims.cuSerial": res.cuSerial || null,
      "etims.signature": res.signature || null, "etims.qrUrl": res.qrUrl || null,
      "etims.providerRef": res.providerRef || null, "etims.sentAt": new Date(),
      "etims.sentTotal": payload.totals.total, "etims.nextAttemptAt": null, "etims.lastError": null, "etims.lockedUntil": null,
    }, $inc: { "etims.attempts": 1 } });
    return true;
  } catch (err) {
    await Receipt.updateOne({ _id: r._id }, { $set: failure("etims", r.etims?.attempts || 0, err) });
    return false;
  }
}

async function sendCreditNote(r, adapter, versions) {
  try {
    const cfg = cfgAt(versions, keDate(r.paidAt));
    const res = await adapter.submitCreditNote(buildCreditNotePayload(r, cfg));
    await Receipt.updateOne({ _id: r._id }, { $set: {
      "etims.creditNote.status": "sent", "etims.creditNote.invoiceNo": res.invoiceNo,
      "etims.creditNote.sentAt": new Date(), "etims.creditNote.nextAttemptAt": null,
      "etims.creditNote.lastError": null, "etims.lockedUntil": null,
    }, $inc: { "etims.creditNote.attempts": 1 } });
    return true;
  } catch (err) {
    await Receipt.updateOne({ _id: r._id }, { $set: failure("etims.creditNote", r.etims?.creditNote?.attempts || 0, err) });
    return false;
  }
}

export async function runEtimsBatch(max = 50) {
  if (running) return { skipped: "busy" };
  const live = goLive();
  if (!live) return { skipped: "ETIMS_GO_LIVE is not set" };
  const adapter = getAdapter();
  if (!adapter) return { skipped: "ETIMS_PROVIDER is none" };
  running = true;
  const out = { sent: 0, failed: 0, creditNotes: 0 };
  try {
    const versions = await loadVersions();
    for (let i = 0; i < max; i++) {
      const r = await claim(...saleConds(live));
      if (!r) break;
      (await sendSale(r, adapter, versions)) ? out.sent++ : out.failed++;
    }
    for (let i = 0; i < max; i++) {
      const r = await claim(...creditConds(live));
      if (!r) break;
      (await sendCreditNote(r, adapter, versions)) ? out.creditNotes++ : out.failed++;
    }
  } finally {
    running = false;
  }
  return out;
}

// Submit one receipt right now, so the cashier can print the CU number and QR code.
export async function submitOne(id) {
  const live = goLive(), adapter = getAdapter();
  if (!live || !adapter) return null;
  const r = await claim({ _id: id, status: { $in: SOLD }, paidAt: { $gte: live }, "etims.status": { $in: [null, "pending"] } });
  if (r) await sendSale(r, adapter, await loadVersions());
  return Receipt.findById(id).select("etims").lean();
                            }
