import test from "node:test";
import assert from "node:assert/strict";
import { idListOf, pagingOf } from "../utils/pagination.js";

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

test("an id list keeps whole positive numbers, once each, and is capped", () => {
    assert.deepEqual(idListOf("3, 1,3,x,-2,4.5,0,7"), [3, 1, 7]);
    assert.deepEqual(idListOf([5, "6", "a"]), [5, 6]);
    assert.deepEqual(idListOf(undefined), []);
    assert.equal(idListOf(Array.from({ length: 500 }, (_, i) => i + 1)).length, 200);
    assert.equal(idListOf("1,2,3,4", 2).length, 2);
});
