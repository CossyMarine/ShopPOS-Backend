import { EtimsError } from "./errors.js";

// TODO from the vendor docs: base URL, auth method, endpoints, field names,
// tax type codes (standard/zero/exempt), unit and item classification codes,
// payment type codes, and whether they de-duplicate on externalRef.
export default {
  name: "vendor",
  async submitSale(p) {
    // 1. map p (see payload.js) to the vendor's request body
    // 2. POST it with a timeout
    // 3. network error or 5xx -> throw new EtimsError(msg)               (retried)
    //    validation error (4xx) -> throw new EtimsError(msg, { retryable: false })
    // 4. return { invoiceNo, cuSerial, signature, qrUrl, providerRef }
    throw new EtimsError("Vendor adapter not implemented", { retryable: false });
  },
  async submitCreditNote(p) {
    // return { invoiceNo }
    throw new EtimsError("Vendor adapter not implemented", { retryable: false });
  },
};
