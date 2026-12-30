// Construction on the server: the job's construction record, and the three
// scheduling steps that touch the crew calendar:
//   1. crew availability  - which crew is free (the calendar: modules/crew;
//                           construction only reads it)
//   2. customer dates     - the office books the crew on the dates it wants
//                           (offerDates: the days are held on the calendar), the
//                           customer accepts or rejects them with a reason
//                           (customerDatesService, dateOffers.js)
//   3. lock crew & date   - once the customer has accepted, the office locks the
//                           crew and dates in (lockSchedule); a rejection frees
//                           the held days again
// The record keeps what the screens fill in; the offers, the customer's answers
// and the lock are written only through their own calls, so they are always checked.
import { isDeepStrictEqual } from "node:util";
import { Op } from "sequelize";
import crypto from "node:crypto";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { unitDate } from "../../../utils/unitTime.js";
import { oneLine } from "../../../utils/text.js";
import { canAccessUnit } from "../../../utils/unitScope.js";
import { STATE_WORDS, covers, partsOf } from "../../crew/availability.js";
import { addOffer, currentOffer, daysOfBookings, lockProblem, newOffer, withdrawStanding } from "../dateOffers.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { destroyDocuments, removeStoredFiles } from "../../opportunity/service/leadAttachmentService.js";
import { checkPhotoSave } from "../photoRules.js";

const { BusinessUnit, ConstructionJob, Crew, CrewBooking, CrewDay, Opportunity, sequelize } = db;

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });

export const EMPTY_RECORD = { electricalContractor: "", civilContractor: "", installWindowStart: "", installWindowEnd: "", tasks: {}, variations: [] };
// What the client may set on the record directly; the install window comes from the lock.
const SETTABLE = ["electricalContractor", "civilContractor", "variations"];
// Keys of a task that only the server writes (checked first), kept when a task is saved.
const SERVER_OWNED = { customer_slots: ["offers", "slots", "source", "confirmedId", "confirmedAt", "confirmedBy", "offeredAt", "offeredBy", "linkSalt", "linkSentAt", "linkSentBy", "linkSentById", "linkTo", "sends"], lock_crew: ["lockedAt", "lockedBy"],
    // The pre-start pack: who it went to, the link, and what the crew approved (preStartService).
    prestart_pack: ["crewId", "crewName", "phone", "sentAt", "sentBy", "sentById", "linkSalt", "crew", "submittedAt"],
    // Documents shared with the client: when, how and to whom, and the link (docShareService).
    share_docs: ["ccewShare"],
};
export const PRESTART_PARTS = ["job_details", "boq_signoff", "tools", "swms"];
// The crew forms (crewFormService): each tab's send is recorded under its own task, written only by the server.
export const CREW_FORM_TASK_KEYS = ["crew_form_onsite", "crew_form_extras", "crew_form_warranty"];
const CREW_FORM_OWNED = ["crewId", "crewName", "phone", "email", "via", "sentAt", "sentBy", "sentById", "linkSalt", "submittedAt", "submittedBy", "sends"];
for (const key of CREW_FORM_TASK_KEYS) SERVER_OWNED[key] = CREW_FORM_OWNED;
const TASK_KEY = /^[a-z][a-z0-9_]{0,49}$/;

// Extra work on top of the accepted quote. A variation is priced before it goes to the customer.
const VARIATION_STATUSES = ["draft", "sent", "approved", "declined"];
const cleanVariations = (value) => {
    if (!Array.isArray(value)) throw httpError(400, "variations must be a list");
    if (value.length > 100) throw httpError(400, "At most 100 variations");
    const seen = new Set();
    return value.map((v, i) => {
        const at = `Variation ${i + 1}`;
        if (!v || typeof v !== "object" || Array.isArray(v)) throw httpError(400, `${at} is not valid`);
        const id = String(v.id ?? "");
        if (!/^[\w-]{1,40}$/.test(id) || seen.has(id)) throw httpError(400, `${at} needs its own id`);
        seen.add(id);
        const description = String(v.description ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
        if (!description) throw httpError(400, `${at}: describe the extra work`);
        const amount = Math.round(Number(v.amount ?? 0) * 100) / 100;
        if (!Number.isFinite(amount) || amount < 0 || amount > 10000000) throw httpError(400, `${at}: the amount is not valid`);
        const status = v.status ?? "draft";
        if (!VARIATION_STATUSES.includes(status)) throw httpError(400, `${at}: status is one of ${VARIATION_STATUSES.join(", ")}`);
        if (status !== "draft" && amount <= 0) throw httpError(400, `${at}: price it before it goes to the customer`);
        const out = { id, description, amount, status };
        // Who listed it, when the crew did.
        if (v.source === "crew") Object.assign(out, { source: "crew", by: String(v.by ?? "").slice(0, 120), ...(v.at ? { at: String(v.at).slice(0, 40) } : {}) });
        return out;
    });
};
const MAX_RECORD_BYTES = 1024 * 1024;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isoOf = (d) => d.toISOString().slice(0, 10);
const validDay = (v) => {
    if (!DAY.test(String(v))) return false;
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && isoOf(d) === v;
};
/** Today's date where the job's business unit is. */
export const todayFor = async (businessUnitId) => unitDate(await BusinessUnit.findByPk(businessUnitId));
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);

export const loadJobOpportunity = async (opportunityId, actor) => {
    const opportunity = await Opportunity.findByPk(parseId(opportunityId, "job (opportunity) id"));
    if (!opportunity || !canAccessUnit(actor, opportunity.businessUnitId)) throw httpError(404, "Job not found");
    return opportunity;
};

export const rowFor = async (opportunity, { transaction = null, lock = false } = {}) => {
    const [row] = await ConstructionJob.findOrCreate({
        where: { opportunityId: opportunity.id },
        defaults: { businessUnitId: opportunity.businessUnitId, record: {} },
        transaction,
        ...(lock && transaction ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    row.recordAsRead = structuredClone(row.record ?? {}); // what saveRecord compares against
    return row;
};

/** The days held on the calendar for this job, as the booking list the screens show (a row per crew per day). */
const bookingsOf = async (opportunityId, { transaction = null } = {}) => {
    const rows = await CrewBooking.findAll({ where: { opportunityId }, include: [{ model: Crew, as: "crew", attributes: ["id", "name", "type"] }], order: [["day", "ASC"], ["crewId", "ASC"]], transaction });
    return rows.map((r) => ({ id: `d${r.id}`, crewId: r.crewId, name: r.crew?.name ?? "", type: r.crew?.type ?? "internal", date: r.day, part: r.part }));
};

/** The record without the secrets that make the crew links (the salts), for the screens. */
export const withoutSalt = (record) => {
    const tasks = { ...record.tasks };
    for (const key of ["prestart_pack", ...CREW_FORM_TASK_KEYS]) {
        if (!tasks[key]?.linkSalt) continue;
        // eslint-disable-next-line no-unused-vars
        const { linkSalt, ...rest } = tasks[key];
        tasks[key] = rest;
    }
    if (tasks.customer_slots?.linkSalt) {
        // eslint-disable-next-line no-unused-vars
        const { linkSalt, linkTo, ...rest } = tasks.customer_slots;
        tasks.customer_slots = rest;
    }
    if (tasks.share_docs?.ccewShare?.linkSalt) {
        // eslint-disable-next-line no-unused-vars
        const { linkSalt, ...rest } = tasks.share_docs.ccewShare;
        tasks.share_docs = { ...tasks.share_docs, ccewShare: rest };
    }
    // eslint-disable-next-line no-unused-vars
    const { feedback, ...others } = record; // the Close stage's, with its own link secret
    return { ...others, tasks };
};

export const present = async (row, opportunity) => {
    const record = { ...EMPTY_RECORD, ...(row?.record ?? {}) };
    return {
        opportunityId: opportunity.id,
        record: { ...withoutSalt(record), crew: await bookingsOf(opportunity.id) },
        version: row?.version ?? 0,
        updatedAt: row?.updatedAt ?? null,
    };
};

/** The job's construction record (an empty one until something is saved) and its booked crew days. */
export const getConstruction = async (opportunityId, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const row = await ConstructionJob.findOne({ where: { opportunityId: opportunity.id } });
    return present(row, opportunity);
};

/** The part of one key a browser can write: a settable field, or a task without the server's own stamps. */
const contentOf = (record, key) => {
    const whole = { ...EMPTY_RECORD, ...record };
    if (SETTABLE.includes(key)) return JSON.parse(JSON.stringify(whole[key] ?? null));
    const owned = SERVER_OWNED[key] ?? [];
    return JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(whole.tasks?.[key] ?? {}).filter(([k]) => !owned.includes(k)))));
};

/** record.revs counts the changes to each field and task, so a save made from an out-of-date screen can be refused. */
const revisionsAfter = (before, after) => {
    const revs = { ...(before.revs ?? {}) };
    const keys = new Set([...SETTABLE, ...Object.keys(before.tasks ?? {}), ...Object.keys(after.tasks ?? {})]);
    for (const key of keys) if (!isDeepStrictEqual(contentOf(before, key), contentOf(after, key))) revs[key] = (revs[key] ?? 0) + 1;
    return revs;
};

export const saveRecord = async (row, next, actor, transaction) => {
    const record = { ...next, revs: revisionsAfter(row.recordAsRead ?? row.record ?? {}, next) };
    if (Buffer.byteLength(JSON.stringify(record)) > MAX_RECORD_BYTES) throw httpError(413, "The construction record is too large");
    await row.update({ record, version: row.version + 1, updatedById: actor?.id ?? null }, { transaction });
};

/**
 * { set?: { electricalContractor?, civilContractor?, variations? }, tasks?: { [taskKey]: {…} }, base?: { [key]: revision } } → the record.
 * base names the revision (record.revs) each sent key was edited from; if any has moved on since, nothing is saved (409).
 * A task sent replaces that task, except the keys only the server writes (the customer's days, the lock), which stay as they are.
 * The photos follow photoRules.js; a construction photo the save takes off the record has its document and its stored file deleted.
 */
export const saveConstruction = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const set = body.set && typeof body.set === "object" ? body.set : {};
    const tasks = body.tasks && typeof body.tasks === "object" && !Array.isArray(body.tasks) ? body.tasks : {};
    if (!Object.keys(set).length && !Object.keys(tasks).length) throw httpError(400, "Nothing to save");
    let goneFiles = [];
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const base = body.base && typeof body.base === "object" ? body.base : {};
        const stale = [...Object.keys(set), ...Object.keys(tasks)].filter((key) => Object.hasOwn(base, key) && Number(base[key]) !== (current.record.revs?.[key] ?? 0));
        if (stale.length) throw httpError(409, "Someone else changed this while you were editing, so your change was not saved. The latest version is now shown.");
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        for (const key of Object.keys(set)) {
            if (!SETTABLE.includes(key)) throw httpError(400, `${key} cannot be set here`);
            record[key] = key === "variations" ? cleanVariations(set[key]) : set[key];
        }
        for (const [key, task] of Object.entries(tasks)) {
            if (!TASK_KEY.test(key)) throw httpError(400, `"${key}" is not a task`);
            if (!task || typeof task !== "object" || Array.isArray(task)) throw httpError(400, `${key} must be an object`);
            const owned = SERVER_OWNED[key] ?? [];
            const kept = Object.fromEntries(owned.filter((k) => record.tasks[key]?.[k] !== undefined).map((k) => [k, record.tasks[key][k]]));
            const before = record.tasks[key] ?? {};
            const next = { ...Object.fromEntries(Object.entries(task).filter(([k]) => !owned.includes(k))), ...kept };
            // The crews picked for the job (one or several): whole numbers, once each.
            if (key === "crew_availability" && next.crewIds !== undefined) next.crewIds = [...new Set((Array.isArray(next.crewIds) ? next.crewIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 20);
            // Who approved a task is the signed-in user, not what the browser says.
            if (next.done && !before.done) Object.assign(next, { doneAt: new Date().toISOString(), doneBy: actor?.name ?? "" });
            else if (!next.done) {
                delete next.doneBy;
                // A part of the pre-start pack taken back from approved is no longer something the crew approved.
                const pack = record.tasks.prestart_pack;
                if (before.done && PRESTART_PARTS.includes(key) && pack?.crew?.parts?.[key]) {
                    const { [key]: _gone, ...parts } = pack.crew.parts; // eslint-disable-line no-unused-vars
                    record.tasks.prestart_pack = { ...pack, crew: { ...pack.crew, parts }, submittedAt: undefined };
                }
            }
            // "Done" means the client has been sent the CCEW that is on the job now.
            if (key === "share_docs" && next.done && !(next.ccew?.id && next.ccewShare?.fileId === Number(next.ccew.id))) {
                if (!before.done) throw httpError(409, "Share the CCEW with the client before marking this done");
                next.done = false;
                delete next.doneAt;
                delete next.doneBy;
            }
            record.tasks[key] = next;
        }
        const photos = checkPhotoSave(current.record.tasks ?? {}, record.tasks, Object.keys(tasks));
        if (photos.message) throw httpError(photos.status, photos.message);
        await saveRecord(current, record, actor, transaction);
        goneFiles = await destroyDocuments(opportunity.id, photos.removedIds, { category: "construction_photo", transaction });
        return current;
    });
    // The files go once the record no longer points at them; one that fails is logged and left behind.
    if (goneFiles.length) await removeStoredFiles(goneFiles);
    return present(row, opportunity);
};

// ---- 2 and 3. offer the dates, lock the crew & date ----------------------------
// (The customer's answer to the offer is customerDatesService.)

const PARTS = ["full", "first", "second"];
const offerId = () => `o${crypto.randomBytes(5).toString("hex")}`;

/**
 * { electricalContractor?, civilContractor?, bookings: [{ crewId, date, part }] }
 * → the crew's days held on the calendar for this job (replacing what it held), and a new offer of those
 * dates to the customer, who can only accept or reject it. An offer still waiting, or accepted but not
 * locked, is replaced by the new one; the customer's link stays the same.
 * A new day must be today or later, and one the crew marked itself free for with that time not taken by
 * another job; a day this job already holds unchanged is kept as it is. Every day that cannot be booked is
 * listed together. Once the crew and dates are locked they have to be released first.
 */
export const offerDates = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const bookings = Array.isArray(body.bookings) ? body.bookings : [];
    if (!bookings.length) throw httpError(400, "Book at least one crew day", [{ field: "bookings", message: "Book at least one crew day." }]);
    if (bookings.length > 400) throw httpError(400, "Book at most 400 days");
    const keyed = new Map();
    for (const [i, b] of bookings.entries()) {
        const crewId = parseId(b?.crewId, `booking ${i + 1} crew`);
        const date = String(b?.date ?? "");
        const part = b?.part ?? "full";
        if (!validDay(date)) throw httpError(400, `Booking ${i + 1}: pick a date`);
        if (!PARTS.includes(part)) throw httpError(400, `Booking ${i + 1}: part is full, first or second`);
        keyed.set(`${crewId}:${date}`, { crewId, day: date, part });
    }
    const wanted = [...keyed.values()];
    const dates = wanted.map((w) => w.day).sort();
    const start = dates[0];
    const end = dates[dates.length - 1];
    if (daysBetween(start, end) > 120) throw httpError(400, "The install window can be at most 120 days");
    const crewIds = [...new Set(wanted.map((w) => w.crewId))];
    const today = await todayFor(opportunity.businessUnitId);
    const at = new Date().toISOString();
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        if (record.tasks.lock_crew?.lockedAt) throw httpError(409, "The crew and dates are locked. Release the crew first to offer different dates.");
        const held = new Map((await CrewBooking.findAll({ where: { opportunityId: opportunity.id }, transaction })).map((r) => [`${r.crewId}:${r.day}`, r.part]));
        const fresh = wanted.filter((w) => held.get(`${w.crewId}:${w.day}`) !== w.part);
        // The crews are locked while their days are checked and booked, so two jobs cannot take the same time.
        const crews = await Crew.findAll({ where: { id: { [Op.in]: crewIds }, businessUnitId: opportunity.businessUnitId }, order: [["id", "ASC"]], lock: transaction.LOCK.UPDATE, transaction });
        const byId = new Map(crews.map((c) => [c.id, c]));
        for (const id of crewIds) {
            const c = byId.get(id);
            if (!c) throw httpError(400, "One of those crews is not in this business unit");
            if (!c.isActive && fresh.some((w) => w.crewId === id)) throw httpError(400, `${c.name} is not active`);
        }
        const passed = [...new Set(fresh.filter((w) => w.day < today).map((w) => w.day))].sort();
        if (passed.length) throw httpError(400, `Those days have passed: ${passed.join(", ")}`);
        // This job's earlier days go first, so changing the plan never clashes with itself.
        await CrewBooking.destroy({ where: { opportunityId: opportunity.id }, transaction });
        // Each new day must be one the crew marked itself free for, and no other job may hold that time.
        const days = [...new Set(fresh.map((w) => w.day))];
        const marks = fresh.length ? await CrewDay.findAll({ where: { crewId: { [Op.in]: crewIds }, day: { [Op.in]: days } }, attributes: ["crewId", "day", "state"], raw: true, transaction }) : [];
        const markOf = new Map(marks.map((m) => [`${m.crewId}:${m.day}`, m.state]));
        const others = fresh.length ? await CrewBooking.findAll({ where: { crewId: { [Op.in]: crewIds }, day: { [Op.in]: days } }, include: [{ model: Opportunity, as: "job", attributes: ["number"], required: false }], transaction }) : [];
        const clashes = [];
        for (const w of fresh) {
            const name = byId.get(w.crewId).name;
            const mark = markOf.get(`${w.crewId}:${w.day}`);
            if (!covers(mark, w.part)) {
                clashes.push(`${name} is ${mark ? STATE_WORDS[mark] : "not marked free"} on ${w.day}${w.part === "full" ? "" : ` (${w.part === "first" ? "morning" : "afternoon"} booking)`}`);
                continue;
            }
            const clash = others.find((o) => o.crewId === w.crewId && o.day === w.day && partsOf(o.part).some((p) => partsOf(w.part).includes(p)));
            if (clash) clashes.push(`${name} is already booked for ${clash.job?.number ?? "another job"} on ${w.day}`);
        }
        if (clashes.length) throw httpError(409, `Those days are not free: ${clashes.join("; ")}`, clashes.map((m) => ({ field: "bookings", message: m })));
        await CrewBooking.bulkCreate(wanted.map((w) => ({ ...w, opportunityId: opportunity.id, updatedById: actor?.id ?? null })), { transaction });
        for (const key of ["electricalContractor", "civilContractor"]) if (body[key] !== undefined) record[key] = oneLine(body[key], 200);
        // The new offer replaces any standing one, and the step needs the customer's answer again.
        const task = record.tasks.customer_slots ?? {};
        const offer = newOffer({ id: offerId(), days: daysOfBookings(wanted), crews: crewIds.map((id) => byId.get(id).name), by: actor?.name, byId: actor?.id, at });
        record.tasks.customer_slots = { ...task, offers: addOffer(task.offers, offer, at), done: false, doneAt: undefined, doneBy: undefined };
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    await recordSystemEvent(opportunity, `Install dates offered to the customer - ${start} to ${end}, ${wanted.length} crew day${wanted.length === 1 ? "" : "s"} held`, actor).catch(() => {});
    return present(row, opportunity);
};

/**
 * Locks the crew and dates in once the customer has accepted them: the install window runs from the first
 * held day to the last. The days were checked when they were offered, and have been held since.
 */
export const lockSchedule = async (opportunityId, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    let start = "";
    let end = "";
    let count = 0;
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        const held = await CrewBooking.findAll({ where: { opportunityId: opportunity.id }, attributes: ["day"], raw: true, transaction });
        const problem = lockProblem(currentOffer(record.tasks.customer_slots), held.length);
        if (problem) throw httpError(409, problem);
        const days = held.map((h) => h.day).sort();
        start = days[0];
        end = days[days.length - 1];
        count = held.length;
        record.installWindowStart = start;
        record.installWindowEnd = end;
        record.tasks.lock_crew = { ...(record.tasks.lock_crew ?? {}), lockedAt: new Date().toISOString(), lockedBy: actor?.name ?? "" };
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    await recordSystemEvent(opportunity, `Crew and dates locked - ${start} to ${end}, ${count} crew day${count === 1 ? "" : "s"}`, actor).catch(() => {});
    return present(row, opportunity);
};

/** Frees the crew's days held for this job, withdraws the offer to the customer, and clears the lock and the install window. */
export const releaseSchedule = async (opportunityId, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        await CrewBooking.destroy({ where: { opportunityId: opportunity.id }, transaction });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        record.installWindowStart = "";
        record.installWindowEnd = "";
        if (record.tasks.lock_crew) record.tasks.lock_crew = { done: false, ...Object.fromEntries(Object.entries(record.tasks.lock_crew).filter(([k]) => !["lockedAt", "lockedBy", "done", "doneAt", "doneBy"].includes(k))) };
        // What was offered is off the table: the customer has to be offered dates again.
        const task = record.tasks.customer_slots;
        if (task) record.tasks.customer_slots = { ...task, offers: withdrawStanding(task.offers, new Date().toISOString(), "released"), done: false, doneAt: undefined, doneBy: undefined };
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    await recordSystemEvent(opportunity, "Crew and dates released", actor).catch(() => {});
    return present(row, opportunity);
};
