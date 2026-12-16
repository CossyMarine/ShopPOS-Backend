import express from "express";
import { protect, authorize, requirePermission, sameBranch } from "../Middlewares/authMiddleware.js";
import { getConfig, updateConfig, getSummary, getMonth, getDay, exportMonth } from "../controllers/taxController.js";

const router = express.Router();
router.use(protect, authorize("admin", "accountant"), requirePermission("settings"));

router.get("/config", getConfig);
router.put("/config", updateConfig);
router.get("/summary", sameBranch, getSummary);
router.get("/month", sameBranch, getMonth);
router.get("/day", sameBranch, getDay);
router.get("/export", sameBranch, exportMonth);

export default router;
