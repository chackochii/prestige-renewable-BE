import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isBareUpload, snapshotItems } from "../modules/opportunity/quoteSnapshot.js";
import { cleanRows } from "../modules/opportunity/quoteRows.js";

const panel = { itemKey: "product:3", itemName: "Solar panel", brand: "LONGi Hi-MO 6 440W", unit: "panel", quantity: 20, unitPrice: 180, discountPct: 0 };
const upload = (extra = {}) => ({ kind: "uploaded_quote", quote: { quoteNumber: "QN1", taxTreatment: "inclusive", gstRatePct: 10 }, uploadedQuote: { documentId: 9, filename: "q.pdf" }, ...extra });

describe("the product lines a quote version stands for", () => {
  it("reads the lines of a quote the app built", () => {
    assert.deepEqual(snapshotItems({ quote: { items: [panel] } }), [panel]);
    assert.deepEqual(snapshotItems({ items: [panel] }), [panel]);
  });

  it("reads the products kept with an uploaded PDF, which has no lines of its own", () => {
    assert.deepEqual(snapshotItems(upload({ materials: [panel] })), [panel]);
    assert.equal(isBareUpload(upload({ materials: [panel] })), false);
  });

  it("knows an uploaded PDF with nothing kept with it, and nothing else", () => {
    assert.equal(isBareUpload(upload()), true);
    assert.equal(isBareUpload(upload({ materials: [] })), true);
    assert.equal(isBareUpload({ kind: "quote", quote: { items: [] } }), false);
    assert.equal(isBareUpload(null), false);
    assert.deepEqual(snapshotItems(null), []);
  });
});

describe("rows matched to products", () => {
  const catalog = [{ key: "product:3", name: "Solar panel", unit: "panel", brands: [{ name: "LONGi Hi-MO 6 440W", unitPrice: 180 }] }];

  it("turns a matched row into a quote line and joins the same product at the same price", () => {
    const rows = [
      { itemKey: "product:3", brand: "longi hi-mo 6 440w", quantity: 10, unitPrice: 170 },
      { itemKey: "product:3", brand: "LONGi Hi-MO 6 440W", quantity: 5, unitPrice: 170 },
    ];
    assert.deepEqual(cleanRows(rows, catalog), [
      { itemKey: "product:3", itemName: "Solar panel", brand: "LONGi Hi-MO 6 440W", unit: "panel", quantity: 15, unitPrice: 170, discountPct: 0 },
    ]);
  });

  it("says which row is wrong", () => {
    assert.throws(() => cleanRows([{ itemKey: "product:99", brand: "x", quantity: 1, unitPrice: 1 }], catalog), /Row 1: choose the product/);
    assert.throws(() => cleanRows([{ itemKey: "product:3", brand: "LONGi Hi-MO 6 440W", quantity: 0, unitPrice: 1 }], catalog), /quantity must be greater than zero/);
    assert.throws(() => cleanRows([{ itemKey: "product:3", brand: "LONGi Hi-MO 6 440W", quantity: 1, unitPrice: -1 }], catalog), /price cannot be negative/);
  });
});
