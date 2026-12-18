import express from "express";
import { protect, authorize, requirePermission, sameBranch } from "../Middlewares/authMiddleware.js";
import { getEtimsStatus, retryEtims, runNow, submitNow } from "../controllers/etimsController.js";

const router = express.Router();
router.use(protect);
router.post("/submit/:id", authorize("admin", "branchManager", "cashier", "staff"), submitNow);

router.use(authorize("admin", "accountant"), requirePermission("settings"));
router.get("/status", sameBranch, getEtimsStatus);
router.post("/retry/:id", retryEtims);
router.post("/run", runNow);

export default router;
