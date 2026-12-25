// Construction on the server: the job's construction record, and the three
// scheduling steps that touch the crew calendar:
//   1. crew availability  - which crew is free (the calendar: modules/crew;
//                           construction only reads it)
//   2. customer dates     - the days the customer can do, told to the office or
//                           picked by the customer (customerDatesService)
//   3. lock crew & date   - the crew's days, held on the calendar for this job
//                           (crew_bookings), on the customer's days
// The record keeps what the screens fill in; the customer's days and the lock
// are written only through their own calls, so they are always checked.
import { isDeepStrictEqual } from "node:util";
import { Op } from "sequelize";
import crypto from "node:crypto";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { unitDate } from "../../../utils/unitTime.js";
import { oneLine } from "../../../utils/text.js";
import { canAccessUnit } from "../../../utils/unitScope.js";
import { FREE_PARTS, PART_OF_TIME, STATE_WORDS, covers, partsOf } from "../../crew/availability.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";

const { BusinessUnit, ConstructionJob, Crew, CrewBooking, CrewDay, Opportunity, sequelize } = db;

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });

export const EMPTY_RECORD = { electricalContractor: "", civilContractor: "", installWindowStart: "", installWindowEnd: "", tasks: {}, variations: [] };
// What the client may set on the record directly; the install window comes from the lock.
const SETTABLE = ["electricalContractor", "civilContractor", "variations"];
// Keys of a task that only the server writes (checked first), kept when a task is saved.
const SERVER_OWNED = { customer_slots: ["slots", "source", "confirmedId", "confirmedAt", "confirmedBy", "offeredAt", "offeredBy", "linkSalt", "linkSentAt", "linkSentBy", "linkSentById", "linkTo", "sends"], lock_crew: ["lockedAt", "lockedBy"],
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

/**
 * The crews picked for the job in step 1, Crew availability (a job can have several; a record from before that
 * holds one internal and one external id): [crew id]. Empty when none is picked yet, or only an outside team that
 * is not on the crew list was named.
 */
export const crewIdsOf = (record) => {
    const t = record?.tasks?.crew_availability;
    const ids = Array.isArray(t?.crewIds) ? t.crewIds : [t?.crewId, t?.externalCrewId];
    return [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
};

/**
 * Of the crews picked for the job, the ones that can still work it: active and in the job's unit. When crews were
 * picked but none of them can (switched off, or moved to another unit), nothing is bookable until another crew is
 * picked - `noneLeft` says so, so callers can say "pick another crew" instead of "not free".
 */
export const pickedCrewsOf = async (businessUnitId, record, transaction = null) => {
    const ids = crewIdsOf(record);
    if (!ids.length) return { ids, active: [], noneLeft: false };
    const crews = await Crew.findAll({ where: { id: { [Op.in]: ids } }, attributes: ["id", "isActive", "businessUnitId"], transaction });
    const active = crews.filter((c) => c.isActive && c.businessUnitId === businessUnitId).map((c) => c.id);
    return { ids, active, noneLeft: active.length === 0 };
};

export const NO_PICKED_CREW_LEFT =
    "None of the crews picked for this job can work any more (switched off, or moved to another business unit). Pick another crew in step 1 (Crew availability), then record the dates.";

/**
 * For each slot { date, time? } → the active crews of the unit that can be booked then: the crew marked
 * itself free on that day (all day, or the half the slot needs) and no other job has taken that time.
 * A slot with no time (a day) counts a crew with any free half. Time held by `ownJob` counts as free.
 * Each crew says how much of the day is open: free = "full" | "first" | "second".
 * `crewIds` narrows it to the crews picked for the job: a crew that is free all day elsewhere in the unit
 * does not make a half-day the job's own crew cannot do look bookable. Without it every active crew counts.
 */
export const freeCrewsFor = async (businessUnitId, slots, { ownJob = null, crewIds = null, transaction = null } = {}) => {
    const crews = await Crew.findAll({
        where: { businessUnitId, isActive: true, ...(crewIds?.length ? { id: { [Op.in]: crewIds } } : {}) },
        order: [["type", "DESC"], ["name", "ASC"]],
        transaction,
    });
    const dates = [...new Set(slots.map((s) => s.date))];
    const ids = crews.map((c) => c.id);
    const where = { crewId: { [Op.in]: ids }, day: { [Op.in]: dates } };
    const marks = ids.length && dates.length ? await CrewDay.findAll({ where, attributes: ["crewId", "day", "state"], raw: true, transaction }) : [];
    const booked = ids.length && dates.length ? await CrewBooking.findAll({ where, attributes: ["crewId", "day", "part", "opportunityId"], raw: true, transaction }) : [];
    const markOf = new Map(marks.map((m) => [`${m.crewId}:${m.day}`, m.state]));
    const taken = new Map(); // crew:day → the halves other jobs hold
    for (const b of booked) {
        if (ownJob !== null && b.opportunityId === ownJob) continue;
        const key = `${b.crewId}:${b.day}`;
        taken.set(key, new Set([...(taken.get(key) ?? []), ...partsOf(b.part)]));
    }
    return slots.map((slot) => {
        const need = PART_OF_TIME[slot.time] ?? null;
        const out = [];
        for (const c of crews) {
            const key = `${c.id}:${slot.date}`;
            const open = (FREE_PARTS[markOf.get(key)] ?? []).filter((p) => !taken.get(key)?.has(p));
            if (!open.length || (need && !open.includes(need))) continue;
            out.push({ id: c.id, name: c.name, type: c.type, free: open.length === 2 ? "full" : open[0] });
        }
        return out;
    });
};

/**
 * The half-days the customer can do, from the customer_slots task. A record from before these were kept
 * holds the slots that were offered and the one confirmed: only that one counts.
 */
export const availabilityOf = (task) => {
    const slots = task?.slots ?? [];
    return task?.source ? slots : slots.filter((s) => s.id === task?.confirmedId);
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
    const slots = record.tasks?.customer_slots?.slots ?? [];
    const free = slots.length ? await freeCrewsFor(opportunity.businessUnitId, slots, { ownJob: opportunity.id, crewIds: crewIdsOf(record) }) : [];
    return {
        opportunityId: opportunity.id,
        record: { ...withoutSalt(record), crew: await bookingsOf(opportunity.id) },
        slotCrews: Object.fromEntries(slots.map((s, i) => [s.id, free[i]])), // the crews bookable on each of the customer's days, as of now
        version: row?.version ?? 0,
        updatedAt: row?.updatedAt ?? null,
    };
};

/** The job's construction record (an empty one until something is saved), its booked crew days and the crews bookable on each of the customer's days. */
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
 */
export const saveConstruction = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const set = body.set && typeof body.set === "object" ? body.set : {};
    const tasks = body.tasks && typeof body.tasks === "object" && !Array.isArray(body.tasks) ? body.tasks : {};
    if (!Object.keys(set).length && !Object.keys(tasks).length) throw httpError(400, "Nothing to save");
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
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    return present(row, opportunity);
};

// ---- 3. lock crew & date ---------------------------------------------------
// (2, the customer's days, is customerDatesService.)

const PARTS = ["full", "first", "second"];

/**
 * { electricalContractor?, civilContractor?, bookings: [{ crewId, date, part }] }
 * → the crew's days held on the calendar for this job (replacing what it held); the install window runs
 * from the first of them to the last.
 * A new day must be today or later, one the customer can do, and one the crew marked itself free for with that time not taken by another job; a day this
 * job already holds unchanged is kept as it is. Every day that cannot be booked is listed together.
 */
export const lockSchedule = async (opportunityId, body = {}, actor) => {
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
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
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
        const canDo = new Set(availabilityOf(record.tasks.customer_slots).map((s) => s.date));
        if (fresh.length && !canDo.size) throw httpError(409, "Record the dates the customer can do first (Customer dates)");
        const outside = [...new Set(fresh.filter((w) => !canDo.has(w.day)).map((w) => w.day))].sort();
        if (outside.length) throw httpError(409, `The customer has not said they can do ${outside.join(", ")}`, outside.map((d) => ({ field: "bookings", message: `The customer cannot do ${d}.` })));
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
        record.installWindowStart = start;
        record.installWindowEnd = end;
        for (const key of ["electricalContractor", "civilContractor"]) if (body[key] !== undefined) record[key] = oneLine(body[key], 200);
        record.tasks.lock_crew = { ...(record.tasks.lock_crew ?? {}), lockedAt: new Date().toISOString(), lockedBy: actor?.name ?? "" };
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    await recordSystemEvent(opportunity, `Crew and dates locked - ${start} to ${end}, ${wanted.length} crew day${wanted.length === 1 ? "" : "s"}`, actor).catch(() => {});
    return present(row, opportunity);
};

/** Frees the crew's days held for this job, and clears the lock and the install window. */
export const releaseSchedule = async (opportunityId, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        await CrewBooking.destroy({ where: { opportunityId: opportunity.id }, transaction });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        record.installWindowStart = "";
        record.installWindowEnd = "";
        if (record.tasks.lock_crew) record.tasks.lock_crew = { done: false, ...Object.fromEntries(Object.entries(record.tasks.lock_crew).filter(([k]) => !["lockedAt", "lockedBy", "done", "doneAt", "doneBy"].includes(k))) };
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    await recordSystemEvent(opportunity, "Crew and dates released", actor).catch(() => {});
    return present(row, opportunity);
};
