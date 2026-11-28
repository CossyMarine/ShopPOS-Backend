// utils/finalizeSale.js
import mongoose from "mongoose";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import Receipt from "../models/Receipt.js";
import Branch from "../models/Branch.js";
import CreditRecord from "../models/CreditRecord.js";
import User from "../models/User.js";
import RewardTransaction from "../models/RewardTransaction.js";
import AdminSettings from "../models/AdminSettings.js";
import { generateReceiptForOrder } from "./generateReceipt.js";
import { deductStockFIFO } from "./productStock.js";
import { buildOrderVat } from "./vat.js";
import { notFound, badRequest } from "./AppError.js";
import { loadLivePromotions, applyPromotionToLine } from "./promotionEngine.js";
import {
  creditCashback,
  computeCashback,
  applyRewardRedemption,
  findCustomerByIdentifier,
} from "./walletPayments.js";
import { canonicalName, parseDueDate } from "../controllers/creditController.js";

const round2 = (n) => Number(Number(n).toFixed(2));

// The single place a sale actually gets written to the database — shared by
// the live checkout endpoint (createOrder) and the offline batch-sync
// endpoint (syncOfflineOrders), so pricing, promo application, FIFO
// deduction and receipt generation can never drift between the two paths.
//
// clientSaleId is the idempotency key. If it's provided and an order with
// that key already exists, this returns the EXISTING order/receipt instead
// of processing anything again — this is what makes it safe for a flaky
// connection to retry the same sale as many times as it needs to.
//
// allowNegativeStock should only ever be true from the offline sync path —
// see the comment on deductStockFIFO for why.
//
// OFFLINE PAYMENT (offline sync only). Exactly one of these is set:
//
//   cashPayment: {
//     amountPaid,       // legacy: full total (kept so old queued sales still sync)
//     cashAmount,       // bill portion paid in cash
//     tillAmount,       // bill portion paid to the till
//     cashReceived,     // cash physically handed over (for real change)
//     rewardAmount,     // bill portion paid with reward points
//     rewardIdentifier, // customer email/phone whose points are redeemed
//   }
//   credit: { customerName, customerPhone, dueDate } — bill given on credit
//
// When present, the receipt is settled in the SAME transaction as its
// creation — mirroring payCombo / payOnCredit for a live sale — instead of
// landing as an unpaid receipt waiting for a second online-only call that
// offline mode has no way to make. M-Pesa prompt still needs a live
// connection, so it never reaches here.
//
// rewardIdentifier (top level): optional email/phone of a registered
// customer who should EARN points on this sale (the live flow's
// "add-reward" step after payment).
//
// PACK LINES (carton / box / bale):
// A line may carry { packId, packCount }. The client only says "2 cartons";
// the server works out the rest from the product's own pack data:
//   - line.quantity  = packCount × pack.qty   (the ledger stays in PIECES, so
//                      FIFO stock, cost, profit, voids and analytics all keep
//                      working with no changes)
//   - line.lineTotal = packCount × pack price (the pack's own price, or
//                      pieces × piece price when the pack has no price),
//                      after any promotion — promotions apply per pack sold
//   - line.unitPrice = lineTotal ÷ pieces     (price per piece)
// packId / packName / packQty / packCount are kept on the line so receipts
// can show "2 × Carton of 12".
//
// PORTION LINES (½ kg, ¼ kg, half bar...):
// A line may carry { portionId, portionCount }. Same idea as packs, but for
// selling LESS than the base unit:
//   - line.quantity  = portionCount × portion.qty (BASE units, e.g. 2 × ¼ kg = 0.5 kg,
//                      so FIFO stock, cost and profit keep working unchanged)
//   - line.lineTotal = portionCount × portion price, after any promotion —
//                      promotions apply per portion sold
//   - line.unitPrice = lineTotal ÷ base units (price per base unit)
// portionId / portionName / portionQty / portionCount are kept on the line so
// receipts can show "2 × ¼ kg".
export const finalizeSale = async ({
  items,
  branch,
  cashierId,
  customer,
  customerName,
  soldAt,
  shiftId,       // explicit shift id for offline sales; undefined = "look up whatever's open now" (live sale behavior)
  clientSaleId,
  allowNegativeStock = false,
  syncedFromOffline = false,
  cashPayment,   // offline sync only — see header
  credit,        // offline sync only — see header
  rewardIdentifier, // offline sync only — customer to earn points
  io,
}) => {
  if (!items || items.length === 0) {
    throw badRequest("Cart must have at least one item");
  }

  // Idempotent replay: same clientSaleId that already landed → hand back
  // what was already created, don't touch stock or payment a second time.
  if (clientSaleId) {
    const existing = await Order.findOne({ clientSaleId });
    if (existing) {
      const receipt = await Receipt.findOne({ order: existing._id });
      return {
        order: existing,
        receipt,
        isDuplicate: true,
        stockDiscrepancy: existing.stockDiscrepancy,
        warnings: [],
      };
    }
  }

  const session = await mongoose.startSession();
  let order, receipt, stockDiscrepancy = false, creditRecord = null;
  const warnings = [];

  try {
    await session.withTransaction(async () => {
      // A transaction can be retried by Mongo — start each attempt clean.
      warnings.length = 0;
      creditRecord = null;
      stockDiscrepancy = false;

      const settings = await AdminSettings.getSettings();
      const livePromotions = await loadLivePromotions(branch);

      for (const line of items) {
        if (!line.productId) {
          line.vatClass = "standard";
          continue;
        }
        const product = await Product.findById(line.productId).session(session);
        if (!product) throw notFound(`Product: ${line.productName}`);

        // ---- Pack line: turn "N packs" into pieces ----
        let pack = null;
        let packCount = 0;
        if (line.packId) {
          packCount = Number(line.packCount);
          if (!Number.isInteger(packCount) || packCount < 1) {
            throw badRequest(`Invalid pack quantity for ${line.productName}`);
          }
          pack = (product.packs || []).find((k) => String(k._id) === String(line.packId)) || null;

          // A live sale must match a pack that exists right now. An offline
          // sale already happened, so if the pack was edited or removed
          // since, fall back to the pack size the till rang it up with.
          if (!pack && !syncedFromOffline) {
            throw badRequest(`${line.productName}: that pack no longer exists. Refresh the catalog and try again.`);
          }
          const packQty = pack ? pack.qty : Number(line.packQty);
          if (!(packQty > 1)) throw badRequest(`${line.productName}: invalid pack size`);

          line.packName = pack ? pack.name : line.packName;
          line.packQty = packQty;
          line.packCount = packCount;
          line.quantity = packCount * packQty; // the ledger stays in pieces
        }

        // ---- Portion line: "N portions" -> base units (e.g. 2 × ¼ kg = 0.5 kg) ----
        let portion = null;
        let portionCount = 0;
        if (line.portionId) {
          portionCount = Number(line.portionCount);
          if (!Number.isInteger(portionCount) || portionCount < 1) {
            throw badRequest(`Invalid portion quantity for ${line.productName}`);
          }
          portion = (product.portions || []).find((k) => String(k._id) === String(line.portionId)) || null;
          if (!portion && !syncedFromOffline) {
            throw badRequest(`${line.productName}: that portion no longer exists. Refresh the catalog and try again.`);
          }
          const portionQty = portion ? portion.qty : Number(line.portionQty);
          if (!(portionQty > 0)) throw badRequest(`${line.productName}: invalid portion size`);
          line.portionName = portion ? portion.name : line.portionName;
          line.portionQty = portionQty;
          line.portionCount = portionCount;
          line.quantity = Number((portionCount * portionQty).toFixed(3)); // ledger stays in BASE units
        }

        const { avgCostPerUnit, shortfall } = await deductStockFIFO(product, line.quantity, {
          session,
          allowNegative: allowNegativeStock,
        });
        if (shortfall > 0) stockDiscrepancy = true;

        line.costPriceAtSale = avgCostPerUnit;
        line.vatClass = product.vatClass || "standard";

        // A live sale prices off whatever's true RIGHT NOW — that's what
        // "live" means. An offline sale already happened at a specific
        // moment in the past; re-pricing it against promotions/prices that
        // are live NOW (at sync time, possibly days later) would silently
        // change what the customer was actually charged in the shop. So
        // offline-synced lines keep exactly the price they were rung up
        // at — only a genuinely live checkout gets the fresh server-side
        // promo/price computation.
        if (!syncedFromOffline) {
          if (pack) {
            // The pack's own price, or pieces × piece price when it has none.
            // A promotion applies per pack sold (a "KES 50 off" takes 50 off
            // each carton, not off each piece inside it).
            const packPrice = pack.price ?? pack.qty * product.sellingPrice;
            const priced = applyPromotionToLine(livePromotions, product, packCount, packPrice);
            line.originalUnitPrice = Number((packPrice / pack.qty).toFixed(4));            // per piece
            line.unitPrice = Number((priced.lineTotal / line.quantity).toFixed(4));        // per piece
            line.lineTotal = priced.lineTotal;                                             // exact pack total
            line.promotionApplied = priced.promotionApplied;
            line.promotionName = priced.promotionName;
            line.discountAmount = priced.discountAmount;
          } else if (portion) {
            // The portion's own price. Promotions apply per portion sold.
            const priced = applyPromotionToLine(livePromotions, product, portionCount, portion.price);
            line.originalUnitPrice = Number((portion.price / portion.qty).toFixed(4)); // per base unit
            line.unitPrice = Number((priced.lineTotal / line.quantity).toFixed(4));    // per base unit
            line.lineTotal = priced.lineTotal;
            line.promotionApplied = priced.promotionApplied;
            line.promotionName = priced.promotionName;
            line.discountAmount = priced.discountAmount;
          } else {
            const priced = applyPromotionToLine(livePromotions, product, line.quantity, product.sellingPrice);
            line.originalUnitPrice = product.sellingPrice;
            line.unitPrice = priced.unitPrice;
            line.lineTotal = priced.lineTotal;
            line.promotionApplied = priced.promotionApplied;
            line.promotionName = priced.promotionName;
            line.discountAmount = priced.discountAmount;
          }
        }
      }

      const rungUpTotal = items.reduce((sum, i) => sum + i.lineTotal, 0);
      const { vatEnabled, vatRate, priceMode, subtotal, vatAmount, totalDue } = buildOrderVat(items, settings.vat);

      const created = await Order.create(
        [{
          cashier: cashierId,
          branch,
          items,
          subtotal: settings.vat?.enabled ? subtotal : rungUpTotal,
          vatEnabled,
          vatRate,
          priceMode,
          vatAmount,
          totalDue,
          source: "staff",
          status: "completed",
          customer: customer || null,
          customerName: customerName || null,
          clientSaleId: clientSaleId || null,
          soldAt: soldAt ? new Date(soldAt) : new Date(),
          syncedFromOffline,
          stockDiscrepancy,
        }],
        { session }
      );
      order = created[0];

      receipt = await generateReceiptForOrder(order, { session, shift: shiftId });

      if (credit) {
        // =====================================================
        // Offline CREDIT sale — mirrors payOnCredit
        // =====================================================
        const typed = String(credit.customerName || "").trim();
        if (!typed) throw badRequest("Customer name is required for credit");

        // The goods already left the shop, so never strand the sale if credit
        // was switched off since — record it and flag it for a manager.
        const branchDoc = await Branch.findById(branch).select("allowCredit").session(session);
        if (!branchDoc?.allowCredit) {
          warnings.push(`Credit is not enabled for this branch — ${receipt.billId} was recorded anyway`);
        }

        const name = await canonicalName(cashierId, typed);
        const phone = String(credit.customerPhone || "").trim() || null;

        receipt.status = "credit";
        receipt.paymentMethod = "credit";
        receipt.creditCustomerName = name;
        receipt.creditCustomerPhone = phone;
        receipt.paidAt = order.soldAt; // the day the goods left
        // The "credit" entry records the sale, not money received. amountPaid stays 0.
        receipt.payments.push({
          amount: receipt.totalDue,
          method: "credit",
          reference: `Credit — ${name}`,
          paidBy: cashierId,
          paidAt: order.soldAt,
        });
        await receipt.save({ session });

        [creditRecord] = await CreditRecord.create(
          [{
            receipt: receipt._id,
            billId: receipt.billId,
            branch,
            customerName: name,
            customerPhone: phone,
            dueDate: parseDueDate(credit.dueDate),
            amount: receipt.totalDue,
            cashierName: receipt.cashierName,
            createdBy: cashierId,
          }],
          { session }
        );
      } else if (cashPayment) {
        // =====================================================
        // Offline CASH / TILL / BOTH / REWARD sale — mirrors payCombo
        // =====================================================
        const paidAtSale = order.soldAt; // the actual moment of sale, not sync time
        const redeemIdentifier = String(cashPayment.rewardIdentifier || "").trim();
        const rewardRequested = round2(Number(cashPayment.rewardAmount) || 0);

        // 1) Reward leg first — needs the customer's own points balance.
        //    The sale already happened, so a missing customer or too few
        //    points never fails it: whatever can't be redeemed is left as an
        //    unpaid balance (receipt = "partial") and flagged in `warnings`.
        let rewardApplied = 0;
        if (rewardRequested > 0) {
          const customerDoc = redeemIdentifier
            ? await findCustomerByIdentifier(redeemIdentifier).session(session)
            : null;

          if (!customerDoc) {
            warnings.push(`${receipt.billId}: reward customer not found — KES ${rewardRequested} left unpaid`);
          } else {
            const pointValue = settings.reward?.pointValueKes || 1;
            const wanted = Math.ceil(rewardRequested / pointValue);
            const have = customerDoc.walletPoints || 0;
            const pointsToRedeem = Math.min(wanted, have);

            if (pointsToRedeem < wanted) {
              warnings.push(`${receipt.billId}: ${customerDoc.fullName} had only ${have} points — shortfall left unpaid`);
            }
            if (pointsToRedeem > 0) {
              // No `io` here: we're inside a transaction, emit after commit.
              const redeemed = await applyRewardRedemption({
                receipt,
                user: customerDoc,
                pointsToRedeem,
                session,
              });
              rewardApplied = redeemed.kesApplied;
            }
          }
        }
        const shortfall = Math.max(round2(rewardRequested - rewardApplied), 0);

        // 2) Cash / till legs — the server's total is the authority.
        //    Older queued sales have no tillAmount, so they stay 100% cash.
        const remaining = round2(receipt.totalDue - (receipt.amountPaid || 0));
        const tillLeg = Math.min(Math.max(Number(cashPayment.tillAmount) || 0, 0), remaining);
        const cashLeg = Math.max(round2(remaining - tillLeg - shortfall), 0);

        // Real change from the cash actually tendered. Old queued sales have
        // no cashReceived, so they fall back to "exact cash" (change 0).
        const tendered = Number(cashPayment.cashReceived) || cashLeg;
        const changeGiven = cashLeg > 0 ? round2(Math.max(tendered - cashLeg, 0)) : 0;

        if (cashLeg > 0) {
          receipt.cashAmount = cashLeg;
          receipt.payments.push({ amount: cashLeg, method: "cash", paidBy: cashierId, paidAt: paidAtSale });
        }
        if (tillLeg > 0) {
          receipt.tillAmount = tillLeg;
          receipt.payments.push({ amount: tillLeg, method: "manual_till", paidBy: cashierId, paidAt: paidAtSale });
        }

        // Cashback only on real money legs, and only if the bill has a
        // registered customer (same rule as the live flow).
        if (cashLeg + tillLeg > 0) {
          await creditCashback(receipt, cashLeg + tillLeg, { session });
        }

        const totalPaid = round2(receipt.payments.reduce((sum, p) => sum + p.amount, 0));
        const methods = [...new Set(receipt.payments.map((p) => p.method))];

        receipt.amountPaid = totalPaid;
        receipt.changeGiven = changeGiven;
        receipt.paymentMethod = methods.length === 1 ? methods[0] : "both";
        receipt.status = totalPaid >= receipt.totalDue - 0.005 ? "paid" : "partial";
        if (receipt.status === "paid") receipt.paidAt = paidAtSale;

        // 3) Optional: staff typed a customer to EARN points (the live
        //    flow's add-reward step). Skipped if the bill already has a
        //    registered customer — creditCashback above already paid them.
        const earnIdentifier = String(rewardIdentifier || "").trim();
        if (earnIdentifier && !receipt.customer && settings.reward?.enabled) {
          const earner = await findCustomerByIdentifier(earnIdentifier).session(session);
          if (!earner) {
            warnings.push(`${receipt.billId}: no customer found for "${earnIdentifier}" — points not added`);
          } else {
            // Same basis as the live add-reward call: the bill total.
            const { points, kes } = computeCashback(receipt.totalDue, settings);
            if (points > 0) {
              await User.findByIdAndUpdate(earner._id, { $inc: { walletPoints: points } }, { session });
              await RewardTransaction.create(
                [{
                  user: earner._id,
                  type: "earn",
                  points,
                  kesEquivalent: kes,
                  receipt: receipt._id,
                  note: `Offline sale ${receipt.billId} — points added by staff`,
                  createdBy: cashierId,
                }],
                { session }
              );
              receipt.rewardPointsEarned = (receipt.rewardPointsEarned || 0) + points;
            }
          }
        }

        await receipt.save({ session });
      }
    });
  } finally {
    await session.endSession();
  }

  if (io) {
    const room = `branch:${branch}`;
    io.to(room).emit("sale:created", { order, receipt });
    io.to(room).emit(receipt?.status === "paid" ? "receipt:paid" : "receipt:updated", receipt);
    if (creditRecord) io.emit("credit:created", creditRecord);
  }

  return { order, receipt, isDuplicate: false, stockDiscrepancy, warnings };
};
