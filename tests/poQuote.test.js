import { test } from "node:test";
import assert from "node:assert/strict";
import { quoteEffects, quoteInput, trimAllocations, withGst } from "../modules/inventory/quoteRules.js";

const lines = [
    { lineId: 1, productId: 10, label: "Panel 440W", quantity: 20, trackSerials: false, allocations: [{ requestId: 1, quantity: 12 }, { requestId: 2, quantity: 8 }] },
    { lineId: 2, productId: 11, label: "Inverter 5kW", quantity: 2, trackSerials: true, allocations: [{ requestId: 3, quantity: 2 }] },
    { lineId: 3, productId: 12, label: "Rail 4.2m", quantity: 30, trackSerials: false, allocations: [] },
];

test("GST is 10% on top of the ex-GST amount", () => {
    assert.deepEqual(withGst(1234.5), { gst: 123.45, totalIncGst: 1357.95 });
    assert.deepEqual(withGst(0), { gst: 0, totalIncGst: 0 });
});

test("allocations are cut back from the newest", () => {
    assert.deepEqual(trimAllocations(lines[0].allocations, 15), [{ requestId: 1, quantity: 12 }, { requestId: 2, quantity: 3 }]);
    assert.deepEqual(trimAllocations(lines[0].allocations, 10), [{ requestId: 1, quantity: 10 }]);
    assert.deepEqual(trimAllocations(lines[0].allocations, 25), lines[0].allocations);
});

test("a full quote keeps every line with its price", () => {
    const r = quoteInput(lines, [
        { lineId: 1, quantity: 20, unitCost: "189.5" },
        { lineId: 2, quantity: 2, unitCost: 1450 },
        { lineId: 3, quantity: 30, unitCost: 42.333 },
    ]);
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.input.map((l) => [l.productId, l.quantity, l.unitCost]), [[10, 20, 189.5], [11, 2, 1450], [12, 30, 42.33]]);
    assert.deepEqual(r.input[0].allocations, [{ requestId: 1, quantity: 12, fit: true }, { requestId: 2, quantity: 8, fit: true }]);
    assert.deepEqual(r.input[0].askedAllocations, [{ requestId: 1, quantity: 12 }, { requestId: 2, quantity: 8 }]);
});

test("every product kept needs a price above 0 and a quantity", () => {
    const r = quoteInput(lines, [
        { lineId: 1, quantity: 20, unitCost: "" },
        { lineId: 2, quantity: 1.5, unitCost: 100 },
        { lineId: 3, quantity: 0, unitCost: 5 },
    ]);
    assert.deepEqual(r.errors.map((e) => e.field), ["lines.0.unitCost", "lines.1.quantity", "lines.2.quantity"]);
    assert.match(r.errors[0].message, /Panel 440W.*unit price/);
    assert.match(r.errors[1].message, /whole units/);
    assert.ok(quoteInput(lines, []).errors);
    assert.ok(quoteInput(lines, [{ lineId: 9, quantity: 1, unitCost: 1 }]).errors[0].message.includes("not on this order"));
    assert.ok(quoteInput(lines, [{ lineId: 1, quantity: 1, unitCost: 1 }, { lineId: 1, quantity: 1, unitCost: 1 }]).errors[0].message.includes("twice"));
});

test("lower, higher and removed: what goes back to To order and what is extra stock", () => {
    const r = quoteInput(lines, [
        { lineId: 1, quantity: 15, unitCost: 190 }, // 5 fewer than the jobs asked for
        { lineId: 3, quantity: 40, unitCost: 40 }, // 10 more, for stock
    ]); // the inverter is taken off
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.input[0].allocations, [{ requestId: 1, quantity: 12, fit: true }, { requestId: 2, quantity: 3, fit: true }]);
    const e = quoteEffects(lines, r.input);
    assert.deepEqual(e.backToOrder, [{ label: "Panel 440W", quantity: 5 }]);
    assert.deepEqual(e.extraStock, [{ label: "Rail 4.2m", quantity: 10 }]);
    assert.deepEqual(e.removed, [{ label: "Inverter 5kW", quantity: 2, backToOrder: 2 }]);
});

test("raising a quantity again takes the jobs' units back before any stock", () => {
    // Quoted once at 15: the line holds 12 + 3 but remembers the jobs asked for 12 + 8.
    const cut = { ...lines[0], quantity: 15, allocations: [{ requestId: 1, quantity: 12 }, { requestId: 2, quantity: 3 }], askedAllocations: [{ requestId: 1, quantity: 12 }, { requestId: 2, quantity: 8 }] };
    const r = quoteInput([cut], [{ lineId: 1, quantity: 22, unitCost: 185 }]);
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.input[0].allocations, [{ requestId: 1, quantity: 12, fit: true }, { requestId: 2, quantity: 8, fit: true }]);
    assert.deepEqual(r.input[0].askedAllocations, cut.askedAllocations);
    const e = quoteEffects([cut], r.input);
    assert.deepEqual(e.backForJobs, [{ label: "Panel 440W", quantity: 5 }]);
    assert.deepEqual(e.extraStock, [{ label: "Panel 440W", quantity: 2 }]);
    assert.deepEqual(e.backToOrder, []);
});
