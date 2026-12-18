import express from "express";
import { protect, authorize, requirePermission, sameBranch } from "../Middlewares/authMiddleware.js";
import {
  getConfig, updateConfig, getSummary, previewSummary, getMonth, getReceipt, exportMonth, getAudit,
} from "../controllers/taxController.js";
import { listExpenses, createExpense, updateExpense, deleteExpense } from "../controllers/expenseController.js";

const router = express.Router();
router.use(protect, authorize("admin", "accountant"), requirePermission("settings"));

router.get("/config", getConfig);
router.put("/config", updateConfig);
router.get("/summary", sameBranch, getSummary);
router.post("/preview", sameBranch, previewSummary);
router.get("/month", sameBranch, getMonth);
router.get("/receipt/:id", getReceipt);
router.get("/export", sameBranch, exportMonth);
router.get("/audit", getAudit);
router.get("/expenses", sameBranch, listExpenses);
router.post("/expenses", sameBranch, createExpense);
router.put("/expenses/:id", updateExpense);
router.delete("/expenses/:id", deleteExpense);

export default router;
