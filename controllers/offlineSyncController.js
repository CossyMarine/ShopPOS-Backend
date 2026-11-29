import Shift from "../models/Shift.js";
import { finalizeSale } from "../utils/finalizeSale.js";
import { logStart, logSuccess } from "../utils/requestLogger.js";

const hasMoney = (c) =>
  c && ["amountPaid", "cashAmount", "tillAmount", "rewardAmount"].some((k) => Number(c[k]) > 0);

// Who was actually at the till when the sale happened? The owner of the shift
// it was rung up under — NOT whoever is logged in when the queue syncs (another
// cashier may have logged in on that device since). Falls back to the logged-in
// user when there is no shift, it can't be found, or it belongs to another branch.
const resolveCashierId = async (shiftId, branch, fallbackUserId) => {
  if (!shiftId) return fallbackUserId;
  const shift = await Shift.findById(shiftId).select("openedBy branch").lean().catch(() => null);
  if (shift && String(shift.branch) === String(branch)) return shift.openedBy;
  return fallbackUserId;
};

// @route   POST /api/orders/sync-batch
// Replays offline sales. Supports cash / till / both / reward / credit.
// M-Pesa prompt still needs a live connection and never reaches here.
export const syncOfflineOrders = async (req, res, next) => {
  try {
    const { sales } = req.body;
    logStart("offlineSync", "Replaying offline sale batch", { count: sales?.length || 0 });

    if (!Array.isArray(sales) || sales.length === 0) {
      return res.status(400).json({ message: "sales must be a non-empty array" });
    }

    const io = req.app.get("io");
    const results = [];

    // Sequential on purpose: same products/stock, predictable FIFO order.
    for (const sale of sales) {
      const {
        clientSaleId, items, branch, customer, customerName, soldAt,
        shiftId, cashPayment, credit, rewardIdentifier,
      } = sale;

      if (!clientSaleId) {
        results.push({ clientSaleId: null, status: "failed", error: "Missing clientSaleId — cannot sync a sale without an idempotency key" });
        continue;
      }

      const isCredit = !!String(credit?.customerName || "").trim();
      if (isCredit && cashPayment && hasMoney(cashPayment)) {
        results.push({ clientSaleId, status: "failed", error: "A sale cannot be both credit and paid" });
        continue;
      }
      if (!isCredit && !hasMoney(cashPayment)) {
        results.push({ clientSaleId, status: "failed", error: "Offline sales need payment details or a credit customer" });
        continue;
      }

      try {
        const cashierId = await resolveCashierId(shiftId, branch, req.user._id);

        const { order, receipt, isDuplicate, stockDiscrepancy, warnings } = await finalizeSale({
          items, branch,
          cashierId,
          customer, customerName, soldAt, shiftId, clientSaleId,
          allowNegativeStock: true,
          syncedFromOffline: true,
          cashPayment: isCredit ? undefined : cashPayment,
          credit: isCredit ? credit : undefined,
          rewardIdentifier,
          io,
        });

        results.push({
          clientSaleId,
          status: isDuplicate ? "duplicate" : "synced",
          orderId: order._id,
          receiptId: receipt?._id || null,
          stockDiscrepancy,
          warnings: warnings || [],
        });
      } catch (error) {
        results.push({ clientSaleId, status: "failed", error: error.message });
      }
    }

    const summary = {
      synced: results.filter((r) => r.status === "synced").length,
      duplicate: results.filter((r) => r.status === "duplicate").length,
      failed: results.filter((r) => r.status === "failed").length,
      discrepancies: results.filter((r) => r.stockDiscrepancy).length,
      warnings: results.flatMap((r) => r.warnings || []),
    };

    logSuccess("offlineSync", "Batch replay complete", { ...summary, warnings: summary.warnings.length });
    res.json({ results, summary });
  } catch (error) {
    next(error);
  }
};
