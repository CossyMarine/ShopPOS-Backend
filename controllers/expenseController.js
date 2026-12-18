import mongoose from "mongoose";
import Expense from "../models/Expense.js";
import AuditLog from "../models/AuditLog.js";
import { badRequest } from "../utils/AppError.js";
import { DATE_RE, keDate, todayKE, monthEnd } from "../utils/tax.js";

const CATS = ["rent", "utilities", "transport", "marketing", "licenses", "repairs", "bank_charges", "other"];
const noon = (d) => new Date(`${d}T12:00:00+03:00`); // noon keeps the Nairobi day stable
const canSee = (req, branch) => req.user.isAdmin || String(req.user.branch) === String(branch);
const shape = (e) => ({
  id: e._id, date: keDate(e.date), category: e.category, description: e.description,
  amount: e.amount, deductible: e.deductible, branch: e.branch?.name || null,
});

function clean(b) {
  const amount = Number(b.amount);
  if (!(amount > 0)) throw badRequest("Amount must be above 0");
  if (!DATE_RE.test(String(b.date || ""))) throw badRequest("Date must be YYYY-MM-DD");
  if (String(b.date) > todayKE()) throw badRequest("Date cannot be in the future");
  if (!CATS.includes(b.category)) throw badRequest("Pick a category");
  return {
    amount: Math.round(amount * 100) / 100, date: noon(b.date), category: b.category,
    description: String(b.description || "").trim().slice(0, 200), deductible: b.deductible !== false,
  };
}

const log = (req, e, action, details = {}) =>
  AuditLog.create({ entityType: "Expense", entityId: e._id, action, performedBy: req.user._id, branch: e.branch, details });

export const listExpenses = async (req, res, next) => {
  try {
    const m = String(req.query.month || "");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw badRequest("month must be YYYY-MM");
    const b = req.query.branch;
    if (b && !mongoose.isValidObjectId(b)) throw badRequest("Invalid branch id");
    const q = {
      date: { $gte: new Date(`${m}-01T00:00:00+03:00`), $lte: new Date(`${monthEnd(m)}T23:59:59.999+03:00`) },
      ...(b ? { branch: new mongoose.Types.ObjectId(b) } : {}),
    };
    const list = await Expense.find(q).sort({ date: -1, createdAt: -1 }).populate("branch", "name").lean();
    const byCategory = {};
    let total = 0;
    for (const e of list) {
      if (!e.deductible) continue;
      total += e.amount;
      byCategory[e.category] = (byCategory[e.category] || 0) + e.amount;
    }
    res.json({ expenses: list.map(shape), total: Math.round(total * 100) / 100, byCategory });
  } catch (e) { next(e); }
};

export const createExpense = async (req, res, next) => {
  try {
    const branch = req.body.branch;
    if (!branch || !mongoose.isValidObjectId(branch)) throw badRequest("Pick a branch for this expense");
    if (!canSee(req, branch)) return res.status(403).json({ message: "Not your branch" });
    const e = await Expense.create({ ...clean(req.body), branch });
    await log(req, e, "created", { amount: e.amount, category: e.category });
    res.status(201).json(shape(e));
  } catch (e) { next(e); }
};

export const updateExpense = async (req, res, next) => {
  try {
    const e = await Expense.findById(req.params.id);
    if (!e) return res.status(404).json({ message: "Expense not found" });
    if (!canSee(req, e.branch)) return res.status(403).json({ message: "Not your branch" });
    const before = { amount: e.amount, category: e.category, deductible: e.deductible };
    e.set(clean(req.body));
    await e.save();
    await log(req, e, "updated", { before, after: { amount: e.amount, category: e.category, deductible: e.deductible } });
    res.json(shape(e));
  } catch (e) { next(e); }
};

export const deleteExpense = async (req, res, next) => {
  try {
    const e = await Expense.findById(req.params.id);
    if (!e) return res.status(404).json({ message: "Expense not found" });
    if (!canSee(req, e.branch)) return res.status(403).json({ message: "Not your branch" });
    await e.deleteOne();
    await log(req, e, "deleted", { amount: e.amount, category: e.category });
    res.json({ ok: true });
  } catch (e) { next(e); }
};
