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
const form = (c) => ({
  vat: { enabled: c.vat.enabled, rate: c.vat.rate, from: c.vat.from, priceMode: c.vat.priceMode },
  tot: { enabled: c.tot.enabled, rate: c.tot.rate, from: c.tot.from, base: c.tot.base },
  kraPin: c.kraPin, cuSerial: c.cuSerial, vatThreshold: c.vatThreshold,
  totFloor: c.totFloor, totCeiling: c.totCeiling, rounding: c.rounding,
});

function check(c, today) {
  if (c.vat.enabled && c.tot.enabled) return "VAT and TOT cannot both be on. A business is on one or the other. Confirm with your accountant.";
  for (const k of ["vat", "tot"]) {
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
    const b = req.body || {}, today = T.todayKE();
    const versions = await T.loadVersions();
    const prev = T.cfgAt(versions, today);
    const cfg = {
      vat: {
        enabled: b.vat?.enabled ?? prev.vat.enabled, rate: num(b.vat?.rate, prev.vat.rate),
        from: b.vat?.from ?? prev.vat.from, priceMode: b.vat?.priceMode ?? prev.vat.priceMode,
      },
      tot: {
        enabled: b.tot?.enabled ?? prev.tot.enabled, rate: num(b.tot?.rate, prev.tot.rate),
        from: b.tot?.from ?? prev.tot.from, base: b.tot?.base ?? prev.tot.base,
      },
      kraPin: String(b.kraPin ?? prev.kraPin).trim().toUpperCase(),
      cuSerial: String(b.cuSerial ?? prev.cuSerial).trim(),
      vatThreshold: num(b.vatThreshold, prev.vatThreshold),
      totFloor: num(b.totFloor, prev.totFloor),
      totCeiling: num(b.totCeiling, prev.totCeiling),
      rounding: b.rounding ?? prev.rounding,
    };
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
    const branch = branchOf(req), today = T.todayKE(), versions = await T.loadVersions();
    const from = T.monthStart(today, 12); // 13 months, enough for the rolling 12
    const days = await T.daysBetween(versions, branch, from, today);
    const shares = T.monthShares(days);
    const input = await T.inputVatByMonth(versions, branch, from, today, shares);
    const config = T.cfgAt(versions, today), rolling = T.rollingTotals(days, today);
    res.json({ config, rolling, alerts: T.thresholdAlerts(rolling, config), months: T.groupMonths(days, input, shares) });
  } catch (e) { next(e); }
};

export const getMonth = async (req, res, next) => {
  try {
    const branch = branchOf(req), month = monthOf(req), versions = await T.loadVersions();
    const from = `${month}-01`, to = T.monthEnd(month);
    const days = await T.daysBetween(versions, branch, from, to);
    const shares = T.monthShares(days);
    const input = await T.inputVatByMonth(versions, branch, from, to, shares);
    res.json({ month, days, summary: T.groupMonths(days, input, shares)[0] || null });
  } catch (e) { next(e); }
};

export const getDay = async (req, res, next) => {
  try {
    const branch = branchOf(req), date = String(req.query.date || "");
    if (!T.DATE_RE.test(date)) throw badRequest("date must be YYYY-MM-DD");
    const versions = await T.loadVersions();
    res.json({ date, receipts: await T.receiptsBetween(versions, branch, date, date, 1000) });
  } catch (e) { next(e); }
};

const csv = (head, rows) =>
  "\uFEFF" + [head, ...rows].map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");

// level=day (default) or level=receipt. This is a reconciliation export to check
// against the KRA portal. The portal stays the official record.
export const exportMonth = async (req, res, next) => {
  try {
    const branch = branchOf(req), month = monthOf(req), versions = await T.loadVersions();
    const from = `${month}-01`, to = T.monthEnd(month);
    let body;
    if (req.query.level === "receipt") {
      const list = await T.receiptsBetween(versions, branch, from, to);
      body = csv(["Date", "Time", "Bill", "Payment", "Status", "Cashier", "Net", "VAT", "TOT", "Total"],
        list.map((r) => [r.date, r.time, r.billId, r.method, r.status, r.cashier, r.net, r.vat, r.tot, r.paid]));
    } else {
      const days = await T.daysBetween(versions, branch, from, to);
      body = csv(["Date", "Receipts", "Standard-rated", "Zero-rated", "Exempt", "Net sales", "Output VAT", "TOT", "Total collected"],
        days.map((d) => [d.date, d.receipts, d.std, d.zero, d.exempt, d.net, d.vat, d.tot, d.gross]));
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="tax-${req.query.level === "receipt" ? "receipts" : "days"}-${month}.csv"`);
    res.send(body);
  } catch (e) { next(e); }
};
