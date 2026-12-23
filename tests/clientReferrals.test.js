import test from "node:test";
import assert from "node:assert/strict";
import { clientReferralsFrom } from "../modules/referrer/clientReferrals.js";

// Two closed jobs whose clients named people on the feedback form, and one job that has since been deleted.
const job = (id, extra = {}) => ({ id, number: `SYD-26-${String(id).padStart(4, "0")}`, customerFirstName: "Mei", customerLastName: "Ryan", customerPhone: "0400 111 222", customerEmail: "mei@example.test", siteSuburb: "Seven Hills", siteState: "NSW", ...extra });
const opportunities = new Map([
    [1, job(1)],
    [2, job(2, { customerLegalName: "Ryan Cafe Pty Ltd", customerFirstName: "Sam", customerLastName: "Ryan" })],
]);
const jobNumbers = new Map([[1, "SYD-PRJ-26-0001"]]);
const rows = [
    {
        opportunityId: 1,
        response: {
            rating: 5, source: "customer", at: "2026-12-20T01:00:00.000Z", referralConsent: true,
            referrals: [
                { name: "Liam Fraser", phone: "0411 000 111", email: "", note: "Wants a battery too" },
                { name: "Aisha Edwards", phone: "", email: "aisha@example.test" },
            ],
        },
    },
    {
        opportunityId: 2,
        response: { rating: 4, source: "staff", by: "Priya Lee", at: "2026-12-22T05:00:00.000Z", referralConsent: true, referrals: [{ name: "Noah Brown", phone: "0422 333 444" }] },
    },
    { opportunityId: 99, response: { source: "customer", at: "2026-12-23T00:00:00.000Z", referralConsent: true, referrals: [{ name: "Gone Job", phone: "0400 000 000" }] } },
];

test("one entry per person named, newest feedback first", () => {
    const list = clientReferralsFrom(rows, opportunities, jobNumbers);
    assert.deepEqual(list.map((r) => r.name), ["Noah Brown", "Liam Fraser", "Aisha Edwards"]);
});

test("each person carries the client who named them", () => {
    const [noah, liam] = clientReferralsFrom(rows, opportunities, jobNumbers);
    assert.equal(liam.client.name, "Mei Ryan");
    assert.equal(liam.client.number, "SYD-26-0001");
    assert.equal(liam.client.jobNumber, "SYD-PRJ-26-0001");
    assert.equal(liam.client.opportunityId, 1);
    assert.equal(liam.client.site, "Seven Hills NSW");
    assert.equal(liam.client.phone, "0400 111 222");
    // a business is named before the person; a lead with no job number has none
    assert.equal(noah.client.name, "Ryan Cafe Pty Ltd");
    assert.equal(noah.client.jobNumber, null);
});

test("keeps what the client gave, and blanks become null", () => {
    const [, liam, aisha] = clientReferralsFrom(rows, opportunities, jobNumbers);
    assert.equal(liam.phone, "0411 000 111");
    assert.equal(liam.email, null);
    assert.equal(liam.note, "Wants a battery too");
    assert.equal(aisha.phone, null);
    assert.equal(aisha.email, "aisha@example.test");
    assert.equal(aisha.note, null);
    assert.equal(liam.agreedToContact, true);
    assert.equal(liam.rating, 5);
});

test("says whether the client sent it or the office filled it in", () => {
    const [noah, liam] = clientReferralsFrom(rows, opportunities, jobNumbers);
    assert.equal(liam.source, "customer");
    assert.equal(liam.by, null);
    assert.equal(noah.source, "staff");
    assert.equal(noah.by, "Priya Lee");
});

test("a job that is gone leaves the list, and nothing is not an error", () => {
    assert.equal(clientReferralsFrom(rows, opportunities, jobNumbers).some((r) => r.name === "Gone Job"), false);
    assert.deepEqual(clientReferralsFrom([], new Map()), []);
    assert.deepEqual(clientReferralsFrom([{ opportunityId: 1, response: { referrals: [] } }], opportunities), []);
});

test("ids are stable and unique per person", () => {
    const ids = clientReferralsFrom(rows, opportunities, jobNumbers).map((r) => r.id);
    assert.deepEqual(ids.sort(), ["1-0", "1-1", "2-0"]);
});
