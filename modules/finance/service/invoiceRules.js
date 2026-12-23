// Small checks shared by the invoicing services: what a stage key and an extras
// line look like, and a strict calendar date. The screen applies the same rules
// before it sends anything; these are the ones that count.
import { httpError, isBlank, round2 } from "../../equipment/service/shared.js";

/** A stage's key, as it is kept on the plan and on an invoice's milestone. */
export const STAGE_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;

// The extras on an invoice are lines of its notes: "+ 250.00 | Extra cable run" (the screen writes them).
export const EXTRA_LINE = /^\+ (\d+(?:\.\d{1,2})?) \| (.+)$/;

/** What the extras in these notes come to. Lines that are not extras are ignored. */
export const extrasTotal = (notes) =>
    round2(
        String(notes || "")
            .split("\n")
            .map((line) => line.match(EXTRA_LINE))
            .filter(Boolean)
            .reduce((sum, m) => sum + Number(m[1]), 0)
    );

/** The extras on these notes, line by line: [{ amount, description }]. */
export const extraLinesOf = (notes) =>
    String(notes || "")
        .split("\n")
        .map((line) => line.match(EXTRA_LINE))
        .filter(Boolean)
        .map((m) => ({ amount: round2(Number(m[1])), description: m[2].trim() }));

/**
 * The same, but strict: a line starting with "+" must be a well-formed extra with an amount above 0, or the
 * notes are refused rather than the extra being quietly left out of the invoice's figures.
 */
export const checkedExtras = (notes) => {
    let total = 0;
    for (const line of String(notes || "").split("\n")) {
        if (!line.startsWith("+")) continue;
        const match = line.match(EXTRA_LINE);
        if (!match) throw httpError(400, `The extra "${line.slice(0, 60)}" must look like "+ 250.00 | what it is for"`);
        const amount = Number(match[1]);
        if (!(amount > 0)) throw httpError(400, `The extra "${match[2].slice(0, 60)}" needs an amount above $0`);
        total += amount;
    }
    return round2(total);
};

/** A calendar date typed as YYYY-MM-DD that exists (no 2026-02-30). null when blank and allowed. */
export const calendarDate = (value, label, { allowNull = true } = {}) => {
    if (isBlank(value)) {
        if (allowNull) return null;
        throw httpError(400, `${label} is required`);
    }
    const text = String(value).trim();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : null;
    if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) throw httpError(400, `${label} must be a real date (YYYY-MM-DD)`);
    return text;
};

/** Days from a YYYY-MM-DD day to another. */
export const daysBetween = (from, to) => Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000);
