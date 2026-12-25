// Rows the user matched to products from the price list (an external quote
// read into the quote builder, or kept with an uploaded PDF), checked and
// turned into quote lines. Pure: the catalog (priceList) is passed in.

const MAX_QUANTITY = 1_000_000;

const httpError = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const clean = (value, max = 500) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const sameText = (a, b) => clean(a).toLowerCase() === clean(b).toLowerCase();

/**
 * [{ itemKey, brand, quantity, unitPrice, discountPct? }] → [{ itemKey, itemName,
 * brand, unit, quantity, unitPrice, discountPct }]. A row that names no product
 * of the catalog, or has a bad quantity, price or discount, is a 400 that says
 * which row. The same product at the same price twice is one line.
 */
export const cleanRows = (rows, catalog) => {
    const items = [];
    for (const [i, line] of (Array.isArray(rows) ? rows : []).entries()) {
        const where = `Row ${i + 1}`;
        const entry = catalog.find((item) => item.key === clean(line?.itemKey, 100));
        const brand = entry?.brands.find((b) => sameText(b.name, line?.brand));
        if (!entry || !brand) throw httpError(400, `${where}: choose the product it is`);
        const quantity = Number(line?.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_QUANTITY) throw httpError(400, `${where}: quantity must be greater than zero`);
        const unitPrice = Number(line?.unitPrice);
        if (!Number.isFinite(unitPrice) || unitPrice < 0) throw httpError(400, `${where}: price cannot be negative`);
        const discountPct = line?.discountPct === undefined || line.discountPct === "" ? 0 : Number(line.discountPct);
        if (!Number.isFinite(discountPct) || discountPct < 0 || discountPct > 100) throw httpError(400, `${where}: discount must be between 0 and 100`);
        const existing = items.find((item) => item.itemKey === entry.key && item.brand === brand.name && item.unitPrice === round2(unitPrice) && item.discountPct === discountPct);
        if (existing) {
            existing.quantity = round2(existing.quantity + quantity);
            continue;
        }
        items.push({ itemKey: entry.key, itemName: entry.name, brand: brand.name, unit: entry.unit || "", quantity: round2(quantity), unitPrice: round2(unitPrice), discountPct });
    }
    return items;
};
