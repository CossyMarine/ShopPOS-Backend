// controllers/taxController.js
import mongoose from "mongoose";
import AdminSettings from "../models/AdminSettings.js";
import AuditLog from "../models/AuditLog.js";
import TaxConfigVersion from "../models/TaxConfigVersion.js";
import * as T from "../utils/tax.js";
import { badRequest } from "../utils/AppError.js";

const branchOf = (req) => {
  const b = req.query.branch;
  if (b && !mongoose.isValidObjectId(b)) throw badRequest("Invalid branch id");
  return b || null;
};
const monthOf = (req) => {
  const m = String(req.query.month || "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw badRequest("month must be YYYY-MM");
  return m;
};
const num = (v, d) => (v === undefined || v === "" || Number.isNaN(Number(v)) ? d : Number(v));

// Fill any missing field from the config in force, so a partial body is safe.
const mergeCfg = (b, prev) => ({
  vat: {
    enabled: b.vat?.enabled ?? prev.vat.enabled, rate: num(b.vat?.rate, prev.vat.rate),
    from: b.vat?.from ?? prev.vat.from, priceMode: b.vat?.priceMode ?? prev.vat.priceMode,
  },
  tot: {
    enabled: b.tot?.enabled ?? prev.tot.enabled, rate: num(b.tot?.rate, prev.tot.rate),
    from: b.tot?.from ?? prev.tot.from, base: b.tot?.base ?? prev.tot.base,
  },
  inc: {
    enabled: b.inc?.enabled ?? prev.inc?.enabled ?? false,
    rate: num(b.inc?.rate, prev.inc?.rate ?? 30),
    from: b.inc?.from ?? prev.inc?.from ?? "2000-01-01",
  },
  kraPin: String(b.kraPin ?? prev.kraPin ?? "").trim().toUpperCase(),
  cuSerial: String(b.cuSerial ?? prev.cuSerial ?? "").trim(),
  vatThreshold: num(b.vatThreshold, prev.vatThreshold),
  totFloor: num(b.totFloor, prev.totFloor),
  totCeiling: num(b.totCeiling, prev.totCeiling),
  rounding: b.rounding ?? prev.rounding,
});
const form = (c) => ({
  vat: { enabled: c.vat.enabled, rate: c.vat.rate, from: c.vat.from, priceMode: c.vat.priceMode },
  tot: { enabled: c.tot.enabled, rate: c.tot.rate, from: c.tot.from, base: c.tot.base },
  inc: { enabled: c.inc?.enabled, rate: c.inc?.rate, from: c.inc?.from },
  kraPin: c.kraPin, cuSerial: c.cuSerial, vatThreshold: c.vatThreshold,
  totFloor: c.totFloor, totCeiling: c.totCeiling, rounding: c.rounding,
});

function check(c, today) {
  for (const k of ["vat", "tot", "inc"]) {
    if (!(c[k].rate >= 0 && c[k].rate <= 100)) return `${k.toUpperCase()} rate must be between 0 and 100`;
    if (!T.DATE_RE.test(c[k].from)) return `${k.toUpperCase()} start date is invalid`;
  }
  if (c.vat.enabled && c.vat.from > today) return "VAT start date cannot be in the future";
  if (!["exclusive", "inclusive"].includes(c.vat.priceMode)) return "Invalid price mode";
  if (!["excl", "incl"].includes(c.tot.base)) return "Invalid TOT base";
  if (!["two_decimals", "nearest_kes", "floor_kes"].includes(c.rounding)) return "Invalid rounding";
  if (c.kraPin && !T.PIN_RE.test(c.kraPin)) return "KRA PIN must look like P051842910K";
  if (!(c.vatThreshold > 0)) return "VAT threshold must be above 0";
  if (!(c.totFloor >= 0) || !(c.totCeiling > c.totFloor)) return "TOT ceiling must be above the lower limit";
  return null;
}

export const getConfig = async (req, res, next) => {
  try {
    const versions = await T.loadVersions();
    res.json({ current: T.cfgAt(versions, T.todayKE()), versions: versions.slice(-20).reverse() });
  } catch (e) { next(e); }
};

// Saving always creates (or, same day, updates) a version effective today.
// Earlier sales keep the rules that were in force when they were made.
export const updateConfig = async (req, res, next) => {
  try {
    const today = T.todayKE(), versions = await T.loadVersions(), prev = T.cfgAt(versions, today);
    const cfg = mergeCfg(req.body || {}, prev);
    const err = check(cfg, today);
    if (err) throw badRequest(err);

    const doc = await TaxConfigVersion.findOneAndUpdate(
      { effectiveFrom: today },
      { $set: { ...cfg, changedBy: req.user._id } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // Sales read VAT from Admin Settings, so keep it in step with this version.
    const settings = await AdminSettings.getSettings();
    settings.vat = { enabled: cfg.vat.enabled, rate: cfg.vat.rate, priceMode: cfg.vat.priceMode };
    await settings.save();

    await AuditLog.create({
      entityType: "TaxConfig", entityId: doc._id, action: "updated",
      performedBy: req.user._id, branch: null,
      details: { effectiveFrom: today, before: form(prev), after: form(cfg) },
    });
    res.json({ current: doc });
  } catch (e) { next(e); }
};

export const getSummary = async (req, res, next) => {
  try {
    res.json(await T.buildSummary(await T.loadVersions(), branchOf(req)));
  } catch (e) { next(e); }
};

// What-if: the unsaved draft applied to every sale in the last 13 months. Nothing is saved.
export const previewSummary = async (req, res, next) => {
  try {
    const branch = branchOf(req), today = T.todayKE(), versions = await T.loadVersions();
    const cfg = mergeCfg(req.body || {}, T.cfgAt(versions, today));
    cfg.kraPin = ""; // a half-typed PIN should not block the preview
    const err = check(cfg, today);
    if (err) throw badRequest(err);
    res.json(await T.buildSummary([{ ...cfg, effectiveFrom: "2000-01-01" }], branch, true));
  } catch (e) { next(e); }
};

export const getMonth = async (req, res, next) => {
  try {
    const branch = branchOf(req), month = monthOf(req), versions = await T.loadVersions();
    const from = `${month}-01`, to = T.monthEnd(month);
    const days = await T.daysBetween(versions, branch, from, to);
    const shares = T.monthShares(days);
    const input = await T.inputVatByMonth(versions, branch, from, to, shares);
    const exp = await T.expensesByMonth(branch, from, to);
    const receipts = await T.receiptsBetween(versions, branch, from, to);
    res.json({
      month, days, receipts, summary: T.groupMonths(days, input, shares, exp, versions)[0] || null,
      config: T.cfgAt(versions, to < T.todayKE() ? to : T.todayKE()),
    });
  } catch (e) { next(e); }
};

export const getReceipt = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw badRequest("Invalid receipt id");
    const r = await T.receiptDetail(await T.loadVersions(), req.params.id);
    if (!r) return res.status(404).json({ message: "Receipt not found" });
    res.json(r);
  } catch (e) { next(e); }
};

// CSV cells that start with = + - @ can run as formulas in Excel; prefix them.
const safe = (v) => (/^[=+\-@]/.test(String(v ?? "")) ? `'${v}` : v);
const csv = (head, rows) =>
  "\uFEFF" + [head, ...rows].map((r) => r.map((v) => `"${String(safe(v) ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");

// level = day | receipt | etims. "etims" is a reconciliation export to check against the KRA portal,
// which stays the official record.
export const exportMonth = async (req, res, next) => {
  try {
    const branch = branchOf(req), month = monthOf(req), versions = await T.loadVersions();
    const from = `${month}-01`, to = T.monthEnd(month), level = ["receipt", "etims"].includes(req.query.level) ? req.query.level : "day";
    let body;
    if (level === "day") {
      const days = await T.daysBetween(versions, branch, from, to);
      body = csv(["Date", "Receipts", "Gross sales", "Standard-rated", "Zero-rated", "Exempt", "Net sales", "Output VAT", "TOT", "Total collected"],
        days.map((d) => [d.date, d.receipts, d.sub, d.std, d.zero, d.exempt, d.net, d.vat, d.tot, d.gross]));
    } else {
      const list = await T.receiptsBetween(versions, branch, from, to);
      body = level === "receipt"
        ? csv(["Invoice", "Date", "Time", "Cashier", "Payment", "Customer", "Credit status", "Net", "VAT", "Total"],
            list.map((r) => [r.no, r.date, r.time, r.cashier, r.method, r.cust, r.method === "Credit" ? (r.settled ? "Paid" : "Unpaid") : "", r.net, r.vat, r.total]))
        : csv(["KRA PIN", "CU serial", "Invoice", "CU invoice no", "SCU signature", "Date", "Time", "Net", "VAT", "Total", "eTIMS status"],
            list.map((r) => { const c = T.cfgAt(versions, r.date); return [c.kraPin, r.cuSerial || c.cuSerial, r.no, r.cu, r.sig, r.date, r.time, r.net, r.vat, r.total, r.sync]; }));
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="tax-${level}-${month}.csv"`);
    res.send(body);
  } catch (e) { next(e); }
};

/* ---------- audit log ---------- */
const diffText = (a = {}, b = {}) => {
  const out = [], N = { vat: "VAT", tot: "TOT", inc: "Income Tax" };
  for (const k of ["vat", "tot", "inc"]) {
    if (a[k]?.enabled !== b[k]?.enabled) out.push(`${N[k]}: ${a[k]?.enabled ? "On" : "Off"} → ${b[k]?.enabled ? "On" : "Off"}`);
    if (a[k]?.rate !== b[k]?.rate) out.push(`${N[k]} rate: ${a[k]?.rate}% → ${b[k]?.rate}%`);
    if (a[k]?.from !== b[k]?.from) out.push(`${N[k]} effective: ${a[k]?.from} → ${b[k]?.from}`);
  }
  if (a.vat?.priceMode !== b.vat?.priceMode) out.push(`Product prices: ${a.vat?.priceMode} → ${b.vat?.priceMode}`);
  if (a.tot?.base !== b.tot?.base) out.push(`TOT base: ${a.tot?.base} → ${b.tot?.base}`);
  for (const f of ["kraPin", "cuSerial", "rounding", "vatThreshold", "totFloor", "totCeiling"]) {
    if (a[f] !== b[f]) out.push(`${f}: ${a[f] || "—"} → ${b[f] || "—"}`);
  }
  return out.join("; ") || "Saved with no changes";
};
const regimeOf = (c) => [c?.vat?.enabled && "VAT", c?.tot?.enabled && "TOT", c?.inc?.enabled && "Income Tax"].filter(Boolean).join(" + ") || "Not registered";

export const getAudit = async (req, res, next) => {
  try {
    const list = await AuditLog.find({ entityType: "TaxConfig" }).sort({ createdAt: -1 }).limit(50).populate("performedBy", "name").lean();
    res.json(list.map((l) => ({
      id: l._id, when: T.keDate(l.createdAt), by: l.performedBy?.name || "—",
      reg: regimeOf(l.details?.after), note: diffText(l.details?.before, l.details?.after),
    })));
  } catch (e) { next(e); }
};
