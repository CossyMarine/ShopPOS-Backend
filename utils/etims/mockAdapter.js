import { EtimsError } from "./errors.js";

let seq = 0;
const failRate = () => Number(process.env.ETIMS_MOCK_FAIL_RATE || 0);

// Every adapter exposes the same 2 functions and returns the same shape.
// Throw EtimsError({ retryable }) on failure.
export default {
  name: "mock",
  async submitSale(p) {
    if (Math.random() < failRate()) throw new EtimsError("Mock provider unavailable");
    seq += 1;
    const n = String(seq).padStart(6, "0");
    return {
      invoiceNo: `MOCK-${n}`, cuSerial: p.seller.cuSerial || "MOCKCU",
      signature: `MOCKSIG${n}`, qrUrl: `https://example.invalid/qr/${p.externalRef}`,
      providerRef: `mock-${p.externalRef}`,
    };
  },
  async submitCreditNote(p) {
    if (Math.random() < failRate()) throw new EtimsError("Mock provider unavailable");
    seq += 1;
    return { invoiceNo: `MOCK-CN-${String(seq).padStart(6, "0")}` };
  },
};
