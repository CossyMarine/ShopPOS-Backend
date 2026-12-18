// models/TaxConfigVersion.js
import mongoose from "mongoose";

const regime = (rate, extra = {}) => ({
  enabled: { type: Boolean, default: false },
  rate: { type: Number, default: rate, min: 0, max: 100 },
  from: { type: String, default: "2000-01-01" }, // YYYY-MM-DD, Nairobi
  ...extra,
});

const taxConfigVersionSchema = new mongoose.Schema(
  {
    effectiveFrom: { type: String, required: true, unique: true }, // one version per day
    vat: regime(16, { priceMode: { type: String, enum: ["exclusive", "inclusive"], default: "exclusive" } }),
    tot: regime(1.5, { base: { type: String, enum: ["excl", "incl"], default: "excl" } }),
    inc: regime(30), // Income Tax: enabled false, rate 30
    kraPin: { type: String, default: "" },
    cuSerial: { type: String, default: "" },
    vatThreshold: { type: Number, default: 5_000_000 },
    totFloor: { type: Number, default: 1_000_000 },
    totCeiling: { type: Number, default: 25_000_000 },
    rounding: { type: String, enum: ["two_decimals", "nearest_kes", "floor_kes"], default: "two_decimals" },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

export default mongoose.model("TaxConfigVersion", taxConfigVersionSchema);
