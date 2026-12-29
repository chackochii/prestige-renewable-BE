import test from "node:test";
import assert from "node:assert/strict";
import { invoiceLabel, nextInvoiceNumber } from "../modules/finance/invoiceNumber.js";

test("a job's first invoice is its job number and -1", () => {
    assert.equal(nextInvoiceNumber("SYD-J-26-0040", []), "SYD-J-26-0040-1");
});

test("later invoices count on", () => {
    assert.equal(nextInvoiceNumber("SYD-J-26-0040", ["SYD-J-26-0040-1"]), "SYD-J-26-0040-2");
    assert.equal(nextInvoiceNumber("SYD-J-26-0040", ["SYD-J-26-0040-1", "SYD-J-26-0040-2"]), "SYD-J-26-0040-3");
});

test("a number the job's invoices already carry is skipped, whatever its case", () => {
    // two invoices, so -3 comes next, but -3 was typed by hand on one of them
    assert.equal(nextInvoiceNumber("SYD-J-26-0040", ["SYD-J-26-0040-1", "syd-j-26-0040-3"]), "SYD-J-26-0040-4");
    assert.equal(nextInvoiceNumber("SYD-J-26-0040", ["SYD-J-26-0040-2", "SYD-J-26-0040-1", "x"]), "SYD-J-26-0040-4");
});

test("an invoice with no number of its own is named from its job, never INV-<row id>", () => {
    assert.equal(invoiceLabel({ id: 16, invoiceNumber: null }, "SYD-J-26-0040"), "SYD-J-26-0040-16");
    assert.equal(invoiceLabel({ id: 16, invoiceNumber: "INV-SYD-26-0041-2" }, "SYD-J-26-0040"), "INV-SYD-26-0041-2");
});
