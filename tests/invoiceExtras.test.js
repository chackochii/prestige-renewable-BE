import test from "node:test";
import assert from "node:assert/strict";
import { extraLinesOf, extrasTotal } from "../modules/finance/service/invoiceRules.js";

test("extraLinesOf lists each extra with its amount and description", () => {
    const notes = "Final invoice\n+ 250.00 | Extra cable run\n+ 80 | Roof anchor\nthanks";
    assert.deepEqual(extraLinesOf(notes), [
        { amount: 250, description: "Extra cable run" },
        { amount: 80, description: "Roof anchor" },
    ]);
    assert.equal(extrasTotal(notes), 330);
});

test("extraLinesOf is empty for notes without extras or no notes", () => {
    assert.deepEqual(extraLinesOf("Paid by transfer"), []);
    assert.deepEqual(extraLinesOf(null), []);
});
