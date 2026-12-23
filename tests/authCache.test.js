import test from "node:test";
import assert from "node:assert/strict";
import { createUserCache } from "../utils/authCache.js";

const clock = (start = 1000) => {
    let t = start;
    return { now: () => t, tick: (ms) => (t += ms) };
};

test("a cached user comes back until the time runs out", () => {
    const c = clock();
    const cache = createUserCache({ ttlMs: 30_000, now: c.now });
    cache.set(7, { id: 7, status: "active" });
    assert.deepEqual(cache.get(7), { id: 7, status: "active" });
    c.tick(29_999);
    assert.ok(cache.get(7));
    c.tick(1);
    assert.equal(cache.get(7), null);
    assert.equal(cache.size, 0);
});

test("callers get their own copy, so one request cannot change another's user", () => {
    const cache = createUserCache({ ttlMs: 30_000 });
    cache.set(1, { id: 1, businessUnitIds: [1, 2] });
    const first = cache.get(1);
    first.businessUnitIds.push(99);
    assert.deepEqual(cache.get(1).businessUnitIds, [1, 2]);
});

test("delete and clear take effect at once", () => {
    const cache = createUserCache({ ttlMs: 30_000 });
    cache.set(1, { id: 1 });
    cache.set(2, { id: 2 });
    cache.delete(1);
    assert.equal(cache.get(1), null);
    assert.ok(cache.get(2));
    cache.clear();
    assert.equal(cache.get(2), null);
});

test("a time of 0 turns the cache off", () => {
    const cache = createUserCache({ ttlMs: 0 });
    cache.set(1, { id: 1 });
    assert.equal(cache.get(1), null);
});

test("it never holds more than its limit, dropping the oldest", () => {
    const cache = createUserCache({ ttlMs: 30_000, maxEntries: 2 });
    cache.set(1, { id: 1 });
    cache.set(2, { id: 2 });
    cache.set(3, { id: 3 });
    assert.equal(cache.get(1), null);
    assert.ok(cache.get(2) && cache.get(3));
});
