// Customer feedback, collected at the Close stage before a job can be finished.
// The office sends the client a link to a short form (from their own Gmail,
// email app or WhatsApp), or fills it in for them after a phone call. One answer
// per job. It is kept on the job's construction record (record.feedback).
//
// The link is a signed token (<job id>.<mac>): sending to someone else cancels
// the old link, and it stops working 90 days after the last send.
import crypto from "node:crypto";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import logger from "../../../utils/logger.js";
import { describeError } from "../../../utils/describeError.js";
import { notify } from "../../notification/service/notificationService.js";
import { loadJobOpportunity, rowFor, saveRecord } from "../../construction/service/constructionService.js";
import { recipientOf } from "../../construction/service/docShareService.js";
import { recordSystemEvent } from "./leadWorkflowService.js";
import { assignedUserIds, customerLabel } from "./opportunityPeople.js";

const { BusinessUnit, ConstructionJob, Opportunity, sequelize } = db;
const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });
const notFoundLink = () => httpError(404, "This feedback link is not valid any more. Please ask us to send it again.");

export const LINK_DAYS = 90;
const CLOSE_STAGE = 9;
const RECOMMEND = ["yes", "maybe", "no"];
const MAX_TEXT = 2000;
export const MAX_REFERRALS = 3;
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

const mac = (opportunityId, salt) => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET env var is not set");
    return crypto.createHmac("sha256", process.env.JWT_SECRET).update(`feedback:${opportunityId}:${salt}`).digest("base64url").slice(0, 32);
};
const tokenFor = (opportunityId, feedback) => `${opportunityId}.${mac(opportunityId, feedback.linkSalt)}`;

/** What the office screens see of record.feedback: everything but the link's secret. */
export const presentFeedback = (feedback) => ({
    sentAt: feedback?.sentAt ?? null,
    sentTo: feedback?.to ?? null,
    via: feedback?.via ?? null,
    sends: feedback?.sends ?? [],
    response: feedback?.response ?? null,
});

const text = (value) => String(value ?? "").trim().slice(0, MAX_TEXT);
const stars = (value, field, required) => {
    if ((value === undefined || value === null || value === 0 || value === "") && !required) return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 5) throw httpError(400, "Choose a rating from 1 to 5 stars", [{ field, message: "1 to 5 stars." }]);
    return n;
};

const line = (value, max) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);

/**
 * The people the client is willing to refer: willRefer "yes" with one to three
 * { name, phone and/or email, note? }, and their word that those people are happy
 * to be contacted. "no" (or nothing) keeps none. Returns the fields to store.
 */
const referralsFrom = (body) => {
    const willRefer = body.willRefer === "yes" || body.willRefer === "no" ? body.willRefer : "";
    if (willRefer !== "yes") return { willRefer, referrals: [] };
    const list = (Array.isArray(body.referrals) ? body.referrals : []).filter((r) => r && typeof r === "object");
    if (!list.length) throw httpError(400, "Add the name and a phone number or email of the person you would like to refer", [{ field: "referrals", message: "Add at least one person." }]);
    if (list.length > MAX_REFERRALS) throw httpError(400, `Share at most ${MAX_REFERRALS} people`, [{ field: "referrals", message: `At most ${MAX_REFERRALS}.` }]);
    const referrals = list.map((r, i) => {
        const who = `Person ${i + 1}`;
        const name = line(r.name, 120);
        const phone = line(r.phone, 30);
        const email = line(r.email, 254);
        if (!name) throw httpError(400, `${who}: add their name`, [{ field: "referrals", message: `${who}: add their name.` }]);
        if (!phone && !email) throw httpError(400, `${who}: add a phone number or an email`, [{ field: "referrals", message: `${who}: add a phone number or an email.` }]);
        if (phone && !/^[+\d][\d\s().-]{6,28}$/.test(phone)) throw httpError(400, `${who}: that phone number does not look right`, [{ field: "referrals", message: `${who}: check the phone number.` }]);
        if (email && !EMAIL_RE.test(email)) throw httpError(400, `${who}: that email address does not look right`, [{ field: "referrals", message: `${who}: check the email address.` }]);
        return { name, phone, email, note: line(r.note, 300) };
    });
    if (body.referralConsent !== true) throw httpError(400, "Please confirm the people you named are happy for us to contact them", [{ field: "referralConsent", message: "Tick to confirm." }]);
    return { willRefer, referrals, referralConsent: true };
};

/** The form's answers, checked. */
const answersFrom = (body) => {
    const rating = stars(body.rating, "rating", true);
    if (!RECOMMEND.includes(body.recommend)) throw httpError(400, "Say whether they would recommend us", [{ field: "recommend", message: "Yes, maybe or no." }]);
    return {
        rating,
        workmanship: stars(body.workmanship, "workmanship", false),
        communication: stars(body.communication, "communication", false),
        recommend: body.recommend,
        comments: text(body.comments),
        issues: text(body.issues),
        allowTestimonial: body.allowTestimonial === true,
        ...referralsFrom(body),
    };
};

const assertOpen = (opportunity) => {
    if (opportunity.stage !== CLOSE_STAGE) throw httpError(409, "Feedback is collected at the Close stage");
    if (opportunity.lifecycle !== "Active") throw httpError(409, `This job is already ${opportunity.lifecycle.toLowerCase()}`);
};

/** Runs `change(feedback, record)` on the locked record and saves what it returns. */
const changeFeedback = (opportunity, actor, change) =>
    sequelize.transaction(async (transaction) => {
        const row = await rowFor(opportunity, { transaction, lock: true });
        const next = change(row.record.feedback ?? {}, row.record);
        await saveRecord(row, { ...row.record, ...next }, actor, transaction);
        return next.feedback;
    });

// ---- The office ---------------------------------------------------------------------

const openJob = async (id, actor) => {
    const opportunity = await loadJobOpportunity(parseId(id, "opportunity id"), actor);
    assertOpen(opportunity);
    return opportunity;
};

/** { via: email|whatsapp, to } → records who the form went to; returns linkToken for the message. */
export const sendFeedbackForm = async (id, body = {}, actor) => {
    const opportunity = await openJob(id, actor);
    const via = String(body.via ?? "");
    if (!["email", "whatsapp"].includes(via)) throw httpError(400, "via is email or whatsapp");
    const to = recipientOf(via, body.to);
    const feedback = await changeFeedback(opportunity, actor, (before) => {
        if (before.response) throw httpError(409, "Feedback has already been received for this job");
        // The same person keeps their link.
        const linkSalt = before.linkSalt && before.to?.toLowerCase() === to.toLowerCase() ? before.linkSalt : crypto.randomBytes(12).toString("hex");
        const sent = { at: new Date().toISOString(), by: actor?.name ?? "", via, to };
        return { feedback: { sentAt: sent.at, via, to, linkSalt, sends: [...(before.sends ?? []), sent].slice(-10) } };
    });
    await recordSystemEvent(opportunity, `Feedback form sent to ${to} by ${via === "email" ? "email" : "WhatsApp"}`, actor).catch(() => {});
    return { linkToken: tokenFor(opportunity.id, feedback) };
};

/** The link already sent, to copy it again. */
export const feedbackLink = async (id, actor) => {
    const opportunity = await openJob(id, actor);
    const row = await ConstructionJob.findOne({ where: { opportunityId: opportunity.id } });
    const feedback = row?.record?.feedback;
    if (!feedback?.linkSalt) throw httpError(409, "The feedback form has not been sent yet");
    return { linkToken: tokenFor(opportunity.id, feedback) };
};

/**
 * The office fills the form in for the client (a phone call), or records that
 * they did not want to give feedback: { declined: true, note }. It never
 * replaces what the client sent in themselves.
 */
export const recordFeedback = async (id, body = {}, actor) => {
    const opportunity = await openJob(id, actor);
    const answers = body.declined === true ? { declined: true, comments: text(body.comments) } : answersFrom(body);
    if (answers.declined && !answers.comments) throw httpError(400, "Note why there is no feedback", [{ field: "comments", message: "A short reason." }]);
    const response = { ...answers, source: "staff", by: actor?.name ?? "", at: new Date().toISOString() };
    await changeFeedback(opportunity, actor, (before, record) => {
        if (before.response?.source === "customer") throw httpError(409, "The client has already sent their own feedback");
        return { feedback: { ...before, response }, ...reopenDefects(record, response) };
    });
    await recordSystemEvent(opportunity, response.declined ? "Feedback: the client did not give any" : `Feedback recorded: ${response.rating} of 5 stars`, actor).catch(() => {});
};

/** Something reported as not right: "no defects open" has to be confirmed again. */
const reopenDefects = (record, response) => {
    if (!response.issues || !record.closeout?.defects) return {};
    // eslint-disable-next-line no-unused-vars
    const { defects, ...closeout } = record.closeout;
    return { closeout };
};

// ---- The client's link (no sign-in; the token is the authority) ----------------------

const fromToken = async (token) => {
    const [idPart, given] = String(token || "").split(".");
    const id = Number(idPart);
    if (!Number.isInteger(id) || id <= 0 || !given) throw notFoundLink();
    const row = await ConstructionJob.findOne({ where: { opportunityId: id } });
    const feedback = row?.record?.feedback;
    if (!feedback?.linkSalt) throw notFoundLink();
    const expected = Buffer.from(mac(id, feedback.linkSalt));
    const got = Buffer.from(given);
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) throw notFoundLink();
    if (Date.now() - new Date(feedback.sentAt).getTime() > LINK_DAYS * 86400000) throw notFoundLink();
    const opportunity = await Opportunity.findByPk(id);
    if (!opportunity) throw notFoundLink();
    return { opportunity, feedback };
};

const open = (opportunity, feedback) => !feedback.response && opportunity.stage === CLOSE_STAGE && opportunity.lifecycle === "Active";

/** What the client sees at their link. */
export const getPublicFeedback = async (token) => {
    const { opportunity, feedback } = await fromToken(token);
    const unit = await BusinessUnit.findByPk(opportunity.businessUnitId);
    return {
        number: opportunity.number,
        firstName: opportunity.customerFirstName ?? "",
        site: [opportunity.siteLine1, [opportunity.siteSuburb, opportunity.siteState, opportunity.sitePostcode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
        open: open(opportunity, feedback),
        business: { name: unit?.name ?? null, legalName: unit?.legalName ?? null, brand: unit?.brand ?? null },
    };
};

export const submitPublicFeedback = async (token, body = {}) => {
    const { opportunity, feedback } = await fromToken(token);
    const closed = () => httpError(409, "Feedback for this job has already been received. Thank you.");
    if (!open(opportunity, feedback)) throw closed();
    const response = { ...answersFrom(body), source: "customer", at: new Date().toISOString() };
    await changeFeedback(opportunity, null, (before, record) => {
        if (before.response) throw closed(); // sent twice at once
        return { feedback: { ...before, response }, ...reopenDefects(record, response) };
    });
    const referred = response.referrals?.length ?? 0;
    await recordSystemEvent(opportunity, `Client feedback: ${response.rating} of 5 stars${response.issues ? ", with something still not right" : ""}${referred ? `, and ${referred} referral${referred === 1 ? "" : "s"} shared` : ""}`, null).catch(() => {});
    await notify({
        event: "feedback.received",
        title: `${opportunity.number}: client feedback, ${response.rating} of 5 stars`,
        body: `${customerLabel(opportunity)}${response.issues ? ` — still not right: ${response.issues.slice(0, 200)}` : ""}${referred ? ` — shared ${referred} referral${referred === 1 ? "" : "s"}: see the Close stage` : ""}`,
        userIds: assignedUserIds(opportunity),
        ...(response.issues ? { priority: "high" } : {}),
        opportunity,
    }).catch((err) => logger.error(`Feedback notification for ${opportunity.number}: ${describeError(err)}`));
    return { received: true };
};
