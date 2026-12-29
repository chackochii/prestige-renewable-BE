import test from "node:test";
import assert from "node:assert/strict";
import { clientReferralsFrom, leadIdsOf, linkReferralFrom, referralListFrom } from "../modules/referrer/clientReferrals.js";

// Two closed jobs whose clients named people on the feedback form, and one job that has since been deleted.
const job = (id, extra = {}) => ({ id, number: `SYD-26-${String(id).padStart(4, "0")}`, customerFirstName: "Mei", customerLastName: "Ryan", customerPhone: "0400 111 222", customerEmail: "mei@example.test", siteSuburb: "Seven Hills", siteState: "NSW", ...extra });
const opportunities = new Map([
    [1, job(1)],
    [2, job(2, { customerLegalName: "Ryan Cafe Pty Ltd", customerFirstName: "Sam", customerLastName: "Ryan" })],
]);
const jobNumbers = new Map([[1, "SYD-J-26-0001"]]);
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
    assert.equal(liam.client.jobNumber, "SYD-J-26-0001");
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
    assert.deepEqual(ids.sort(), ["fb-1-0", "fb-1-1", "fb-2-0"]);
});

test("a person nobody has followed up is new, with no lead", () => {
    const [noah] = clientReferralsFrom(rows, opportunities, jobNumbers);
    assert.equal(noah.kind, "feedback");
    assert.equal(noah.status, "new");
    assert.equal(noah.statusAt, null);
    assert.equal(noah.statusBy, null);
    assert.equal(noah.lead, null);
    assert.equal(noah.referrer, null);
});

test("a follow-up shows its status, who set it and the lead (only while that lead exists)", () => {
    const followed = [{ opportunityId: 1, response: { at: "2026-12-20T01:00:00.000Z", referralConsent: true, referrals: [
        { name: "Liam Fraser", phone: "0411 000 111", followUp: { status: "lead", at: "2026-12-21T00:00:00.000Z", by: "Eddy", leadId: 40 } },
        { name: "Aisha Edwards", phone: "0411 000 222", followUp: { status: "lead", leadId: 41 } },
        { name: "Odd Status", phone: "0411 000 333", followUp: { status: "won" } },
    ] } }];
    const leads = new Map([[40, { id: 40, number: "SYD-26-0040" }]]);
    const [liam, aisha, odd] = clientReferralsFrom(followed, opportunities, jobNumbers, leads);
    assert.equal(liam.status, "lead");
    assert.equal(liam.statusBy, "Eddy");
    assert.deepEqual(liam.lead, { id: 40, number: "SYD-26-0040" });
    assert.equal(aisha.lead, null); // lead 41 has been deleted
    assert.equal(odd.status, "new"); // an unknown status reads as new
});

const linkRow = {
    id: 7, name: "Zoe Hart", phone: "0433 555 666", email: "", note: "Has a big roof",
    referrerName: "Mei Ryan", referrerPhone: "0400 111 222", referrerEmail: null, referrerIsCustomer: true,
    status: "contacted", statusAt: "2026-12-28T02:00:00.000Z", statusBy: "Priya Lee", leadOpportunityId: null,
    createdAt: "2026-12-28T01:00:00.000Z",
};

test("a person sent through the link carries who sent them, not a client", () => {
    const zoe = linkReferralFrom(linkRow);
    assert.equal(zoe.id, "link-7");
    assert.equal(zoe.kind, "link");
    assert.equal(zoe.client, null);
    assert.deepEqual(zoe.referrer, { name: "Mei Ryan", phone: "0400 111 222", email: null, isCustomer: true });
    assert.equal(zoe.email, null);
    assert.equal(zoe.agreedToContact, true);
    assert.equal(zoe.status, "contacted");
    assert.equal(zoe.statusBy, "Priya Lee");
    assert.equal(zoe.receivedAt, "2026-12-28T01:00:00.000Z");
});

test("a mixed page keeps the database's order and drops people of a deleted job", () => {
    const page = [
        { kind: "link", link: { ...linkRow, leadOpportunityId: 40 } },
        { kind: "feedback", opportunityId: 2, first: 0, referral: { name: "Noah Brown", phone: "0422 333 444" }, response: rows[1].response },
        { kind: "feedback", opportunityId: 99, first: 0, referral: { name: "Gone Job", phone: "0400 000 000" }, response: rows[2].response },
        { kind: "feedback", opportunityId: 1, first: 1, referral: { name: "Aisha Edwards", email: "aisha@example.test", followUp: { leadId: 41 } }, response: rows[0].response },
    ];
    const leads = new Map([[40, { id: 40, number: "SYD-26-0040" }]]);
    const list = referralListFrom(page, opportunities, jobNumbers, leads);
    assert.deepEqual(list.map((r) => r.id), ["link-7", "fb-2-0", "fb-1-1"]);
    assert.deepEqual(list[0].lead, { id: 40, number: "SYD-26-0040" });
    assert.deepEqual(leadIdsOf(page).sort(), [40, 41]);
});
