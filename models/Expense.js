import mongoose from "mongoose";
export default mongoose.model("Expense", new mongoose.Schema({
  branch: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", required: true },
  date: { type: Date, required: true },
  category: { type: String, default: "other",
    enum: ["rent", "utilities", "transport", "marketing", "licenses", "repairs", "bank_charges", "other"] },
  description: { type: String, default: "" },
  amount: { type: Number, required: true, min: 0 },
  deductible: { type: Boolean, default: true },
}, { timestamps: true }));
