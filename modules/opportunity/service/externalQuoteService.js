// An external quote (a supplier's or another installer's quote, as a digitally
// created PDF) read into the quote builder.
//
// No AI is involved: the PDF's own text is read with its position on the page,
// the table of items is found by its header row (Description / Qty / Unit price
// / Amount …) and each row is split into the header's columns. The reading is
// only a proposal — nothing is saved by it. The user matches every row to a
// product in the inventory price list, checks the numbers and approves; only
// then does `applyExternalQuote` put the lines on the quote's draft.
//
// A scanned PDF (a picture of a page) has no text to read, and a layout with
// no recognisable header row falls back to reading lines that end in numbers —
// both say so, rather than guessing.

import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import storage from "../../../utils/storage.js";
import { priceList } from "../../inventory/service/productService.js";
import { extensionOf, MIME_BY_EXTENSION } from "./leadAttachmentService.js";
import { recordSystemEvent } from "./leadWorkflowService.js";
import { assertEditable, findQuote, loadQuoteFor, presentQuote } from "./quoteService.js";

const { Opportunity, Document, QuoteItem, sequelize } = db;

const httpError = (status, message) => Object.assign(new Error(message), { status });

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_PAGES = 30;
const MAX_ROWS = 200;
const MAX_QUANTITY = 1_000_000;

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const clean = (value, max = 500) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const sameText = (a, b) => clean(a).toLowerCase() === clean(b).toLowerCase();

// ---- Reading the text with its positions ---------------------------------------

let pdfjs = null;
const loadPdfjs = async () => {
    pdfjs ||= await import("pdfjs-dist/legacy/build/pdf.mjs");
    return pdfjs;
};

/** The PDF's text as lines of cells: [[{ x0, x1, text }]] per page, top to bottom. */
const readPages = async (bytes) => {
    const { getDocument } = await loadPdfjs();
    let task;
    let pdf;
    try {
        task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, isEvalSupported: false, verbosity: 0 });
        pdf = await task.promise;
    } catch {
        throw httpError(422, "This PDF could not be opened — it may be damaged or password protected");
    }
    const pages = [];
    try {
        for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n += 1) {
            const page = await pdf.getPage(n);
            const content = await page.getTextContent();
            pages.push(groupLines(content.items));
        }
    } finally {
        await task.destroy();
    }
    return pages;
};

const LINE_TOLERANCE = 3; // points: text this close in height is one line
const CELL_GAP = 6; // points: text closer than this runs on in the same cell

/** pdf.js text items → lines (top first), each a list of cells (left first). */
const groupLines = (items) => {
    const pieces = items
        .filter((item) => item.str && item.str.trim() !== "")
        .map((item) => ({ x0: item.transform[4], x1: item.transform[4] + item.width, y: item.transform[5], text: item.str }));
    pieces.sort((a, b) => b.y - a.y || a.x0 - b.x0);

    const rows = [];
    for (const piece of pieces) {
        const row = rows.find((r) => Math.abs(r.y - piece.y) <= LINE_TOLERANCE);
        if (row) row.pieces.push(piece);
        else rows.push({ y: piece.y, pieces: [piece] });
    }
    rows.sort((a, b) => b.y - a.y);

    return rows.map((row) => {
        row.pieces.sort((a, b) => a.x0 - b.x0);
        const cells = [];
        for (const piece of row.pieces) {
            const last = cells[cells.length - 1];
            if (last && piece.x0 - last.x1 <= CELL_GAP) {
                const joined = piece.x0 - last.x1 > 0.5 || /\s$/.test(last.text) ? " " : "";
                last.text = `${last.text}${joined}${piece.text}`;
                last.x1 = Math.max(last.x1, piece.x1);
            } else {
                cells.push({ x0: piece.x0, x1: piece.x1, text: piece.text });
            }
        }
        return cells.map((cell) => ({ ...cell, text: clean(cell.text, 400) }));
    });
};

// ---- Numbers ---------------------------------------------------------------------

const MONEY = /^\(?-?\$?\s*\d{1,3}(?:,\d{3})*(?:\.\d+)?\)?$|^\(?-?\$?\s*\d+(?:\.\d+)?\)?$/;

/** "$1,234.50" → 1234.5; "(12.00)" → -12; anything else → null. */
const toNumber = (text) => {
    const raw = String(text ?? "").trim().replace(/\s+/g, "");
    if (!raw || !MONEY.test(raw)) return null;
    const negative = raw.startsWith("(") || raw.startsWith("-") || raw.startsWith("$-");
    const value = Number(raw.replace(/[()$,\-]/g, ""));
    return Number.isFinite(value) ? (negative ? -value : value) : null;
};

/** A quantity cell may carry its unit: "10", "10 ea", "1.5 m". → { quantity, unit } */
const toQuantity = (text) => {
    const m = String(text ?? "").trim().match(/^(\d+(?:\.\d+)?)\s*([a-zA-Z.]{0,10})$/);
    if (!m) return null;
    return { quantity: Number(m[1]), unit: m[2] || "" };
};

// ---- Finding the table -------------------------------------------------------------

// A header cell → the column it names.
const COLUMN_WORDS = [
    ["description", /^(description|item|items|product|products|details?|particulars|item description|product description|goods)\b/i],
    ["code", /^(code|sku|part\s*(no|number|#)?|item\s*(no|code|#)|model)\b/i],
    ["price", /^(unit price|price|rate|each|unit cost|cost|unit rate)\b/i],
    ["amount", /^(amount|line total|total|ext|extended|net|subtotal|sub total)/i],
    ["discount", /^(disc|discount)\b/i],
    ["quantity", /^(qty|quantity)(\s|$)/i],
    ["index", /^(#|no\.?|line|ln|item no\.?)$/i], // a row number: not read
    ["unit", /^(uom|unit of measure|units?)$/i],
];

const columnOf = (text) => {
    const t = clean(text, 60);
    for (const [name, pattern] of COLUMN_WORDS) if (pattern.test(t)) return name;
    return null;
};

/** The header row: a line with a description column and at least two of the others. */
const findHeader = (lines, from = 0) => {
    for (let i = from; i < lines.length; i += 1) {
        const columns = lines[i].map((cell) => ({ ...cell, column: columnOf(cell.text) })).filter((c) => c.column);
        const names = new Set(columns.map((c) => c.column));
        const numeric = ["quantity", "price", "amount"].filter((name) => names.has(name)).length;
        if (names.has("description") && numeric >= 2) {
            // One column name only once: keep the first cell that names it.
            const seen = new Set();
            const unique = columns.filter((c) => (seen.has(c.column) ? false : seen.add(c.column)));
            return { index: i, columns: unique };
        }
    }
    return null;
};

const TOTAL_LABEL = /^(sub\s*-?\s*total|total|gst|g\.s\.t|tax|vat|amount due|balance|grand total|total (incl|inc|ex|due|amount|price|payable)|less|discount|deposit|rounding|shipping|freight|delivery)\b/i;
// A totals line has a short label ("Subtotal", "GST 10%") — an item's description is longer.
const isTotalsLine = (cells) => cells.some((c) => c.text.length <= 30 && TOTAL_LABEL.test(c.text));

const NUMERIC_COLUMNS = new Set(["quantity", "price", "amount", "discount"]);

/**
 * Which header column a cell belongs to. A column runs from its header's left
 * edge to the next header's; text is placed by where it starts, but a number
 * that starts in one column and ends in the next (right-aligned under a
 * narrow header) belongs to the one it ends in.
 */
const assign = (cell, header) => {
    const columns = header.columns;
    const TOLERANCE = 3;
    const regionOf = (x) => {
        let index = 0;
        for (let i = 0; i < columns.length; i += 1) if (columns[i].x0 - TOLERANCE <= x) index = i;
        return index;
    };
    const left = regionOf(cell.x0);
    const right = regionOf(cell.x1 - 1);
    if (left === right) return columns[left].column;
    return toNumber(cell.text) !== null && NUMERIC_COLUMNS.has(columns[right].column) ? columns[right].column : columns[left].column;
};

const emptyRow = () => ({ description: "", code: "", quantityText: "", unitText: "", priceText: "", discountText: "", amountText: "" });

const fillRow = (cells, header) => {
    const row = emptyRow();
    for (const cell of cells) {
        const column = assign(cell, header);
        if (column === "index") continue;
        if (column === "description") row.description = `${row.description} ${cell.text}`.trim();
        else if (column === "code") row.code = `${row.code} ${cell.text}`.trim();
        else if (column === "quantity") row.quantityText = cell.text;
        else if (column === "unit") row.unitText = cell.text;
        else if (column === "price") row.priceText = cell.text;
        else if (column === "discount") row.discountText = cell.text;
        else if (column === "amount") row.amountText = cell.text;
    }
    return row;
};

/** A table row's text → numbers; null when it carries no quantity, price or amount (a wrapped description). */
const readRow = (row) => {
    const q = toQuantity(row.quantityText);
    const price = toNumber(row.priceText.replace(/\/.*$/, ""));
    const amount = toNumber(row.amountText);
    const discount = toNumber(row.discountText.replace("%", ""));
    if (!q && price === null && amount === null) return null;
    let quantity = q?.quantity ?? null;
    let unitPrice = price;
    if (quantity === null && unitPrice !== null && amount !== null && unitPrice > 0) quantity = round2(amount / unitPrice);
    if (unitPrice === null && quantity && amount !== null) unitPrice = round2(amount / quantity);
    return {
        description: clean(row.code && !row.description ? row.code : row.description, 255),
        code: clean(row.code, 60),
        quantity,
        unit: clean(q?.unit || row.unitText, 30),
        unitPrice,
        discountPct: discount !== null && discount > 0 && discount <= 100 ? discount : 0,
        amount,
    };
};

const FALLBACK_ROW = /^(.*?)\s+(\d+(?:\.\d+)?)\s+\$?(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s+\$?(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)$/;

/** No header row: a line that is some words and then qty, unit price and amount. */
const readByPattern = (pages) => {
    const rows = [];
    for (const lines of pages)
        for (const cells of lines) {
            const text = cells.map((c) => c.text).join(" ");
            const m = text.match(FALLBACK_ROW);
            if (!m || TOTAL_LABEL.test(text) || m[1].length < 3) continue;
            const quantity = Number(m[2]);
            const unitPrice = toNumber(m[3]);
            const amount = toNumber(m[4]);
            if (unitPrice === null || amount === null || Math.abs(quantity * unitPrice - amount) > Math.max(0.05, amount * 0.01)) continue;
            rows.push({ description: clean(m[1], 255), code: "", quantity, unit: "", unitPrice, discountPct: 0, amount });
        }
    return rows;
};

// ---- Totals and the header of the quote -------------------------------------------------

/** The last number on a line (a total sits at the right). */
const lastNumber = (cells) => {
    for (let i = cells.length - 1; i >= 0; i -= 1) {
        const n = toNumber(cells[i].text);
        if (n !== null) return n;
    }
    return null;
};

const readTotals = (pages) => {
    const totals = { subtotal: null, gst: null, total: null };
    for (const lines of pages)
        for (const cells of lines) {
            const label = cells.find((c) => TOTAL_LABEL.test(c.text) && toNumber(c.text) === null);
            if (!label) continue;
            const value = lastNumber(cells.filter((c) => c !== label));
            if (value === null) continue;
            const text = label.text.toLowerCase();
            if (/^sub\s*-?\s*total/.test(text)) totals.subtotal = value;
            else if (/^(gst|g\.s\.t|tax|vat)/.test(text)) totals.gst = value;
            else if (/^(total|grand total|amount due|balance)/.test(text)) totals.total = value; // the last one wins: the bottom line
        }
    return totals;
};

const readMeta = (pages) => {
    const lines = pages.flat().map((cells) => cells.map((c) => c.text).join(" "));
    const find = (pattern) => lines.map((l) => l.match(pattern)).find(Boolean);
    const number = find(/\b(?:quote|quotation|proposal|estimate)\s*(?:no\.?|number|#|ref(?:erence)?)?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-\/]{2,})/i);
    const date = find(/\b(?:date|dated|issued)\s*[:\-]?\s*(\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}|\d{4}-\d{2}-\d{2})/i);
    const supplier = pages.flat().map((cells) => cells[0]?.text || "").find((l) => /[A-Za-z]{3}/.test(l) && !/^(quote|quotation|tax invoice|proposal|estimate|page)\b/i.test(l));
    return {
        quoteNumber: number ? clean(number[1], 60) : null,
        quoteDate: date ? clean(date[1], 30) : null,
        supplier: supplier ? clean(supplier, 120) : null,
    };
};

// ---- Matching rows to products ------------------------------------------------------------

const STOP = new Set(["the", "and", "for", "with", "of", "a", "an", "to", "supply", "install", "installation", "supplied"]);
const tokens = (text) =>
    new Set(
        String(text || "")
            .toLowerCase()
            .replace(/[^a-z0-9.\s]/g, " ")
            .split(/\s+/)
            .filter((t) => t.length > 1 && !STOP.has(t))
    );

/** A guess at the product — and brand — a row is: shared words, model numbers counting extra. */
const suggest = (row, catalog) => {
    const wanted = tokens(`${row.description} ${row.code}`);
    if (!wanted.size) return null;
    let best = null;
    for (const item of catalog)
        for (const brand of item.brands) {
            const have = tokens(`${item.name} ${brand.name}`);
            let shared = 0;
            for (const t of wanted) if (have.has(t)) shared += /\d/.test(t) ? 2 : 1;
            const score = shared / (wanted.size + Math.max(0, have.size - wanted.size) * 0.25 + [...wanted].filter((t) => /\d/.test(t)).length);
            if (!best || score > best.score) best = { itemKey: item.key, brand: brand.name, score: round2(score) };
        }
    return best && best.score >= 0.35 ? best : null;
};

// ---- The reading ------------------------------------------------------------------------------

const fileBytes = async (doc) => {
    if (!doc.url) throw httpError(404, "This document has no stored file");
    const { body, size } = await storage.open(doc.url);
    if (Number(size) > MAX_BYTES) throw httpError(413, "This PDF is too large to read — upload one under 10 MB");
    return Buffer.from(await body.transformToByteArray());
};

/** The rows of the table, from the header down; a row with no numbers continues the one above. */
const readTable = (pages) => {
    const rows = [];
    let header = null;
    let usedHeader = false;
    for (const lines of pages) {
        let start = 0;
        const found = findHeader(lines);
        if (found) {
            header = found;
            start = found.index + 1;
            usedHeader = true;
        } else if (!header) {
            continue;
        }
        let ended = false;
        for (let i = start; i < lines.length && !ended; i += 1) {
            const cells = lines[i];
            if (isTotalsLine(cells)) {
                ended = true;
                break;
            }
            const row = readRow(fillRow(cells, header));
            if (row) rows.push(row);
            else if (rows.length) {
                const text = cells.map((c) => c.text).join(" ");
                if (text && !/^page \d/i.test(text)) rows[rows.length - 1].description = clean(`${rows[rows.length - 1].description} ${text}`, 255);
            }
        }
        if (ended) header = null; // the table is over; a later page's header starts a new one
    }
    return { rows, usedHeader };
};

/**
 * The PDF's bytes → { method, meta, rows, totals, pricesIncludeGst, warnings }.
 * Pure: no database, no matching to products.
 */
export const parseQuotePdf = async (bytes) => {
    const pages = await readPages(bytes);
    if (!pages.some((lines) => lines.length))
        throw httpError(422, "This PDF has no text to read — it looks like a scan or a picture.");

    const warnings = [];
    let { rows, usedHeader } = readTable(pages);
    let method = "table";
    if (!rows.length) {
        rows = readByPattern(pages);
        method = "lines";
        if (rows.length) warnings.push("No table header (Description, Qty, Price …) was found, so lines were read by their numbers. Check every row.");
    }
    if (!rows.length)
        throw httpError(422, "No table of items could be found in this PDF. It needs a table with a description, quantity and price for each item.");
    if (rows.length > MAX_ROWS) {
        rows = rows.slice(0, MAX_ROWS);
        warnings.push(`Only the first ${MAX_ROWS} rows are shown.`);
    }

    const lines = rows.map((row, index) => {
        const expected = row.quantity !== null && row.unitPrice !== null ? round2(row.quantity * row.unitPrice * (1 - row.discountPct / 100)) : null;
        let check = "ok";
        if (row.quantity === null || row.unitPrice === null) check = "incomplete";
        else if (row.amount !== null && expected !== null && Math.abs(expected - row.amount) > Math.max(0.05, row.amount * 0.005)) check = "mismatch";
        return { index, ...row, amount: row.amount ?? expected, check };
    });

    const totals = readTotals(pages);
    const sum = round2(lines.reduce((s, l) => s + (l.amount ?? 0), 0));
    let pricesIncludeGst = null;
    if (totals.subtotal !== null && totals.total !== null && totals.gst) {
        if (Math.abs(totals.subtotal + totals.gst - totals.total) <= 0.05) pricesIncludeGst = false;
        else if (Math.abs(totals.subtotal - totals.total) <= 0.05) pricesIncludeGst = true;
    }
    const reference = totals.subtotal ?? (pricesIncludeGst ? totals.total : null);
    if (reference !== null && Math.abs(reference - sum) > Math.max(0.5, reference * 0.005))
        warnings.push(`The rows add up to ${sum.toFixed(2)} but the PDF's subtotal is ${reference.toFixed(2)} — a row may be missing or misread.`);
    if (lines.some((l) => l.check === "incomplete")) warnings.push("Some rows have no quantity or no price — fill them in or leave them out.");
    if (lines.some((l) => l.check === "mismatch")) warnings.push("On some rows quantity × price does not match the amount printed — check them.");

    return { method: usedHeader ? "table" : method, meta: readMeta(pages), lines, totals: { ...totals, rowsTotal: sum }, pricesIncludeGst, warnings };
};

/** The figures a PDF states (quote number, totals), read as far as they can be; never throws. */
const readFigures = async (bytes) => {
    try {
        const pages = await readPages(bytes);
        return { meta: readMeta(pages), totals: readTotals(pages) };
    } catch {
        return { meta: { quoteNumber: null, quoteDate: null, supplier: null }, totals: { subtotal: null, gst: null, total: null } };
    }
};

/** The amount the customer pays, incl. GST, as far as the PDF's totals tell. */
const grandTotalOf = (totals) => {
    if (totals.total !== null && totals.total > 0) return round2(totals.total);
    if (totals.subtotal !== null && totals.gst !== null && totals.subtotal + totals.gst > 0) return round2(totals.subtotal + totals.gst);
    return null;
};

/**
 * { documentId, lenient? } — a PDF on this job's documents → { document,
 * readable, grandTotal, meta, lines, totals, pricesIncludeGst, warnings, method }.
 * Nothing is saved.
 *   lines: [{ description, code, quantity, unit, unitPrice, discountPct,
 *             amount, check, suggestion: { itemKey, brand, score } | null }]
 *
 * By default a PDF that cannot be read into rows is an error. With `lenient`
 * it is an answer instead — `readable: false`, the reason in `warnings`, and
 * whatever figures could still be found (quote number, total) — so the PDF can
 * be used as the quote itself, as the file it is.
 */
export const readExternalQuote = async (id, payload = {}) => {
    const opportunity = await Opportunity.findByPk(parseId(id, "opportunity id"));
    if (!opportunity) throw httpError(404, "Opportunity not found");
    const doc = await Document.findOne({ where: { id: parseId(payload.documentId, "documentId"), opportunityId: opportunity.id } });
    if (!doc) throw httpError(404, "That document is not on this job");
    const mime = doc.mime || MIME_BY_EXTENSION[extensionOf(doc.name)] || "";
    if (mime !== "application/pdf") throw httpError(400, `An external quote is read from a PDF — "${doc.name}" is not one`);
    const document = { id: doc.id, filename: doc.name, mime };
    const lenient = payload.lenient === true || payload.lenient === "true";

    const unreadable = async (error, bytes) => ({
        document,
        readable: false,
        method: null,
        ...(bytes ? await readFigures(bytes) : { meta: { quoteNumber: null, quoteDate: null, supplier: null }, totals: { subtotal: null, gst: null, total: null } }),
        lines: [],
        pricesIncludeGst: null,
        warnings: [error.message],
    });
    const withTotal = (answer) => ({ ...answer, grandTotal: grandTotalOf(answer.totals) });

    let bytes = null;
    try {
        bytes = await fileBytes(doc);
        const parsed = await parseQuotePdf(bytes);
        const catalog = await priceList({ businessUnitId: opportunity.businessUnitId }, null);
        return withTotal({
            document,
            readable: true,
            ...parsed,
            lines: parsed.lines.map((line) => ({ ...line, suggestion: suggest(line, catalog) })),
        });
    } catch (error) {
        // Only "this PDF cannot be read" is forgiven; a missing file or a database failure is still an error.
        if (!lenient || ![413, 422].includes(error.status)) throw error;
        return withTotal(await unreadable(error, bytes));
    }
};

// ---- Approving ----------------------------------------------------------------------------------

/**
 * { mode: replace | add, documentId?, supplier?, quoteNumber?, items: [{ itemKey,
 * brand, quantity, unitPrice, discountPct? }] } — the rows the user matched and
 * approved, put on the quote's draft at the external quote's prices.
 */
export const applyExternalQuote = async (id, payload = {}, actor) => {
    const { opportunity, quote } = await loadQuoteFor(id);
    assertEditable(quote);

    const mode = payload.mode === "add" ? "add" : "replace";
    const catalog = await priceList({ businessUnitId: opportunity.businessUnitId }, null);
    const items = [];
    for (const [i, line] of (Array.isArray(payload.items) ? payload.items : []).entries()) {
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
            existing.quantity = round2(existing.quantity + quantity); // the same product at the same price twice is one line
            continue;
        }
        items.push({ itemKey: entry.key, itemName: entry.name, brand: brand.name, unit: entry.unit || "", quantity: round2(quantity), unitPrice: round2(unitPrice), discountPct });
    }
    if (!items.length) throw httpError(400, "Choose at least one row to put on the quote");

    await sequelize.transaction(async (transaction) => {
        if (mode === "replace") await QuoteItem.destroy({ where: { quoteId: quote.id }, transaction });
        const offset = mode === "replace" ? 0 : (quote.items || []).length;
        await QuoteItem.bulkCreate(items.map((item, index) => ({ ...item, quoteId: quote.id, sortOrder: offset + index })), { transaction });
    });

    const docId = Number(payload.documentId);
    const doc = Number.isInteger(docId) && docId > 0 ? await Document.findOne({ where: { id: docId, opportunityId: opportunity.id }, attributes: ["name"] }) : null;
    const from = [clean(payload.supplier, 80), clean(payload.quoteNumber, 40)].filter(Boolean).join(" ");
    await recordSystemEvent(
        opportunity,
        `External quote${doc ? ` "${doc.name}"` : ""}${from ? ` (${from})` : ""} ${mode === "replace" ? "put into" : "added to"} the draft of ${quote.quoteNumber} — ${items.length} item${items.length === 1 ? "" : "s"} matched to products and approved at the PDF's prices.`,
        actor
    );
    return presentQuote(await findQuote(opportunity.id), opportunity);
};
