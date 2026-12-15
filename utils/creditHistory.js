// utils/creditHistory.js
const round2 = (n) => Number(Number(n).toFixed(2));

export const METHOD_LABEL = { cash: "Cash", manual_till: "Till", mpesa_till: "M-Pesa" };
const TYPE_LABEL = { given: "Credit given", payment: "Payment received", voided: "Bill voided" };

// "2026-12-05" -> Kenya day bounds. No dates given = last 30 days.
export const parseRange = (from, to) => {
  const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
  let start = ok(from) ? new Date(`${from}T00:00:00.000+03:00`) : null;
  let end = ok(to) ? new Date(`${to}T23:59:59.999+03:00`) : null;
  if (!start && !end) {
    end = new Date();
    start = new Date(end.getTime() - 30 * 864e5);
  }
  return { start, end };
};

// Flattens credit records into one event list: given / payment / voided.
export const buildCreditEvents = (records) => {
  const events = [];
  for (const r of records) {
    const base = {
      creditId: String(r._id),
      billId: r.billId,
      receiptId: r.receipt ? String(r.receipt) : null,
      customerName: r.customerName,
      customerPhone: r.customerPhone || null,
      branchId: String(r.branch?._id || r.branch),
      branchName: r.branch?.name || null,
      creditStatus: r.status,
    };

    events.push({
      ...base,
      id: `${r._id}:given`,
      type: "given",
      at: r.createdAt,
      amount: round2(r.amount),
      method: null,
      reference: null,
      by: r.createdBy ? String(r.createdBy) : null,
      byName: r.cashierName || null,
      shift: null,
      batchId: null,
      balanceAfter: round2(r.amount),
      dueDate: r.dueDate || null,
    });

    let running = round2(r.amount);
    for (const s of r.settlements || []) {
      running = typeof s.balanceAfter === "number" ? s.balanceAfter : round2(running - s.amount);
      events.push({
        ...base,
        id: `${r._id}:${s._id}`,
        type: "payment",
        at: s.paidAt,
        amount: round2(s.amount),
        method: s.method,
        reference: s.reference || null,
        by: s.receivedBy ? String(s.receivedBy) : null,
        byName: s.receivedByName || null,
        shift: s.shift ? String(s.shift) : null,
        batchId: s.batchId || null,
        balanceAfter: Math.max(0, running),
        dueDate: null,
      });
    }

    if (r.voidedAt) {
      events.push({
        ...base,
        id: `${r._id}:voided`,
        type: "voided",
        at: r.voidedAt,
        amount: round2(r.amount),
        method: null,
        reference: null,
        by: r.voidedBy ? String(r.voidedBy) : null,
        byName: r.voidedByName || null,
        shift: null,
        batchId: null,
        balanceAfter: null,
        dueDate: null,
      });
    }
  }
  return events;
};

// Totals. Voided bills stop counting as given/collected (same rule as the rest of the app).
export const summarizeEvents = (events) => {
  const s = { given: 0, givenCount: 0, collected: 0, collectedCount: 0, cash: 0, manual_till: 0, mpesa_till: 0, voidedCount: 0 };
  for (const e of events) {
    if (e.type === "voided") { s.voidedCount += 1; continue; }
    if (e.creditStatus === "voided") continue;
    if (e.type === "given") { s.given += e.amount; s.givenCount += 1; }
    else if (e.type === "payment") {
      s.collected += e.amount;
      s.collectedCount += 1;
      s[e.method] += e.amount;
    }
  }
  for (const k of ["given", "collected", "cash", "manual_till", "mpesa_till"]) s[k] = round2(s[k]);
  return s;
};

const cell = (v) => {
  let s = String(v ?? "");
  if (/^[=+\-@]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const eventsToCsv = (events) => {
  const kenya = (d) => new Date(d).toLocaleString("en-KE", { timeZone: "Africa/Nairobi" });
  const head = ["Date & time (EAT)", "Event", "Customer", "Phone", "Bill", "Branch", "Amount (KES)", "Method", "Reference", "Done by", "Payment batch", "Balance after (KES)", "Credit status"];
  const rows = events.map((e) => [
    kenya(e.at), TYPE_LABEL[e.type], e.customerName, e.customerPhone, e.billId, e.branchName,
    e.amount, METHOD_LABEL[e.method] || "", e.reference, e.byName, e.batchId, e.balanceAfter, e.creditStatus,
  ]);
  return "\uFEFF" + [head, ...rows].map((r) => r.map(cell).join(",")).join("\r\n");
};
