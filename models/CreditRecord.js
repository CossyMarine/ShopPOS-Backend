// models/CreditRecord.js
import mongoose from "mongoose";

const settlementSchema = new mongoose.Schema({
  amount: { type: Number, required: true },
  method: { type: String, enum: ["cash", "manual_till", "mpesa_till"], required: true },
  reference: { type: String, default: null },
  receivedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  receivedByName: { type: String, default: null },
  // The shift that was open when this money was collected. The cash belongs to
  // THAT shift's drawer, even when the bill was given on credit in an older
  // shift. Null for old settlements and for ones taken by an admin with no
  // open shift (those fall back to the bill's own shift, see shiftController).
  shift: { type: mongoose.Schema.Types.ObjectId, ref: "Shift", default: null },
  paidAt: { type: Date, default: Date.now },
  // Groups the payments from one "Pay all" that was spread across several bills.
  // Null for old settlements.
  batchId: { type: String, default: null },
  // Bill balance right after this payment. Null for old settlements; the
  // history feed works it out for those.
  balanceAfter: { type: Number, default: null },
});

const creditRecordSchema = new mongoose.Schema(
  {
    receipt: { type: mongoose.Schema.Types.ObjectId, ref: "Receipt", required: true, unique: true },
    billId: { type: String, required: true },
    branch: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", required: true },
    customerName: { type: String, required: true, trim: true },
    customerPhone: { type: String, default: null, trim: true },
    dueDate: { type: Date, default: null }, // optional intended pay date
    amount: { type: Number, required: true },
    amountPaid: { type: Number, default: 0 },
    status: { type: String, enum: ["open", "partial", "settled", "voided"], default: "open" },
    cashierName: { type: String, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    settledAt: { type: Date, default: null },
    voidedAt: { type: Date, default: null },
    // Who approved the void (set by voidRequestController).
    voidedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    voidedByName: { type: String, default: null },
    settlements: [settlementSchema],
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

creditRecordSchema.virtual("balance").get(function () {
  return Number((this.amount - this.amountPaid).toFixed(2));
});

creditRecordSchema.index({ branch: 1, status: 1, dueDate: 1 });
creditRecordSchema.index({ customerName: 1 });
creditRecordSchema.index({ "settlements.shift": 1 });
creditRecordSchema.index({ createdBy: 1, createdAt: -1 });   // cashier history
creditRecordSchema.index({ "settlements.receivedBy": 1 });   // "done by" filter

export default mongoose.model("CreditRecord", creditRecordSchema);
