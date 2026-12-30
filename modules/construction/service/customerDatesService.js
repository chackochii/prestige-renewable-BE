// The install dates offered to the customer (Construction → Crew & dates, step 2).
// The office books the crew on the dates it wants (constructionService.offerDates,
// which holds them on the crew calendar), then sends the customer a link. The
// customer can only accept those dates, or reject them and say why; they cannot
// pick their own. The office can also write the customer's answer down when they
// give it by phone. A rejection frees the held days so the office can offer new
// ones on the same link; an acceptance waits for the office to lock the crew in
// (constructionService.lockSchedule).
//
// The offers and their answers are kept on the customer_slots task (dateOffers.js).
// The link is a signed token (<job id>.<mac>). It stops working 60 days after it
// was last shared, and sending it to a different address (or number) on the
// same channel cancels the one before. One link serves every offer made on the job.
import crypto from "node:crypto";
import db from "../../../models/index.js";
import logger from "../../../utils/logger.js";
import { describeError } from "../../../utils/describeError.js";
import { notify } from "../../notification/service/notificationService.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { answerProblem, currentOffer, pageState, withAnswer } from "../dateOffers.js";
import { EMPTY_RECORD, loadJobOpportunity, present, rowFor, saveRecord } from "./constructionService.js";
import { recipientOf } from "./docShareService.js";

const { BusinessUnit, ConstructionJob, CrewBooking, Opportunity, sequelize } = db;

const LINK_DAYS = 60;
const CONSTRUCTION_STAGE = 7;

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });
const notFoundLink = () => httpError(404, "This link is not valid any more. Please ask us to send it again.");
const isClosed = (opportunity) => opportunity.lifecycle !== "Active" || Number(opportunity.stage) > CONSTRUCTION_STAGE;
const copyRecord = (current) => ({ ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } });

/** "2027-02-01 to 2027-02-03" (or the one date) for an offer's days. */
const rangeOf = (offer) => {
    const days = (offer?.days ?? []).map((d) => d.date);
    return days.length > 1 ? `${days[0]} to ${days[days.length - 1]}` : (days[0] ?? "");
};

// ---- the customer's link ------------------------------------------------------

const mac = (opportunityId, salt) => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET env var is not set");
    return crypto.createHmac("sha256", process.env.JWT_SECRET).update(`customer-dates:${opportunityId}:${salt}`).digest("base64url").slice(0, 32);
};
const expired = (task) => !task?.linkSalt || Date.now() - new Date(task.linkSentAt).getTime() > LINK_DAYS * 86400000;

/**
 * Makes (or keeps) the job's link and records who shared it; `send` = { via, to } when it is being sent.
 * Sending needs dates waiting for the customer's answer; copying the link needs dates to have been offered.
 */
const shareLink = async (opportunity, actor, send) => {
    let salt;
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = copyRecord(current);
        const task = record.tasks.customer_slots ?? {};
        const offer = currentOffer(task);
        if (send ? offer?.status !== "offered" : !offer) throw httpError(409, "Offer the dates to the customer first (book the crew), then send the link.");
        const before = send ? task.linkTo?.[send.via] : null;
        const renew = expired(task) || Boolean(before && before.toLowerCase() !== send.to.toLowerCase());
        salt = renew ? crypto.randomBytes(12).toString("hex") : task.linkSalt;
        const now = new Date().toISOString();
        const linkTo = { ...(renew ? {} : task.linkTo), ...(send ? { [send.via]: send.to } : {}) };
        record.tasks.customer_slots = {
            ...task,
            linkSalt: salt,
            linkSentAt: now,
            linkSentBy: actor?.name ?? "",
            linkSentById: actor?.id ?? null,
            linkTo,
            ...(send ? { sends: [...(task.sends ?? []), { at: now, by: actor?.name ?? "", via: send.via, to: send.to }].slice(-10) } : {}),
        };
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    return { ...(await present(row, opportunity)), linkToken: `${opportunity.id}.${mac(opportunity.id, salt)}` };
};

/** { via: email|whatsapp, to } → records who the link is going to; the record plus linkToken for the message. */
export const shareCustomerDates = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const via = String(body.via ?? "");
    if (!["email", "whatsapp"].includes(via)) throw httpError(400, "via is email or whatsapp");
    const to = recipientOf(via, body.to);
    const data = await shareLink(opportunity, actor, { via, to });
    await recordSystemEvent(opportunity, `Install dates link shared with ${to} by ${via === "email" ? "email" : "WhatsApp"}`, actor).catch(() => {});
    return data;
};

/** The link to copy and paste anywhere: the record plus linkToken. */
export const customerDatesLink = async (opportunityId, actor) => shareLink(await loadJobOpportunity(opportunityId, actor), actor, null);

// ---- the answer ----------------------------------------------------------------

/**
 * { offerId, answer: "accept" | "reject", name, reason? } → the newest offer, answered. A rejection (which needs a
 * reason) frees the crew days held for the offer. `via` is "link" (the customer) or "phone" (the office wrote it down).
 */
const takeAnswer = async (opportunity, body, { via, actor = null }) => {
    if (isClosed(opportunity)) throw httpError(409, "These dates can no longer be changed. Please call us.");
    if (!body.offerId) throw httpError(400, "Please reload the page and try again.");
    const at = new Date().toISOString();
    let answered;
    let sentById = null;
    await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = copyRecord(current);
        const task = record.tasks.customer_slots ?? {};
        if (record.tasks.lock_crew?.lockedAt) throw httpError(409, "The install date is already booked. Please call us to change it.");
        const offer = currentOffer(task);
        const problem = answerProblem(offer, body);
        if (problem) throw httpError(problem.status, problem.message, problem.field ? [{ field: problem.field, message: problem.fieldMessage }] : undefined);
        answered = withAnswer(offer, { answer: body.answer, name: body.name, reason: body.reason, via, recordedBy: actor?.name, at });
        record.tasks.customer_slots = { ...task, offers: [...task.offers.slice(0, -1), answered] };
        if (answered.status === "rejected") {
            // The dates did not suit: the crew's days are free for other jobs again, and the step is open.
            await CrewBooking.destroy({ where: { opportunityId: opportunity.id }, transaction });
            Object.assign(record.tasks.customer_slots, { done: false, doneAt: undefined, doneBy: undefined });
        }
        sentById = task.linkSentById ?? null;
        await saveRecord(current, record, actor, transaction);
    });
    const accepted = answered.status === "accepted";
    const range = rangeOf(answered);
    const who = answered.answeredBy;
    const text = via === "phone" ? `${actor?.name || "The office"} recorded by phone that ${who} ${accepted ? "accepted" : "rejected"} the install dates (${range})` : `${who} ${accepted ? "accepted" : "rejected"} the install dates (${range}) from their link`;
    await recordSystemEvent(opportunity, accepted ? text : `${text}: "${answered.reason.slice(0, 200)}"`, actor).catch(() => {});
    const ids = via === "link" ? [...new Set([sentById, answered.offeredById].filter(Boolean))] : [];
    if (ids.length)
        await notify({
            event: accepted ? "construction.dates.accepted" : "construction.dates.rejected",
            title: `${opportunity.number}: the customer ${accepted ? "accepted" : "rejected"} the install dates`,
            body: accepted ? `${who} accepted ${range}. Lock the crew and dates under Construction, Crew & dates.` : `${who} rejected ${range}: "${answered.reason.slice(0, 200)}". The crew's days are free again - offer new dates.`,
            userIds: ids,
            businessUnitId: opportunity.businessUnitId,
            opportunity,
            dedupeKey: `customer-dates:${opportunity.id}:${answered.id}`,
        }).catch((err) => logger.warn(`Customer dates notice failed: ${describeError(err)}`));
    return answered;
};

/** The office writes down the answer the customer gave by phone: { offerId, answer, name, reason? } → the record. */
export const recordDatesAnswer = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    await takeAnswer(opportunity, body, { via: "phone", actor });
    return present(await ConstructionJob.findOne({ where: { opportunityId: opportunity.id } }), opportunity);
};

// ---- the customer's page (no sign-in; the token is the authority) --------------

const fromToken = async (token) => {
    const [idPart, given] = String(token || "").split(".");
    const id = Number(idPart);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647 || !given) throw notFoundLink();
    const row = await ConstructionJob.findOne({ where: { opportunityId: id } });
    const task = row?.record?.tasks?.customer_slots;
    if (expired(task)) throw notFoundLink();
    const expected = Buffer.from(mac(id, task.linkSalt));
    const got = Buffer.from(given);
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) throw notFoundLink();
    const opportunity = await Opportunity.findByPk(id);
    if (!opportunity) throw notFoundLink();
    return { row, opportunity };
};

/**
 * What the customer's page shows: the dates on offer and the state of them - "offered" (the customer can answer),
 * "accepted" or "rejected" (their answer, with the reason), "booked" (locked in), "none" or "closed".
 */
export const getPublicCustomerDates = async (token) => {
    const { row, opportunity } = await fromToken(token);
    const record = { ...EMPTY_RECORD, ...row.record };
    const offer = currentOffer(record.tasks.customer_slots);
    const unit = await BusinessUnit.findByPk(opportunity.businessUnitId);
    const locked = Boolean(record.tasks.lock_crew?.lockedAt) && (await CrewBooking.count({ where: { opportunityId: opportunity.id } })) > 0;
    const state = pageState({ offer, locked, closed: isClosed(opportunity) });
    const shown = ["offered", "accepted", "rejected"].includes(state) || (state === "booked" && offer?.status === "accepted") ? offer : null;
    return {
        number: opportunity.number,
        firstName: opportunity.customerFirstName || "",
        site: [opportunity.siteLine1, [opportunity.siteSuburb, opportunity.siteState, opportunity.sitePostcode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
        business: { name: unit?.name ?? null, legalName: unit?.legalName ?? null, brand: unit?.brand ?? null },
        state,
        offer: shown ? { id: shown.id, days: shown.days, offeredAt: shown.offeredAt } : null,
        answer: shown && shown.status !== "offered" ? { status: shown.status, at: shown.answeredAt, by: shown.answeredBy, reason: shown.reason ?? null } : null,
        booked: state === "booked" ? { start: record.installWindowStart, end: record.installWindowEnd || record.installWindowStart } : null,
    };
};

/** { offerId, answer: "accept" | "reject", name, reason? } → the customer's answer to the dates on their page; the page, answered. */
export const submitPublicCustomerDates = async (token, body = {}) => {
    const { opportunity } = await fromToken(token);
    await takeAnswer(opportunity, body, { via: "link" });
    return getPublicCustomerDates(token);
};
