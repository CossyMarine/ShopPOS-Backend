// utils/tax.js
import mongoose from "mongoose";
import Receipt from "../models/Receipt.js";
import GoodsReceipt from "../models/GoodsReceipt.js";
import AdminSettings from "../models/AdminSettings.js";
import TaxConfigVersion from "../models/TaxConfigVersion.js";
import PettyCash from "../models/PettyCash.js";
import Payslip from "../models/Payslip.js";
import StockAdjustment from "../models/StockAdjustment.js";
import Expense from "../models/Expense.js";
import { costEstimationStages } from "../controllers/analyticsController.js";

export const PIN_RE = /^[AP]\d{9}[A-Z]$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SOLD = ["paid", "credit"];
const TZ = "Africa/Nairobi";
const pad = (n) => String(n).padStart(2, "0");
const iso = (d) => d.toISOString().slice(0, 10);
const oid = (id) => new mongoose.Types.ObjectId(id);
const startOf = (d) => new Date(`${d}T00:00:00+03:00`);
const endOf = (d) => new Date(`${d}T23:59:59.999+03:00`);

export const r2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
export const rnd = (v, mode) =>
  mode === "nearest_kes" ? Math.round(v) : mode === "floor_kes" ? Math.floor(v) : r2(v);
export const keDate = (dt) => dt.toLocaleDateString("en-CA", { timeZone: TZ });
export const todayKE = () => keDate(new Date());
export const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return iso(x); };
export const monthStart = (date, back = 0) => {
  const [y, m] = date.split("-").map(Number);
  const t = y * 12 + (m - 1) - back;
  return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}-01`;
};
export const monthEnd = (key) => {
  const [y, m] = key.split("-").map(Number);
  return `${key}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
};

// eTIMS is "tracked" from the go-live date, once a provider is set.
export const goLiveDate = () => {
  const d = process.env.ETIMS_GO_LIVE;
  return /^\d{4}-\d{2}-\d{2}$/.test(d || "") && (process.env.ETIMS_PROVIDER || "none") !== "none" ? d : null;
};
const tracked = (date) => { const g = goLiveDate(); return !!g && date >= g; };

/* ---------- versioned config ---------- */
export async function loadVersions() {
  let list = await TaxConfigVersion.find().sort({ effectiveFrom: 1 }).lean();
  if (list.length) return list;
  // First use: seed from the VAT block already in Admin Settings
  const v = (await AdminSettings.getSettings()).vat || {};
  await TaxConfigVersion.updateOne(
    { effectiveFrom: "2000-01-01" },
    { $setOnInsert: { vat: { enabled: !!v.enabled, rate: v.rate ?? 16, from: "2000-01-01", priceMode: v.priceMode || "exclusive" } } },
    { upsert: true }
  );
  return TaxConfigVersion.find().sort({ effectiveFrom: 1 }).lean();
}
export const cfgAt = (versions, date) => {
  let c = versions[0];
  for (const x of versions) if (x.effectiveFrom <= date) c = x;
  return c;
};

/* ---------- one line's tax ----------
   ve/vr/pm = the receipt's own VAT snapshot. Without a snapshot, VAT is derived as inclusive at the
   rate in force that day, only on/after the VAT start date. Where no VAT is official, vatT is the
   "tracked" (shadow) VAT: what it would have been had VAT been switched on.
   whatIf = ignore snapshots and apply cfg to the stored amount (used by the unsaved-changes preview). */
export function lineTax({ cls, ve, vr, pm, sum }, cfg, date, whatIf = false) {
  if (cls !== "standard") return { net: sum, vat: 0, vatT: 0, paid: sum };
  const on = cfg.vat.enabled && cfg.vat.from <= date;
  const r = cfg.vat.rate;
  if (whatIf) {
    const inc = cfg.vat.priceMode === "inclusive";
    const raw = inc ? (sum * r) / (100 + r) : (sum * r) / 100;
    const vat = on ? raw : 0;
    return { net: inc ? sum - vat : sum, vat, vatT: on ? 0 : raw, paid: inc ? sum : sum + vat };
  }
  let rate, incl;
  if (ve) { rate = vr; incl = pm === "inclusive"; }
  else if (on) { rate = r; incl = true; }
  else return { net: sum, vat: 0, vatT: (sum * r) / (100 + r), paid: sum };
  const net = incl ? sum / (1 + rate / 100) : sum;
  const vat = incl ? sum - net : (sum * rate) / 100;
  return { net, vat, vatT: 0, paid: net + vat };
}
// Official TOT when it is on for that date, otherwise the tracked (shadow) amount
const totFor = (cfg, date, net, paid) => {
  const raw = rnd(((cfg.tot.base === "incl" ? paid : net) * cfg.tot.rate) / 100, cfg.rounding);
  return cfg.tot.enabled && cfg.tot.from <= date ? { tot: raw, totT: 0 } : { tot: 0, totT: raw };
};

const PAYK = ["cash", "mpesa", "card", "credit", "other"];
const PAYLABEL = { cash: "Cash", mpesa: "M-Pesa", card: "Card", credit: "Credit", other: "Other" };
const payBucket = (pm, st) => {
  if (st === "credit") return "credit";
  const m = String(pm || "");
  return /^cash/.test(m) ? "cash" : /mpesa|till|paybill|pochi/.test(m) ? "mpesa" : /card/.test(m) ? "card" : "other";
};

/* ---------- daily figures ---------- */
const branchMatch = (b) => (b ? { branch: oid(b) } : {});

export async function daysBetween(versions, branch, from, to, { whatIf = false } = {}) {
  const match = { status: { $in: SOLD }, paidAt: { $gte: startOf(from), $lte: endOf(to) }, ...branchMatch(branch) };
  const day = { $dateToString: { format: "%Y-%m-%d", date: "$paidAt", timezone: TZ } };
  const [rows, counts] = await Promise.all([
    Receipt.aggregate([
      { $match: match },
      { $unwind: "$items" },
      {
        $group: {
          _id: {
            d: day,
            cls: { $ifNull: ["$items.vatClass", "standard"] },
            ve: { $ifNull: ["$vatEnabled", false] },
            vr: { $ifNull: ["$vatRate", 0] },
            pm: { $ifNull: ["$priceMode", "exclusive"] },
          },
          sum: { $sum: "$items.lineTotal" },
        },
      },
    ]),
    Receipt.aggregate([
      { $match: match },
      {
        $group: {
          _id: { d: day, pm: "$paymentMethod", st: "$status", es: { $ifNull: ["$etims.status", "none"] } },
          n: { $sum: 1 },
          total: { $sum: "$totalDue" },
          owed: { $sum: { $cond: [{ $eq: ["$status", "credit"] }, { $subtract: ["$totalDue", { $ifNull: ["$amountPaid", 0] }] }, 0] } },
        },
      },
    ]),
  ]);

  const blank = (date) => ({
    date, receipts: 0, sub: 0, gross: 0, net: 0, vat: 0, vatT: 0, std: 0, zero: 0, exempt: 0,
    pay: Object.fromEntries(PAYK.map((k) => [k, 0])), owed: 0, synced: 0, pend: 0,
  });
  const days = {};
  for (const r of rows) {
    const date = r._id.d;
    const t = lineTax({ ...r._id, sum: r.sum }, cfgAt(versions, date), date, whatIf);
    const o = (days[date] ||= blank(date));
    o.sub += r.sum; o.net += t.net; o.vat += t.vat; o.vatT += t.vatT; o.gross += t.paid;
    o[r._id.cls === "standard" ? "std" : r._id.cls === "zero" ? "zero" : "exempt"] += t.net;
  }
  for (const c of counts) {
    const o = (days[c._id.d] ||= blank(c._id.d));
    o.receipts += c.n;
    o.pay[payBucket(c._id.pm, c._id.st)] += c.total;
    o.owed += c.owed;
    if (c._id.es === "sent") o.synced += c.n;
    else if (tracked(c._id.d)) o.pend += c.n; // not sent yet (or failed) after go-live
  }

  return Object.values(days)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((o) => {
      const cfg = cfgAt(versions, o.date), R = cfg.rounding, t = totFor(cfg, o.date, o.net, o.gross);
      return {
        date: o.date, receipts: o.receipts, sub: r2(o.sub), gross: r2(o.gross), net: r2(o.net),
        vat: rnd(o.vat, R), vatT: rnd(o.vatT, R), tot: t.tot, totT: t.totT,
        std: r2(o.std), zero: r2(o.zero), exempt: r2(o.exempt),
        pay: Object.fromEntries(PAYK.map((k) => [k, r2(o.pay[k])])), owed: r2(o.owed),
        tracked: tracked(o.date), synced: o.synced, pend: o.pend,
      };
    });
}

/* ---------- receipts (month list, one-receipt detail, exports) ---------- */
const RSEL = "billId paidAt status paymentMethod cashierName creditCustomerName items.productName items.quantity items.lineTotal items.vatClass vatEnabled vatRate priceMode etims.status etims.invoiceNo etims.signature etims.cuSerial";

function receiptRow(r, versions, full = false) {
  const date = keDate(r.paidAt), cfg = cfgAt(versions, date);
  let net = 0, vat = 0, paid = 0, sub = 0;
  const lines = (r.items || []).map((it) => {
    const cls = it.vatClass || "standard";
    const t = lineTax({ cls, ve: r.vatEnabled, vr: r.vatRate, pm: r.priceMode, sum: it.lineTotal }, cfg, date);
    net += t.net; vat += t.vat; paid += t.paid; sub += it.lineTotal;
    return { n: it.productName, q: it.quantity, cls: cls === "standard" ? "S" : cls === "zero" ? "Z" : "E", t: r2(it.lineTotal) };
  });
  const tr = tracked(date), es = r.etims?.status, tx = totFor(cfg, date, net, paid);
  const row = {
    id: r._id, no: r.billId, date, time: r.paidAt.toLocaleTimeString("en-GB", { timeZone: TZ }),
    method: PAYLABEL[payBucket(r.paymentMethod, r.status)], cashier: r.cashierName || "",
    cust: r.creditCustomerName || "", settled: r.status !== "credit",
    sub: r2(sub), net: r2(net), vat: rnd(vat, cfg.rounding), tot: tx.tot, total: r2(paid),
    count: lines.length, preview: lines.slice(0, 2).map((l) => ({ n: l.n, q: l.q })),
    sync: es === "sent" ? "Synced" : tr ? "Pending" : "—",
    cu: r.etims?.invoiceNo || "", sig: r.etims?.signature || "", cuSerial: r.etims?.cuSerial || "",
  };
  if (full) {
    row.lines = lines;
    row.vatRate = r.vatEnabled ? r.vatRate : cfg.vat.rate;
    row.kraPin = cfg.kraPin; row.cfgCuSerial = cfg.cuSerial;
  }
  return row;
}

export async function receiptsBetween(versions, branch, from, to, limit = 20000) {
  const list = await Receipt.find({ status: { $in: SOLD }, paidAt: { $gte: startOf(from), $lte: endOf(to) }, ...branchMatch(branch) })
    .select(RSEL).sort({ paidAt: 1 }).limit(limit).lean();
  return list.map((r) => receiptRow(r, versions));
}
export async function receiptDetail(versions, id) {
  const r = await Receipt.findById(id).select(RSEL + " paidAt").lean();
  return r && r.paidAt ? receiptRow(r, versions, true) : null;
}

/* ---------- input VAT, judged per delivery from what was saved at receiving ---------- */
export function monthShares(days) {
  const m = {};
  for (const d of days) {
    const o = (m[d.date.slice(0, 7)] ||= { t: 0, a: 0 });
    o.t += d.std + d.zero; o.a += d.std + d.zero + d.exempt;
  }
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.a ? v.t / v.a : 1]));
}

export async function inputVatByMonth(versions, branch, from, to, shares) {
  const list = await GoodsReceipt.find({ "vat.on": true, deliveryDate: { $gte: startOf(from), $lte: endOf(to) }, ...branchMatch(branch) })
    .select("deliveryDate supplierPin etimsNo vat totals.vat").lean();
  const out = {};
  for (const g of list) {
    const date = keDate(g.deliveryDate), month = date.slice(0, 7), cfg = cfgAt(versions, date);
    const vat = Number(g.totals?.vat || 0), use = g.vat?.use || "taxable", why = [];
    if (!cfg.vat.enabled || cfg.vat.from > date) why.push("vat_not_official");
    if (g.vat?.notRecoverable) why.push("not_recoverable");
    if (!String(g.etimsNo || "").trim()) why.push("no_etims");
    if (!PIN_RE.test(String(g.supplierPin || "").toUpperCase())) why.push("bad_pin");
    if (use === "exempt") why.push("use_exempt");
    if (use === "blocked") why.push("use_blocked");
    const factor = why.length ? 0 : use === "mixed" ? shares[month] ?? 1 : 1;
    const allow = rnd(vat * factor, cfg.rounding);
    const o = (out[month] ||= { total: 0, allowable: 0, blocked: 0, issues: {} });
    o.total += vat; o.allowable += allow; o.blocked += vat - allow;
    why.forEach((w) => (o.issues[w] = (o.issues[w] || 0) + 1));
  }
  for (const o of Object.values(out)) { o.total = r2(o.total); o.allowable = r2(o.allowable); o.blocked = r2(o.blocked); }
  return out;
}

/* ---------- income tax: deductible expenses ---------- */
const incOf = (c) => c?.inc || { enabled: false, rate: 30, from: "2000-01-01" };
const NO_EXP = { cogs: 0, salaries: 0, petty: 0, writeOff: 0, other: 0, total: 0 };
const mon = (f) => ({ $dateToString: { format: "%Y-%m", date: f, timezone: TZ } });

// Deductible costs per month. Cost of goods sold is used instead of purchases, so stock is never counted twice.
export async function expensesByMonth(branch, from, to) {
  const rg = (f) => ({ [f]: { $gte: startOf(from), $lte: endOf(to) } });
  const bm = branchMatch(branch);
  const [cogs, pay, petty, loss, other] = await Promise.all([
    Receipt.aggregate([
      { $match: { status: { $in: SOLD }, ...rg("paidAt"), ...bm } },
      { $unwind: "$items" },
      { $lookup: { from: "products", localField: "items.productId", foreignField: "_id", as: "product" } },
      { $unwind: { path: "$product", preserveNullAndEmptyArrays: true } },
      ...costEstimationStages(),
      { $group: { _id: mon("$paidAt"), v: { $sum: "$lineCost" } } },
    ]),
    Payslip.aggregate([
      { $match: { status: "paid", ...rg("disbursedAt"), ...bm } },
      { $group: { _id: mon("$disbursedAt"), v: { $sum: { $subtract: [
        { $add: ["$baseEarnings", { $ifNull: ["$extraEarnings", 0] }, { $ifNull: ["$commission", 0] }] },
        { $ifNull: ["$leaveDeduction", 0] }] } } } },
    ]),
    PettyCash.aggregate([
      { $match: rg("createdAt") },
      { $lookup: { from: "shifts", localField: "shift", foreignField: "_id", as: "s" } },
      { $unwind: "$s" },
      ...(branch ? [{ $match: { "s.branch": oid(branch) } }] : []),
      { $group: { _id: mon("$createdAt"), v: { $sum: "$amount" } } },
    ]),
    StockAdjustment.aggregate([
      { $match: { status: "approved", ...rg("reviewedAt"), ...bm } },
      { $group: { _id: mon("$reviewedAt"), v: { $sum: { $ifNull: ["$costImpact", 0] } } } },
    ]),
    Expense.aggregate([
      { $match: { deductible: true, ...rg("date"), ...bm } },
      { $group: { _id: mon("$date"), v: { $sum: "$amount" } } },
    ]),
  ]);
  const out = {};
  const add = (list, k) => list.forEach((x) => { (out[x._id] ||= { ...NO_EXP })[k] += x.v; });
  add(cogs, "cogs"); add(pay, "salaries"); add(petty, "petty"); add(loss, "writeOff"); add(other, "other");
  for (const o of Object.values(out)) {
    o.total = o.cogs + o.salaries + o.petty + o.writeOff + o.other;
    for (const k of Object.keys(o)) o[k] = r2(o[k]);
  }
  return out;
}

/* ---------- months, rolling 12 months, alerts ---------- */
const SUM = ["receipts", "sub", "gross", "net", "vat", "vatT", "std", "zero", "exempt", "tot", "totT", "owed", "synced", "pend"];
export function groupMonths(days, input, shares, exp = {}, versions = []) {
  const m = {};
  for (const d of days) {
    const k = d.date.slice(0, 7);
    const o = (m[k] ||= { month: k, tracked: false, pay: Object.fromEntries(PAYK.map((p) => [p, 0])), ...Object.fromEntries(SUM.map((f) => [f, 0])) });
    SUM.forEach((f) => (o[f] += d[f]));
    PAYK.forEach((p) => (o.pay[p] += d.pay[p]));
    o.tracked = o.tracked || d.tracked;
  }
  const empty = { total: 0, allowable: 0, blocked: 0, issues: {} };
  return Object.values(m)
    .sort((a, b) => b.month.localeCompare(a.month))
    .map((o) => {
      const i = input[o.month] || empty, r = { ...o };
      SUM.forEach((f) => (r[f] = r2(o[f])));
      PAYK.forEach((p) => (r.pay[p] = r2(o.pay[p])));
      const e = exp[o.month] || NO_EXP, end = monthEnd(o.month);
      const cfg = versions.length ? cfgAt(versions, end) : null, inc = incOf(cfg);
      const profit = r2(r.net - e.total);
      const raw = rnd((Math.max(0, profit) * inc.rate) / 100, cfg?.rounding);
      const on = inc.enabled && inc.from <= end;
      return {
        ...r, share: shares[o.month] ?? 1, input: i, payable: r2(o.vat - i.allowable),
        expenses: e, profit, inc: on ? raw : 0, incT: on ? 0 : raw,
      };
    });
}

// True rolling 12 months by sale date: (end - 1 year, end]. Also a run-rate projection from the last 90 days.
export function rollingTotals(days, end) {
  const e = new Date(`${end}T00:00:00Z`);
  e.setUTCFullYear(e.getUTCFullYear() - 1); e.setUTCDate(e.getUTCDate() + 1);
  const from = iso(e), from90 = addDays(end, -89);
  const R = { vnS: 0, vnZ: 0, vnE: 0, gross: 0, vt90: 0 };
  for (const d of days) {
    if (d.date < from || d.date > end) continue;
    R.vnS += d.std; R.vnZ += d.zero; R.vnE += d.exempt; R.gross += d.sub;
    if (d.date >= from90) R.vt90 += d.std + d.zero;
  }
  return {
    from, to: end, vnS: r2(R.vnS), vnZ: r2(R.vnZ), vnE: r2(R.vnE), vt: r2(R.vnS + R.vnZ),
    gross: r2(R.gross), proj: Math.round((R.vt90 * 365) / 90),
  };
}

export function thresholdAlerts(R, cfg) {
  const k = (n) => `KES ${Math.round(n).toLocaleString("en-KE")}`, out = [];
  const pct = R.vt / (cfg.vatThreshold || 1), pp = R.proj / (cfg.vatThreshold || 1);
  if (!cfg.vat.enabled) {
    if (pct >= 1) out.push({ level: "bad", title: "VAT registration required", text: `Taxable supplies (standard + zero-rated) over the last 12 months are ${k(R.vt)}, at or above ${k(cfg.vatThreshold)}. Register with KRA and enable VAT.` });
    else if (pp >= 1) out.push({ level: "warn", title: "VAT threshold expected to be crossed", text: `The last 90 days project ${k(R.proj)} of taxable supplies over 12 months. Registration is also required when you expect to reach ${k(cfg.vatThreshold)}.` });
    else if (pct >= 0.8) out.push({ level: "warn", title: "Approaching VAT threshold", text: `${Math.round(pct * 100)}% of ${k(cfg.vatThreshold)} (taxable supplies ${k(R.vt)}).` });
  }
  if (cfg.tot.enabled) {
    if (R.gross >= cfg.totCeiling) out.push({ level: "bad", title: "TOT ceiling exceeded", text: `Rolling 12-month sales ${k(R.gross)} reach ${k(cfg.totCeiling)}. TOT may no longer apply to you.` });
    else if (R.gross < cfg.totFloor) out.push({ level: "warn", title: "Below the TOT band", text: `Rolling 12-month sales ${k(R.gross)} are under ${k(cfg.totFloor)}. Confirm TOT eligibility.` });
  }
  if (cfg.tot.enabled && cfg.inc?.enabled) out.push({ level: "warn", title: "Check your tax regime", text: "TOT is normally charged instead of Income Tax. Confirm with your accountant before filing." });
  return out;
}

export async function buildSummary(versions, branch, whatIf = false) {
  const today = todayKE(), from = monthStart(today, 12); // 13 months, enough for the rolling 12
  const days = await daysBetween(versions, branch, from, today, { whatIf });
  const shares = monthShares(days);
  const input = await inputVatByMonth(versions, branch, from, today, shares);
  const exp = await expensesByMonth(branch, from, today);
  const config = cfgAt(versions, today), rolling = rollingTotals(days, today);
  return { config, rolling, alerts: thresholdAlerts(rolling, config), months: groupMonths(days, input, shares, exp, versions) };
}
