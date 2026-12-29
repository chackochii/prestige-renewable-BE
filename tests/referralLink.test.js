import test from "node:test";
import assert from "node:assert/strict";
import { MAX_LINK_PEOPLE, feedbackRef, linkRef, parseReferralRef, validateReferralLink } from "../modules/referrer/referralLink.js";

const good = () => ({
    referrerName: "Mei Ryan",
    referrerPhone: "0400 111 222",
    referrerEmail: "",
    referrerIsCustomer: "yes",
    people: [{ name: "Zoe Hart", phone: "0433 555 666", email: "", note: "Has a big roof" }],
    consent: true,
});
const fieldsOf = (result) => result.errors.map((e) => e.field);

test("referral ids round-trip, and anything else is not one", () => {
    assert.deepEqual(parseReferralRef(feedbackRef(12, 0)), { kind: "feedback", opportunityId: 12, index: 0 });
    assert.deepEqual(parseReferralRef(linkRef(5)), { kind: "link", id: 5 });
    for (const bad of ["", null, "12-0", "fb-0-1", "fb-12", "link-0", "link-abc", "fb-12-0; drop", "link-99999999999", "fb-1-123"])
        assert.equal(parseReferralRef(bad), null, String(bad));
});

test("a good form passes, cleaned", () => {
    const { errors, honeypot, fields } = validateReferralLink({ ...good(), referrerName: "  Mei   Ryan ", businessUnit: "syd" });
    assert.deepEqual(errors, []);
    assert.equal(honeypot, false);
    assert.deepEqual(fields.referrer, { name: "Mei Ryan", phone: "0400 111 222", email: null, isCustomer: true });
    assert.deepEqual(fields.people, [{ name: "Zoe Hart", phone: "0433 555 666", email: null, note: "Has a big roof" }]);
    assert.equal(fields.businessUnit, "SYD");
});

test("the referrer's name and phone are required; email and 'already a customer' are optional", () => {
    assert.deepEqual(fieldsOf(validateReferralLink({ ...good(), referrerName: "", referrerPhone: "" })), ["referrerName", "referrerPhone"]);
    assert.deepEqual(fieldsOf(validateReferralLink({ ...good(), referrerPhone: "12345" })), ["referrerPhone"]);
    assert.deepEqual(fieldsOf(validateReferralLink({ ...good(), referrerEmail: "not-an-email" })), ["referrerEmail"]);
    assert.equal(validateReferralLink({ ...good(), referrerIsCustomer: "" }).fields.referrer.isCustomer, null);
    assert.equal(validateReferralLink({ ...good(), referrerIsCustomer: "no" }).fields.referrer.isCustomer, false);
    assert.equal(validateReferralLink({ ...good(), referrerIsCustomer: "maybe" }).fields.referrer.isCustomer, null);
});

test("each person needs a name and a phone or an email, and problems name the person", () => {
    const r = validateReferralLink({ ...good(), people: [{ name: "Zoe Hart", email: "zoe@example.test" }, { name: "Sam" }, { name: "", phone: "0433 555 777" }] });
    assert.deepEqual(fieldsOf(r), ["people.1", "people.2"]);
    assert.match(r.errors[0].message, /^Person 2: add their phone number or email/);
    assert.match(r.errors[1].message, /^Person 3: enter their name/);
});

test("one to three people, and the consent tick, are required", () => {
    assert.deepEqual(fieldsOf(validateReferralLink({ ...good(), people: [] })), ["people"]);
    const many = Array.from({ length: MAX_LINK_PEOPLE + 1 }, (_, i) => ({ name: `Person Number ${"abcd"[i]}`, phone: "0433 555 666" }));
    assert.deepEqual(fieldsOf(validateReferralLink({ ...good(), people: many })), ["people"]);
    assert.deepEqual(fieldsOf(validateReferralLink({ ...good(), consent: "true" })), ["consent"]);
});

test("script, control characters and junk do not get through", () => {
    assert.deepEqual(fieldsOf(validateReferralLink({ ...good(), referrerName: "<script>alert(1)</script>" })), ["referrerName"]);
    assert.deepEqual(fieldsOf(validateReferralLink({ ...good(), people: [{ name: "Zoe\u0000 Hart", phone: "0433 555 666" }] })), []);
    assert.equal(validateReferralLink({ ...good(), people: [{ name: "Zoe\u0000 Hart", phone: "0433 555 666" }] }).fields.people[0].name, "Zoe Hart");
    assert.deepEqual(fieldsOf(validateReferralLink({ ...good(), people: [{ name: "Zoe Hart", phone: "0433 555 666", note: "x".repeat(301) }] })), ["people.0"]);
    assert.deepEqual(fieldsOf(validateReferralLink({ ...good(), businessUnit: "SY D;" })), ["businessUnit"]);
    assert.deepEqual(fieldsOf(validateReferralLink("nonsense")).length > 0, true);
});

test("a filled-in honeypot is flagged", () => {
    assert.equal(validateReferralLink({ ...good(), website: "http://spam.example" }).honeypot, true);
    assert.equal(validateReferralLink({ ...good(), website: "  " }).honeypot, false);
});
