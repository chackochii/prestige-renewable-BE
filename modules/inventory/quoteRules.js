// The supplier's quote on a purchase order, checked before it is saved. Pure,
// so the rules can be tested on their own (tests/poQuote.test.js).
//
// A quote request goes to the supplier with the products and quantities. When
// their quote comes back, the office types in each product's unit price (ex
// GST), can change any quantity and can take off a product the supplier can't
// supply. What jobs asked for that is no longer ordered goes back to To order
// (the line's allocations are cut back, the newest first); extra quantity is
// stock for the warehouse. A line remembers what the jobs asked for when the
// quote was requested (askedAllocations), so raising a quantity again later
// takes the jobs' units back first - as far as no other order has taken them.

export const GST_RATE_PCT = 10;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const q3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

/** GST on an ex-GST amount, and the total with it. */
export const withGst = (amountExGst) => {
    const gst = round2((Number(amountExGst) || 0) * (GST_RATE_PCT / 100));
    return { gst, totalIncGst: round2((Number(amountExGst) || 0) + gst) };
};

/** A line's allocations cut back to `quantity`, keeping the earliest ones (the order they were allocated in). */
export const trimAllocations = (allocations = [], quantity) => {
    const out = [];
    let left = q3(quantity);
    for (const a of allocations) {
        if (left <= 0) break;
        const take = q3(Math.min(Number(a.quantity) || 0, left));
        if (take > 0) out.push({ ...a, quantity: take });
        left = q3(left - take);
    }
    return out;
};

/** What the jobs asked of a line when the quote was requested: [{ requestId, quantity }]. */
export const askedOf = (line) =>
    (Array.isArray(line?.askedAllocations) && line.askedAllocations.length ? line.askedAllocations : line?.allocations ?? [])
        .filter((a) => a?.requestId && Number(a.quantity) > 0)
        .map((a) => ({ requestId: Number(a.requestId), quantity: q3(a.quantity) }));

/**
 * The quote typed in, against the order's lines → { errors } or { input } for the
 * order's line check: [{ productId, quantity, unitCost, askedAllocations, allocations: [{ requestId, quantity, fit }] }].
 * fit: take what is still free of the request, up to the quantity (another order may have taken some since).
 * quoted: [{ lineId, quantity, unitCost }] - one per line kept; a line not listed is taken off.
 */
export function quoteInput(lines = [], quoted) {
    if (!Array.isArray(quoted) || !quoted.length) return { errors: [{ field: "lines", message: "Keep at least one product on the order." }] };
    const byId = new Map(lines.map((l) => [Number(l.lineId), l]));
    const seen = new Set();
    const errors = [];
    const input = [];
    for (const [i, raw] of quoted.entries()) {
        const line = byId.get(Number(raw?.lineId));
        const name = line ? `"${line.label || line.name}"` : `Line ${i + 1}`;
        if (!line) {
            errors.push({ field: `lines.${i}`, message: `${name} is not on this order.` });
            continue;
        }
        if (seen.has(line.lineId)) {
            errors.push({ field: `lines.${i}`, message: `${name} is listed twice.` });
            continue;
        }
        seen.add(line.lineId);
        const quantity = Number(raw.quantity);
        const unitCost = raw.unitCost === "" || raw.unitCost === null || raw.unitCost === undefined ? NaN : Number(raw.unitCost);
        if (!Number.isFinite(quantity) || quantity <= 0) errors.push({ field: `lines.${i}.quantity`, message: `${name}: enter a quantity above 0, or take the product off.` });
        else if (line.trackSerials && !Number.isInteger(quantity)) errors.push({ field: `lines.${i}.quantity`, message: `${name} is ordered in whole units.` });
        if (!Number.isFinite(unitCost) || unitCost <= 0) errors.push({ field: `lines.${i}.unitCost`, message: `${name}: enter the supplier's unit price (ex GST).` });
        if (errors.length) continue;
        input.push({
            productId: line.productId,
            quantity: q3(quantity),
            unitCost: round2(unitCost),
            askedAllocations: askedOf(line),
            allocations: trimAllocations(askedOf(line), quantity).map((a) => ({ requestId: a.requestId, quantity: a.quantity, fit: true })),
        });
    }
    return errors.length ? { errors } : { input };
}

/**
 * What the change does to the jobs, from the lines before and after: for each kept
 * line, what goes back to To order, what is taken back for the jobs and what is
 * extra stock; and the lines taken off.
 */
export function quoteEffects(lines = [], after = []) {
    const kept = new Map(after.map((l) => [Number(l.productId), l]));
    const out = { backToOrder: [], backForJobs: [], extraStock: [], removed: [] };
    for (const line of lines) {
        const allocated = q3((line.allocations ?? []).reduce((s, a) => s + Number(a.quantity || 0), 0));
        const now = kept.get(Number(line.productId));
        if (!now) {
            out.removed.push({ label: line.label || line.name, quantity: Number(line.quantity), backToOrder: allocated });
            continue;
        }
        const nowAllocated = q3(now.allocations.reduce((s, a) => s + Number(a.quantity || 0), 0));
        if (nowAllocated < allocated) out.backToOrder.push({ label: line.label || line.name, quantity: q3(allocated - nowAllocated) });
        if (nowAllocated > allocated) out.backForJobs.push({ label: line.label || line.name, quantity: q3(nowAllocated - allocated) });
        if (now.quantity > nowAllocated && now.quantity > Number(line.quantity)) out.extraStock.push({ label: line.label || line.name, quantity: q3(now.quantity - Math.max(nowAllocated, Number(line.quantity))) });
    }
    return out;
}
