import test from "node:test";
import assert from "node:assert/strict";
import { OFFER_KEEP, addOffer, answerProblem, currentOffer, daysOfBookings, lockProblem, newOffer, pageState, withAnswer, withdrawStanding } from "../modules/construction/dateOffers.js";

const offer = (id, status = "offered", extra = {}) => ({ id, status, days: [{ date: "2027-02-01", part: "full" }], offeredAt: "2027-01-01T00:00:00Z", ...extra });

test("currentOffer is the newest offer, or null", () => {
    assert.equal(currentOffer({}), null);
    assert.equal(currentOffer({ offers: [] }), null);
    assert.equal(currentOffer({ offers: [offer("a"), offer("b")] }).id, "b");
});

test("daysOfBookings: one entry per date, crews counted once, halves joined", () => {
    const days = daysOfBookings([
        { crewId: 1, day: "2027-02-03", part: "first" },
        { crewId: 2, day: "2027-02-03", part: "second" },
        { crewId: 1, date: "2027-02-01", part: "full" },
        { crewId: 2, date: "2027-02-01", part: "full" },
        { crewId: 1, day: "2027-02-02", part: "second" },
    ]);
    assert.deepEqual(days, [
        { date: "2027-02-01", part: "full" },
        { date: "2027-02-02", part: "second" },
        { date: "2027-02-03", part: "full" },
    ]);
});

test("a new offer replaces the standing ones, which are kept as withdrawn; rejected ones stay rejected", () => {
    const before = [offer("a", "rejected", { reason: "Away" }), offer("b", "offered"), offer("c", "accepted")];
    const after = addOffer(before, newOffer({ id: "d", days: [], crews: [], by: "Pat", byId: 7, at: "now" }), "now");
    assert.deepEqual(after.map((o) => [o.id, o.status]), [["a", "rejected"], ["b", "withdrawn"], ["c", "withdrawn"], ["d", "offered"]]);
    assert.equal(after[0].reason, "Away");
    assert.equal(withdrawStanding(after, "x").filter((o) => o.status === "offered").length, 0); // a release withdraws what is standing
});

test("only the newest offers are kept", () => {
    let list = [];
    for (let i = 0; i < OFFER_KEEP + 4; i++) list = addOffer(list, newOffer({ id: `o${i}`, days: [], crews: [], at: "now" }), "now");
    assert.equal(list.length, OFFER_KEEP);
    assert.equal(list.at(-1).id, `o${OFFER_KEEP + 3}`);
});

test("answers: accept needs a name, reject needs a name and a reason", () => {
    const o = offer("a");
    assert.equal(answerProblem(o, { offerId: "a", answer: "accept", name: "Sam" }), null);
    assert.equal(answerProblem(o, { offerId: "a", answer: "reject", name: "Sam", reason: "I am away that week" }), null);
    assert.equal(answerProblem(o, { offerId: "a", answer: "accept", name: "  " }).field, "name");
    const noReason = answerProblem(o, { offerId: "a", answer: "reject", name: "Sam", reason: "   " });
    assert.equal(noReason.status, 400);
    assert.equal(noReason.field, "reason");
    assert.equal(answerProblem(o, { offerId: "a", answer: "maybe", name: "Sam" }).status, 400);
});

test("answers: only the newest offer, only once", () => {
    assert.equal(answerProblem(offer("b"), { offerId: "a", answer: "accept", name: "Sam" }).status, 409); // the page is out of date
    assert.match(answerProblem(offer("a", "accepted"), { offerId: "a", answer: "reject", name: "Sam", reason: "no" }).message, /already been answered/);
    assert.match(answerProblem(offer("a", "rejected"), { offerId: "a", answer: "accept", name: "Sam" }).message, /already been answered/);
    assert.equal(answerProblem(offer("a", "withdrawn"), { offerId: "a", answer: "accept", name: "Sam" }).status, 409);
    assert.equal(answerProblem(null, { answer: "accept", name: "Sam" }).status, 409);
});

test("withAnswer records who, when, how and why", () => {
    const rejected = withAnswer(offer("a"), { answer: "reject", name: "  Sam   Smith ", reason: "  Away   that week ", via: "link", at: "t" });
    assert.deepEqual([rejected.status, rejected.answeredBy, rejected.reason, rejected.answeredVia, rejected.answeredAt], ["rejected", "Sam Smith", "Away that week", "link", "t"]);
    const accepted = withAnswer(offer("a"), { answer: "accept", name: "Sam", reason: "ignored", via: "phone", recordedBy: "Pat", at: "t" });
    assert.equal(accepted.status, "accepted");
    assert.equal(accepted.reason, undefined);
    assert.equal(accepted.recordedBy, "Pat");
});

test("locking needs an accepted offer and held days", () => {
    assert.match(lockProblem(null, 3), /not accepted/);
    assert.match(lockProblem(offer("a"), 3), /not accepted/);
    assert.match(lockProblem(offer("a", "rejected"), 3), /not accepted/);
    assert.match(lockProblem(offer("a", "accepted"), 0), /No crew days/);
    assert.equal(lockProblem(offer("a", "accepted"), 2), "");
});

test("the customer's page state", () => {
    assert.equal(pageState({ offer: null, locked: false, closed: false }), "none");
    assert.equal(pageState({ offer: offer("a"), locked: false, closed: false }), "offered");
    assert.equal(pageState({ offer: offer("a", "accepted"), locked: false, closed: false }), "accepted");
    assert.equal(pageState({ offer: offer("a", "rejected"), locked: false, closed: false }), "rejected");
    assert.equal(pageState({ offer: offer("a", "withdrawn"), locked: false, closed: false }), "none");
    assert.equal(pageState({ offer: offer("a", "accepted"), locked: true, closed: false }), "booked");
    assert.equal(pageState({ offer: null, locked: true, closed: false }), "booked"); // a job locked before offers existed
    assert.equal(pageState({ offer: offer("a"), locked: true, closed: true }), "closed");
});
