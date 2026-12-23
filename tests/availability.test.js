import test from "node:test";
import assert from "node:assert/strict";
import { covers, partsOf } from "../modules/crew/availability.js";

// A crew marked free all day can take any booking; a half-day mark only its half.
test("bookings take the halves they name", () => {
    assert.deepEqual(partsOf("full"), ["first", "second"]);
    assert.deepEqual(partsOf("first"), ["first"]);
});

test("a free day covers every part", () => {
    for (const part of ["full", "first", "second"]) assert.equal(covers("full", part), true);
});

test("a half-day mark covers only its own half", () => {
    assert.equal(covers("first", "first"), true);
    assert.equal(covers("first", "second"), false);
    assert.equal(covers("first", "full"), false);
    assert.equal(covers("second", "second"), true);
});

test("leave, unavailable and no mark never cover a booking", () => {
    for (const state of ["leave", "unavailable", undefined, null]) assert.equal(covers(state, "first"), false);
});
