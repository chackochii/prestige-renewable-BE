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

test("the fallback uses the accepted quote's GST rate: a no-GST job is not billed 10% more", () => {
    assert.equal(contractIncGstOf({ acceptedValue: 10000, acceptedValueIncGst: 0, acceptedGstRatePct: "0.00" }), 10000);
    assert.equal(contractIncGstOf({ acceptedValue: 10000, acceptedValueIncGst: 0, acceptedGstRatePct: 15 }), 11500);
    assert.equal(contractIncGstOf({ acceptedValue: 10000, acceptedValueIncGst: 0, acceptedGstRatePct: null }), 11000);
});

test("gstRateOf: the GST a new invoice starts with", async () => {
    const { gstRateOf } = await import("../modules/finance/contract.js");
    assert.equal(gstRateOf({ acceptedGstRatePct: "0.00" }), 0);
    assert.equal(gstRateOf({ acceptedGstRatePct: "10.00" }), 10);
    assert.equal(gstRateOf({}), 10);
    assert.equal(gstRateOf(null), 10);
});
