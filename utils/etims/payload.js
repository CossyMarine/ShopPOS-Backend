import { lineTax, keDate, r2 } from "../tax.js";

export function buildSalePayload(r, cfg) {
  const date = keDate(r.paidAt);
  const lines = r.items.map((it, i) => {
    const cls = it.vatClass || "standard";
    const t = lineTax({ cls, ve: r.vatEnabled, vr: r.vatRate, pm: r.priceMode, sum: it.lineTotal }, cfg, date);
    const rate = cls !== "standard" ? 0 : r.vatEnabled ? r.vatRate : cfg.vat.enabled && cfg.vat.from <= date ? cfg.vat.rate : 0;
    return {
      seq: i + 1, productId: it.productId ? String(it.productId) : null, name: it.productName,
      qty: it.quantity, unitPrice: it.unitPrice, vatClass: cls, vatRate: rate,
      net: r2(t.net), vat: r2(t.vat), total: r2(t.paid),
    };
  });
  const sum = (f) => r2(lines.reduce((s, l) => s + l[f], 0)); // totals = sum of lines, so they always match
  return {
    externalRef: String(r._id),          // idempotency key: the vendor should de-duplicate on this
    invoiceRef: r.billId,
    issuedAt: r.paidAt.toISOString(),
    seller: { pin: cfg.kraPin, cuSerial: cfg.cuSerial },
    customer: { name: r.customerName || null, pin: null }, // POS does not capture customer PINs yet
    paymentMethod: r.paymentMethod || null,
    isCredit: r.status === "credit",
    currency: "KES",
    lines,
    totals: { net: sum("net"), vat: sum("vat"), total: sum("total") },
  };
}

export const buildCreditNotePayload = (r, cfg) => ({
  externalRef: `${r._id}:credit`,
  originalInvoiceNo: r.etims.invoiceNo,
  originalInvoiceRef: r.billId,
  issuedAt: (r.voidedAt || new Date()).toISOString(),
  reason: r.voidReason || "Sale voided",
  seller: { pin: cfg.kraPin, cuSerial: cfg.cuSerial },
  currency: "KES",
  total: r.etims.sentTotal,
});
