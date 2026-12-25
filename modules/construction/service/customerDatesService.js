// The days the customer can do (Construction → Crew & dates, step 2). The
// office records them while on the phone, or sends the customer a link where
// they pick them. Kept on the customer_slots task as half-days
// { id, date, time: morning|afternoon }; the crew is then booked on those days
// (constructionService.lockSchedule).
//
// The link is a signed token (<job id>.<mac>). It stops working 60 days after
// it was last shared, and sending it to a different address (or number) on the
// same channel cancels the one before.
import crypto from "node:crypto";
import db from "../../../models/index.js";
import logger from "../../../utils/logger.js";
import { describeError } from "../../../utils/describeError.js";
import { notify } from "../../notification/service/notificationService.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { EMPTY_RECORD, NO_PICKED_CREW_LEFT, availabilityOf, crewIdsOf, freeCrewsFor, loadJobOpportunity, pickedCrewsOf, present, rowFor, saveRecord, todayFor } from "./constructionService.js";
import { recipientOf } from "./docShareService.js";

const { BusinessUnit, ConstructionJob, CrewBooking, Opportunity, sequelize } = db;

const LINK_DAYS = 60;
const MAX_SLOTS = 130;
const MAX_AHEAD_DAYS = 366;
const OFFERED_WORKING_DAYS = 30; // six weeks on the customer's page
const CONSTRUCTION_STAGE = 7;
const TIMES = ["morning", "afternoon"];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });
const notFoundLink = () => httpError(404, "This link is not valid any more. Please ask us to send it again.");

const atNoon = (iso) => new Date(`${iso}T12:00:00Z`);
const addDays = (iso, n) => new Date(atNoon(iso).getTime() + n * 86400000).toISOString().slice(0, 10);
const validDay = (v) => DAY.test(v) && !Number.isNaN(atNoon(v).getTime()) && atNoon(v).toISOString().slice(0, 10) === v;
const keyOf = (s) => `${s.date}:${s.time}`;
const byDate = (a, b) => a.date.localeCompare(b.date) || TIMES.indexOf(a.time) - TIMES.indexOf(b.time);

const readSlots = (value, label) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw httpError(400, `${label} must be a list`);
    if (value.length > MAX_SLOTS) throw httpError(400, `At most ${MAX_SLOTS} half-days`);
    const out = new Map();
    for (const item of value) {
        const date = String(item?.date ?? "");
        const time = String(item?.time ?? "");
        if (!validDay(date)) throw httpError(400, "Pick a date");
        if (!TIMES.includes(time)) throw httpError(400, "Time is morning or afternoon");
        out.set(`${date}:${time}`, { date, time });
    }
    return [...out.values()];
};

/**
 * Puts a new list of the customer's half-days on the record. With none left the step is open again; a crew
 * already booked on a day that has dropped off the list re-opens Lock crew & date.
 */
const putAvailability = async (record, slots, { source, by, opportunityId, today, transaction }) => {
    if (slots.length > MAX_SLOTS) throw httpError(400, `At most ${MAX_SLOTS} half-days`);
    const before = record.tasks.customer_slots ?? {};
    const known = new Map(availabilityOf(before).map((s) => [keyOf(s), s.id]));
    const next = {
        ...before,
        slots: slots.map((s) => ({ id: known.get(keyOf(s)) ?? `s${crypto.randomBytes(5).toString("hex")}`, date: s.date, time: s.time })).sort(byDate),
        source,
        confirmedAt: new Date().toISOString(),
        confirmedBy: by,
    };
    delete next.confirmedId;
    if (!next.slots.length) Object.assign(next, { done: false, doneAt: undefined, doneBy: undefined });
    record.tasks.customer_slots = next;

    const lock = record.tasks.lock_crew;
    if (!lock?.done) return;
    const canDo = new Set(next.slots.map((s) => s.date));
    const held = await CrewBooking.findAll({ where: { opportunityId }, attributes: ["day"], raw: true, transaction });
    if (held.some((r) => r.day >= today && !canDo.has(r.day))) record.tasks.lock_crew = { ...lock, done: false, doneAt: undefined, doneBy: undefined };
};

const copyRecord = (current) => ({ ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } });

/**
 * { add?: [{ date, time }], remove?: [{ date, time }] } → the customer's days as told to the office.
 * Only the half-days named change, so an answer the customer sent meanwhile is not overwritten.
 */
export const changeCustomerDates = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const add = readSlots(body.add, "add");
    const remove = new Set(readSlots(body.remove, "remove").map(keyOf));
    if (!add.length && !remove.size) throw httpError(400, "Nothing to change");
    const today = await todayFor(opportunity.businessUnitId);
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = copyRecord(current);
        const list = new Map(availabilityOf(record.tasks.customer_slots).map((s) => [keyOf(s), { date: s.date, time: s.time }]));
        for (const key of remove) list.delete(key);
        const fresh = add.filter((s) => !list.has(keyOf(s)));
        const passed = fresh.filter((s) => s.date < today);
        if (passed.length) throw httpError(400, `${passed[0].date} has passed`);
        if (fresh.some((s) => s.date > addDays(today, MAX_AHEAD_DAYS))) throw httpError(400, "Pick a date within the next year");
        // The crew picked in step 1 is the one that has to be free (any crew of the unit until one is picked).
        const picked = crewIdsOf(record);
        if (fresh.length && (await pickedCrewsOf(opportunity.businessUnitId, record, transaction)).noneLeft)
            throw httpError(409, NO_PICKED_CREW_LEFT, [{ field: "slots", message: NO_PICKED_CREW_LEFT }]);
        const free = await freeCrewsFor(opportunity.businessUnitId, fresh, { ownJob: opportunity.id, crewIds: picked, transaction });
        const none = [...new Set(fresh.filter((_, i) => !free[i].length).map((s) => `${s.date} (${s.time})`))];
        if (none.length) {
            const who = picked.length ? "The crew picked for this job is not free" : "No crew has marked itself free";
            throw httpError(409, `${who} on ${none.join(", ")}`, none.map((d) => ({ field: "slots", message: `${picked.length ? "The crew picked for this job is not free" : "No crew is free"} on ${d}.` })));
        }
        for (const s of fresh) list.set(keyOf(s), s);
        await putAvailability(record, [...list.values()], { source: "phone", by: actor?.name ?? "", opportunityId: opportunity.id, today, transaction });
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    return present(row, opportunity);
};

// ---- the customer's link ------------------------------------------------------

const mac = (opportunityId, salt) => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET env var is not set");
    return crypto.createHmac("sha256", process.env.JWT_SECRET).update(`customer-dates:${opportunityId}:${salt}`).digest("base64url").slice(0, 32);
};
const expired = (task) => !task?.linkSalt || Date.now() - new Date(task.linkSentAt).getTime() > LINK_DAYS * 86400000;

/** Makes (or keeps) the job's link and records who shared it; `send` = { via, to } when it is being sent. */
const shareLink = async (opportunity, actor, send) => {
    let salt;
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = copyRecord(current);
        const task = record.tasks.customer_slots ?? {};
        // The customer would be offered no days at all: say why to the office instead of sending an empty page.
        if ((await pickedCrewsOf(opportunity.businessUnitId, record, transaction)).noneLeft) throw httpError(409, NO_PICKED_CREW_LEFT.replace("then record the dates", "then send the customer the link"));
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
    await recordSystemEvent(opportunity, `Date picker link shared with ${to} by ${via === "email" ? "email" : "WhatsApp"}`, actor).catch(() => {});
    return data;
};

/** The link to copy and paste anywhere: the record plus linkToken. */
export const customerDatesLink = async (opportunityId, actor) => shareLink(await loadJobOpportunity(opportunityId, actor), actor, null);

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
 * The working days from tomorrow on which a crew can be booked for this job, with the halves that can: [{ date, times: ["morning", "afternoon"] }].
 * Once crews are picked for the job (`crewIds`) only theirs count, so the customer is never offered a half-day the job's own crew cannot do.
 */
const offeredDays = async (opportunity, today, crewIds = null, transaction = null) => {
    const days = [];
    for (let n = 1; days.length < OFFERED_WORKING_DAYS; n++) {
        const date = addDays(today, n);
        if (![0, 6].includes(atNoon(date).getUTCDay())) days.push({ date });
    }
    const halves = days.flatMap((d) => TIMES.map((time) => ({ date: d.date, time })));
    const free = await freeCrewsFor(opportunity.businessUnitId, halves, { ownJob: opportunity.id, crewIds, transaction });
    return days
        .map((d) => ({ date: d.date, times: TIMES.filter((time) => free[halves.findIndex((h) => h.date === d.date && h.time === time)].length) }))
        .filter((d) => d.times.length);
};

/** "booked" once the crew and dates are locked, "closed" once the job is not under construction any more. */
const stateOf = async (opportunity, record, transaction = null) => {
    if (opportunity.lifecycle !== "Active" || Number(opportunity.stage) > CONSTRUCTION_STAGE) return "closed";
    if (!record.tasks?.lock_crew?.lockedAt) return "open";
    return (await CrewBooking.count({ where: { opportunityId: opportunity.id }, transaction })) ? "booked" : "open";
};

export const getPublicCustomerDates = async (token) => {
    const { row, opportunity } = await fromToken(token);
    const record = { ...EMPTY_RECORD, ...row.record };
    const task = record.tasks.customer_slots;
    const unit = await BusinessUnit.findByPk(opportunity.businessUnitId);
    const state = await stateOf(opportunity, record);
    const offeredList = state === "open" ? await offeredDays(opportunity, await todayFor(opportunity.businessUnitId), crewIdsOf(record)) : [];
    const days = offeredList.map((d) => d.date);
    const times = Object.fromEntries(offeredList.map((d) => [d.date, d.times])); // the halves a crew is free for, per day
    const offered = new Set(days);
    return {
        number: opportunity.number,
        firstName: opportunity.customerFirstName || "",
        site: [opportunity.siteLine1, [opportunity.siteSuburb, opportunity.siteState, opportunity.sitePostcode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
        business: { name: unit?.name ?? null, legalName: unit?.legalName ?? null, brand: unit?.brand ?? null },
        state,
        days,
        times,
        picked: availabilityOf(task).filter((s) => offered.has(s.date)).map((s) => ({ date: s.date, time: s.time })),
        answeredAt: task.source === "customer" ? (task.confirmedAt ?? null) : null,
        booked: state === "booked" ? { start: record.installWindowStart, end: record.installWindowEnd || record.installWindowStart } : null,
    };
};

/** { name, slots: [{ date, time }] } → the customer's answer for the days on their page (it replaces what was there for those days). */
export const submitPublicCustomerDates = async (token, body = {}) => {
    const { opportunity } = await fromToken(token);
    const name = String(body.name ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!name) throw httpError(400, "Enter your name", [{ field: "name", message: "Enter your name." }]);
    const slots = readSlots(body.slots, "slots");
    if (!slots.length) throw httpError(400, "Pick at least one day", [{ field: "slots", message: "Pick at least one day." }]);
    const today = await todayFor(opportunity.businessUnitId);
    let sentById = null;
    await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = copyRecord(current);
        const state = await stateOf(opportunity, record, transaction);
        if (state !== "open") throw httpError(409, state === "booked" ? "Your install date is already booked. Please call us to change it." : "These dates can no longer be changed. Please call us.");
        const offeredList = await offeredDays(opportunity, today, crewIdsOf(record), transaction);
        const offered = new Set(offeredList.map((d) => d.date));
        const timesOn = new Map(offeredList.map((d) => [d.date, d.times]));
        if (slots.some((s) => !timesOn.get(s.date)?.includes(s.time))) throw httpError(409, "Some of those days are no longer available. Please reload the page and choose again.");
        const kept = availabilityOf(record.tasks.customer_slots).filter((s) => !offered.has(s.date));
        await putAvailability(record, [...kept.map((s) => ({ date: s.date, time: s.time })), ...slots], { source: "customer", by: name, opportunityId: opportunity.id, today, transaction });
        sentById = record.tasks.customer_slots.linkSentById;
        await saveRecord(current, record, null, transaction);
    });
    const count = new Set(slots.map((s) => s.date)).size;
    const days = `${count} day${count === 1 ? "" : "s"}`;
    await recordSystemEvent(opportunity, `${name} chose ${days} they can do for the install, from their link`, null).catch(() => {});
    if (sentById)
        await notify({
            event: "construction.dates.picked",
            title: `${opportunity.number}: the customer chose their dates`,
            body: `${name} can do ${days}. Book the crew under Construction, Crew & dates.`,
            userIds: [sentById],
            businessUnitId: opportunity.businessUnitId,
            opportunity,
            dedupeKey: `customer-dates:${opportunity.id}:${Date.now()}`,
        }).catch((err) => logger.warn(`Customer dates notice failed: ${describeError(err)}`));
    return getPublicCustomerDates(token);
};
