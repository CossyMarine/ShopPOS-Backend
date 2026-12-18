import mock from "./mockAdapter.js";

// Register the vendor here once you have one: if (p === "acme") return acme;
export function getAdapter() {
  const p = (process.env.ETIMS_PROVIDER || "none").toLowerCase();
  if (p === "none") return null;
  if (p === "mock") {
    if (process.env.NODE_ENV === "production" && process.env.ETIMS_ALLOW_MOCK !== "1") {
      throw new Error("The mock eTIMS adapter is blocked in production: it would put fake CU numbers on real receipts.");
    }
    return mock;
  }
  throw new Error(`Unknown ETIMS_PROVIDER "${p}". Register it in utils/etims/index.js`);
}
