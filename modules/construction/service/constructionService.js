// Construction on the server: the job's construction record, and the three
// scheduling steps that touch the crew calendar:
//   1. crew availability  - which crew is free (the calendar: modules/crew)
//   2. customer slots     - dates offered to the customer, checked against the
//                           calendar, and the one they confirmed
//   3. lock crew & date   - the install window and the crew's days, held on the
//                           calendar for this job (crew_days.opportunity_id)
// The record keeps what the screens fill in; slots and the lock are written
// only through their own calls here, so they are always checked.
import { isDeepStrictEqual } from "node:util";
import { Op } from "sequelize";
import crypto from "node:crypto";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { oneLine } from "../../../utils/text.js";
import { canAccessUnit } from "../../../utils/unitScope.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";

const { ConstructionJob, Crew, CrewDay, Opportunity, sequelize } = db;

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });

export const EMPTY_RECORD = { electricalContractor: "", civilContractor: "", installWindowStart: "", installWindowEnd: "", tasks: {}, variations: [] };
// What the client may set on the record directly; the install window comes from the lock.
const SETTABLE = ["electricalContractor", "civilContractor", "variations"];
// Keys of a task that only the server writes (checked first), kept when a task is saved.
const SERVER_OWNED = { customer_slots: ["slots", "confirmedId", "confirmedAt", "confirmedBy", "offeredAt", "offeredBy"], lock_crew: ["lockedAt", "lockedBy"],
    // The pre-start pack: who it went to, the link, and what the crew approved (preStartService).
    prestart_pack: ["crewId", "crewName", "phone", "sentAt", "sentBy", "sentById", "linkSalt", "crew", "submittedAt"],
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
const today = () => isoOf(new Date());
const addDays = (iso, n) => isoOf(new Date(new Date(`${iso}T00:00:00Z`).getTime() + n * 86400000));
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

/** The days held on the calendar for this job, as the booking list the screens show. */
const bookingsOf = async (opportunityId, { transaction = null } = {}) => {
    const rows = await CrewDay.findAll({ where: { opportunityId }, include: [{ model: Crew, as: "crew", attributes: ["id", "name", "type"] }], order: [["day", "ASC"], ["crewId", "ASC"]], transaction });
    return rows.map((r) => ({ id: `d${r.id}`, crewId: r.crewId, name: r.crew?.name ?? "", type: r.crew?.type ?? "internal", date: r.day, part: r.state }));
};

// A slot is free for a crew when the crew's calendar has nothing that day that clashes with it.
const CLASH = { morning: ["full", "first", "leave", "unavailable"], afternoon: ["full", "second", "leave", "unavailable"] };

/** For each slot { date, time } → the active crews of the unit that are free then. */
const freeCrewsFor = async (businessUnitId, slots, { transaction = null } = {}) => {
    const crews = await Crew.findAll({ where: { businessUnitId, isActive: true }, order: [["type", "DESC"], ["name", "ASC"]], transaction });
    const dates = [...new Set(slots.map((s) => s.date))];
    const rows = crews.length && dates.length ? await CrewDay.findAll({ where: { crewId: { [Op.in]: crews.map((c) => c.id) }, day: { [Op.in]: dates } }, attributes: ["crewId", "day", "state"], raw: true, transaction }) : [];
    const stateAt = new Map(rows.map((r) => [`${r.crewId}:${r.day}`, r.state]));
    return slots.map((slot) =>
        crews
            .filter((c) => !CLASH[slot.time || "morning"].includes(stateAt.get(`${c.id}:${slot.date}`)))
            .map((c) => ({ id: c.id, name: c.name, type: c.type }))
    );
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
    return { ...record, tasks };
};

export const present = async (row, opportunity) => {
    const record = { ...EMPTY_RECORD, ...(row?.record ?? {}) };
    const slots = record.tasks?.customer_slots?.slots ?? [];
    const free = slots.length ? await freeCrewsFor(opportunity.businessUnitId, slots) : [];
    return {
        opportunityId: opportunity.id,
        record: { ...withoutSalt(record), crew: await bookingsOf(opportunity.id) },
        slotCrews: Object.fromEntries(slots.map((s, i) => [s.id, free[i]])), // the crews free for each offered slot, as of now
        version: row?.version ?? 0,
        updatedAt: row?.updatedAt ?? null,
    };
};

/** The job's construction record (an empty one until something is saved), its booked crew days and the crews free for each offered slot. */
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
 * A task sent replaces that task, except the keys only the server writes (slots, the lock), which stay as they are.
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
            record.tasks[key] = next;
        }
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    return present(row, opportunity);
};

// ---- 2. customer slots -----------------------------------------------------

/** { slots: [{ id?, date, time: "morning" | "afternoon" }] } → the dates on offer to the customer (replaces the list). Each needs a crew free. */
export const offerSlots = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const input = Array.isArray(body.slots) ? body.slots : [];
    if (input.length > 12) throw httpError(400, "Offer at most 12 slots");
    const seen = new Set();
    const slots = input.map((s, i) => {
        const date = String(s?.date ?? "");
        const time = s?.time ?? "morning";
        if (!validDay(date)) throw httpError(400, `Slot ${i + 1}: pick a date`);
        if (date < today()) throw httpError(400, `Slot ${i + 1}: ${date} has passed`);
        if (!["morning", "afternoon"].includes(time)) throw httpError(400, `Slot ${i + 1}: time is morning or afternoon`);
        if (seen.has(`${date}:${time}`)) throw httpError(400, `${date} (${time}) is offered twice`);
        seen.add(`${date}:${time}`);
        return { id: typeof s?.id === "string" && /^s[\w-]{1,40}$/.test(s.id) ? s.id : `s${crypto.randomBytes(5).toString("hex")}`, date, time };
    });
    slots.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
    const free = await freeCrewsFor(opportunity.businessUnitId, slots);
    const none = slots.filter((_, i) => free[i].length === 0);
    if (none.length) throw httpError(409, `No crew is free on ${none.map((s) => `${s.date} (${s.time})`).join(", ")}`, none.map((s) => ({ field: "slots", message: `No crew free ${s.date} ${s.time}.` })));
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        const before = record.tasks.customer_slots ?? {};
        const stillThere = slots.some((s) => s.id === before.confirmedId);
        record.tasks.customer_slots = {
            ...before,
            slots,
            offeredAt: new Date().toISOString(),
            offeredBy: actor?.name ?? "",
            ...(stillThere ? {} : { confirmedId: "", confirmedAt: undefined, confirmedBy: undefined, done: false, doneAt: undefined }),
        };
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    return present(row, opportunity);
};

/** { slotId } → the customer's choice. A crew must still be free that day; the install window starts there if it has none yet. */
export const confirmSlot = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        const slot = (record.tasks.customer_slots?.slots ?? []).find((s) => s.id === body.slotId);
        if (!slot) throw httpError(404, "That slot is not on offer");
        const [free] = await freeCrewsFor(opportunity.businessUnitId, [slot], { transaction });
        if (!free.length) throw httpError(409, `No crew is free on ${slot.date} (${slot.time}) any more - offer the customer another date`);
        record.tasks.customer_slots = { ...record.tasks.customer_slots, confirmedId: slot.id, confirmedAt: new Date().toISOString(), confirmedBy: actor?.name ?? "" };
        if (!record.installWindowStart) {
            record.installWindowStart = slot.date;
            if (!record.installWindowEnd || record.installWindowEnd < slot.date) record.installWindowEnd = slot.date;
        }
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    await recordSystemEvent(opportunity, `Customer confirmed the install date - ${(row.record.tasks.customer_slots.slots.find((s) => s.id === body.slotId) ?? {}).date}`, actor).catch(() => {});
    return present(row, opportunity);
};

// ---- 3. lock crew & date ---------------------------------------------------

const PARTS = ["full", "first", "second"];

/**
 * { installWindowStart, installWindowEnd, electricalContractor?, civilContractor?, bookings: [{ crewId, date, part }] }
 * → the install window set and the crew's days held on the calendar for this job (replacing what it held).
 * A day is held only if the crew's calendar is free then (or already held by this job); leave, not available,
 * and days held by another job or set by hand are refused, all listed together.
 */
export const lockSchedule = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const start = String(body.installWindowStart ?? "");
    const end = String(body.installWindowEnd ?? "");
    if (!validDay(start) || !validDay(end)) throw httpError(400, "Set the install start and end dates", [{ field: "installWindowStart", message: "Set the install start and end dates." }]);
    if (end < start) throw httpError(400, "The window ends before it starts");
    if (daysBetween(start, end) > 120) throw httpError(400, "The install window can be at most 120 days");
    const bookings = Array.isArray(body.bookings) ? body.bookings : [];
    if (!bookings.length) throw httpError(400, "Book at least one crew day", [{ field: "bookings", message: "Book at least one crew day." }]);
    if (bookings.length > 400) throw httpError(400, "Book at most 400 days");
    const keyed = new Map();
    for (const [i, b] of bookings.entries()) {
        const crewId = parseId(b?.crewId, `booking ${i + 1} crew`);
        const date = String(b?.date ?? "");
        const part = b?.part ?? "full";
        if (!validDay(date)) throw httpError(400, `Booking ${i + 1}: pick a date`);
        if (date < start || date > end) throw httpError(400, `${date} is outside the install window (${start} to ${end})`);
        if (!PARTS.includes(part)) throw httpError(400, `Booking ${i + 1}: part is full, first or second`);
        keyed.set(`${crewId}:${date}`, { crewId, day: date, state: part });
    }
    const wanted = [...keyed.values()];
    const crewIds = [...new Set(wanted.map((w) => w.crewId))];
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const crews = await Crew.findAll({ where: { id: { [Op.in]: crewIds }, businessUnitId: opportunity.businessUnitId }, transaction });
        const byId = new Map(crews.map((c) => [c.id, c]));
        for (const id of crewIds) {
            const c = byId.get(id);
            if (!c) throw httpError(400, "One of those crews is not in this business unit");
            if (!c.isActive) throw httpError(400, `${c.name} is not active`);
        }
        // This job's earlier days go first, so changing the plan never clashes with itself.
        await CrewDay.destroy({ where: { opportunityId: opportunity.id }, transaction });
        const existing = await CrewDay.findAll({ where: { [Op.or]: wanted.map((w) => ({ crewId: w.crewId, day: w.day })) }, transaction });
        const LABEL = { full: "booked all day", first: "booked in the morning", second: "booked in the afternoon", leave: "on leave", unavailable: "not available" };
        const clashes = existing.map((e) => `${byId.get(e.crewId).name} is ${LABEL[e.state] ?? e.state} on ${e.day}`);
        if (clashes.length) throw httpError(409, `Those days are not free: ${clashes.join("; ")}`, clashes.map((m) => ({ field: "bookings", message: m })));
        await CrewDay.bulkCreate(wanted.map((w) => ({ ...w, opportunityId: opportunity.id, updatedById: actor?.id ?? null })), { transaction });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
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

/** Frees the crew's days held for this job and clears the lock. */
export const releaseSchedule = async (opportunityId, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        await CrewDay.destroy({ where: { opportunityId: opportunity.id }, transaction });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        if (record.tasks.lock_crew) record.tasks.lock_crew = { done: false, ...Object.fromEntries(Object.entries(record.tasks.lock_crew).filter(([k]) => !["lockedAt", "lockedBy", "done", "doneAt"].includes(k))) };
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    await recordSystemEvent(opportunity, "Crew and dates released", actor).catch(() => {});
    return present(row, opportunity);
};
