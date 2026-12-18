// utils/tax.js
import mongoose from "mongoose";
import Receipt from "../models/Receipt.js";
import GoodsReceipt from "../models/GoodsReceipt.js";
import AdminSettings from "../models/AdminSettings.js";
import TaxConfigVersion from "../models/TaxConfigVersion.js";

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

/* ---------- one line's tax ---------- */
// ve/vr/pm = the receipt's own VAT snapshot. Without a snapshot, VAT is derived as
// inclusive at the rate in force that day, only on/after the VAT start date.
export function lineTax({ cls, ve, vr, pm, sum }, cfg, date) {
  if (cls !== "standard") return { net: sum, vat: 0, paid: sum };
  let rate, incl;
  if (ve) { rate = vr; incl = pm === "inclusive"; }
  else if (cfg.vat.enabled && cfg.vat.from <= date) { rate = cfg.vat.rate; incl = true; }
  else return { net: sum, vat: 0, paid: sum };
  const net = incl ? sum / (1 + rate / 100) : sum;
  const vat = incl ? sum - net : (sum * rate) / 100;
  return { net, vat, paid: net + vat };
}
const totFor = (cfg, date, net, paid) =>
  cfg.tot.enabled && cfg.tot.from <= date
    ? rnd(((cfg.tot.base === "incl" ? paid : net) * cfg.tot.rate) / 100, cfg.rounding)
    : 0;

/* ---------- daily figures ---------- */
const branchMatch = (b) => (b ? { branch: oid(b) } : {});

export async function daysBetween(versions, branch, from, to) {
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
    Receipt.aggregate([{ $match: match }, { $group: { _id: day, n: { $sum: 1 } } }]),
  ]);

  const blank = (date) => ({ date, receipts: 0, gross: 0, net: 0, vat: 0, std: 0, zero: 0, exempt: 0, tot: 0 });
  const days = {};
  for (const r of rows) {
    const date = r._id.d;
    const t = lineTax({ ...r._id, sum: r.sum }, cfgAt(versions, date), date);
    const o = (days[date] ||= blank(date));
    o.net += t.net; o.vat += t.vat; o.gross += t.paid;
    o[r._id.cls === "standard" ? "std" : r._id.cls === "zero" ? "zero" : "exempt"] += t.net;
  }
  for (const c of counts) (days[c._id] ||= blank(c._id)).receipts = c.n;

  return Object.values(days)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((o) => {
      const cfg = cfgAt(versions, o.date);
      return {
        date: o.date, receipts: o.receipts,
        gross: r2(o.gross), net: r2(o.net), vat: rnd(o.vat, cfg.rounding),
        std: r2(o.std), zero: r2(o.zero), exempt: r2(o.exempt),
        tot: totFor(cfg, o.date, o.net, o.gross),
      };
    });
}

/* ---------- receipts of a day or month (drill-down + reconciliation export) ---------- */
export async function receiptsBetween(versions, branch, from, to, limit = 20000) {
  const list = await Receipt.find({ status: { $in: SOLD }, paidAt: { $gte: startOf(from), $lte: endOf(to) }, ...branchMatch(branch) })
    .select("billId paidAt status paymentMethod cashierName items.lineTotal items.vatClass vatEnabled vatRate priceMode")
    .sort({ paidAt: 1 }).limit(limit).lean();
  return list.map((r) => {
    const date = keDate(r.paidAt), cfg = cfgAt(versions, date);
    let net = 0, vat = 0, paid = 0;
    for (const it of r.items || []) {
      const t = lineTax({ cls: it.vatClass || "standard", ve: r.vatEnabled, vr: r.vatRate, pm: r.priceMode, sum: it.lineTotal }, cfg, date);
      net += t.net; vat += t.vat; paid += t.paid;
    }
    return {
      id: r._id, billId: r.billId, date,
      time: r.paidAt.toLocaleTimeString("en-GB", { timeZone: TZ }),
      method: r.paymentMethod || "", status: r.status, cashier: r.cashierName || "",
      net: r2(net), vat: rnd(vat, cfg.rounding), paid: r2(paid), tot: totFor(cfg, date, net, paid),
    };
  });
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

/* ---------- months, rolling 12 months, alerts ---------- */
const SUM = ["receipts", "gross", "net", "vat", "std", "zero", "exempt", "tot"];
export function groupMonths(days, input, shares) {
  const m = {};
  for (const d of days) {
    const o = (m[d.date.slice(0, 7)] ||= Object.fromEntries([["month", d.date.slice(0, 7)], ...SUM.map((f) => [f, 0])]));
    SUM.forEach((f) => (o[f] += d[f]));
  }
  const empty = { total: 0, allowable: 0, blocked: 0, issues: {} };
  return Object.values(m)
    .sort((a, b) => b.month.localeCompare(a.month))
    .map((o) => {
      const i = input[o.month] || empty;
      const r = Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === "month" || k === "receipts" ? v : r2(v)]));
      return { ...r, share: shares[o.month] ?? 1, input: i, payable: r2(o.vat - i.allowable) };
    });
}

export function rollingTotals(days, end) {
  const e = new Date(`${end}T00:00:00Z`);
  e.setUTCFullYear(e.getUTCFullYear() - 1); e.setUTCDate(e.getUTCDate() + 1);
  const from = iso(e), from90 = addDays(end, -89);
  const R = { from, to: end, taxable: 0, total: 0, taxable90: 0 };
  for (const d of days) {
    if (d.date < from || d.date > end) continue;
    const t = d.std + d.zero;
    R.taxable += t; R.total += t + d.exempt;
    if (d.date >= from90) R.taxable90 += t;
  }
  return { from, to: end, taxable: r2(R.taxable), total: r2(R.total), projected: Math.round((R.taxable90 * 365) / 90) };
}

export function thresholdAlerts(R, cfg) {
  const k = (n) => `KES ${Math.round(n).toLocaleString("en-KE")}`, out = [];
  if (!cfg.vat.enabled) {
    if (R.taxable >= cfg.vatThreshold)
      out.push({ level: "danger", text: `Taxable sales for the last 12 months are ${k(R.taxable)}, above the ${k(cfg.vatThreshold)} VAT registration threshold. You are likely required to register for VAT.` });
    else if (R.taxable >= 0.8 * cfg.vatThreshold || R.projected >= cfg.vatThreshold)
      out.push({ level: "warn", text: `Taxable sales are ${k(R.taxable)} over 12 months (${k(R.projected)} projected from the last 90 days). The VAT threshold is ${k(cfg.vatThreshold)}.` });
  }
  if (cfg.tot.enabled) {
    if (R.total > cfg.totCeiling)
      out.push({ level: "danger", text: `Turnover for the last 12 months is ${k(R.total)}, above the ${k(cfg.totCeiling)} TOT ceiling. TOT may no longer apply to you.` });
    else if (R.total >= 0.8 * cfg.totCeiling)
      out.push({ level: "warn", text: `Turnover is ${k(R.total)}, close to the ${k(cfg.totCeiling)} TOT ceiling.` });
    else if (R.total < cfg.totFloor)
      out.push({ level: "info", text: `Turnover is ${k(R.total)}, below the ${k(cfg.totFloor)} TOT lower limit. Check whether TOT applies.` });
  }
  return out;
  }
