import test from "node:test";
import assert from "node:assert/strict";
import { pagingOf } from "../utils/pagination.js";

// List endpoints must never let a caller ask for the whole table.
test("page size is capped", () => {
    assert.equal(pagingOf({ pageSize: "100000" }).limit, 100);
});

test("bad paging input falls back to the first page", () => {
    const p = pagingOf({ page: "-3", pageSize: "abc" });
    assert.equal(p.offset, 0);
    assert.ok(p.limit > 0 && p.limit <= 100);
});

test("page 3 skips two pages", () => {
    const p = pagingOf({ page: "3", pageSize: "10" });
    assert.equal(p.offset, 20);
    assert.equal(p.limit, 10);
});
