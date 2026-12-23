import test from "node:test";
import assert from "node:assert/strict";
import { contractIncGstOf } from "../modules/finance/contract.js";

// Invoices are cut from the accepted price WITH GST; acceptedValue alone is ex GST.
test("uses the stored GST-inclusive price", () => {
    assert.equal(contractIncGstOf({ acceptedValue: "14961.70", acceptedValueIncGst: "16457.87" }), 16457.87);
});

test("a job with no GST (0% quote) keeps the stored price as it is", () => {
    assert.equal(contractIncGstOf({ acceptedValue: 10000, acceptedValueIncGst: 10000 }), 10000);
});

test("falls back to the ex-GST price plus 10% when the inclusive price is missing", () => {
    assert.equal(contractIncGstOf({ acceptedValue: 10000, acceptedValueIncGst: 0 }), 11000);
    assert.equal(contractIncGstOf({ acceptedValue: "14961.70" }), 16457.87);
});

test("nothing accepted means nothing to bill", () => {
    assert.equal(contractIncGstOf({}), 0);
    assert.equal(contractIncGstOf(null), 0);
});
