// An invoice is numbered from its job: <job number>-<n>, e.g. SYD-J-26-0040-1, -2, -3.
// A job has several invoices (deposit, delivery, final) and each needs a number of its own, so the
// job number cannot be the whole of it; it is always the front of it. Pure, so it is tested alone.

/** The next number for a job, skipping any number its invoices already carry (a cancelled invoice keeps its own). */
export const nextInvoiceNumber = (jobNumber, existing = []) => {
    const used = new Set(existing.map((number) => String(number ?? "").toLowerCase()));
    let n = existing.length + 1;
    while (used.has(`${jobNumber}-${n}`.toLowerCase())) n += 1;
    return `${jobNumber}-${n}`;
};

/** What an invoice is called: its own number or, for an old one that never had a number, its job number and its id. */
export const invoiceLabel = (invoice, jobNumber) => invoice.invoiceNumber || `${jobNumber}-${invoice.id}`;
