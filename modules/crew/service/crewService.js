// A business unit's crews, internal and external. Anyone who can read
// construction sees them (unit-scoped); changing them is the route's
// permission (admin.update).
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { oneLine, multiLine } from "../../../utils/text.js";
import { assertUnitAccess } from "../../../utils/unitScope.js";
import { CREW_TYPES } from "../model/crew.js";
import { CREW_DAY_STATES } from "../model/crewDay.js";
import { covers } from "../availability.js";

const { Crew, CrewBooking, CrewDay, Opportunity, sequelize } = db;

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });

export const presentCrew = (c) => ({
    id: c.id,
    businessUnitId: c.businessUnitId,
    name: c.name,
    type: c.type,
    leadName: c.leadName ?? "",
    members: c.members,
    email: c.email ?? "",
    whatsapp: c.whatsapp ?? "",
    notes: c.notes ?? "",
    active: c.isActive,
});

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The writable fields of a body, checked; `partial` for an update (only what is sent). */
const fieldsOf = (body, { partial }) => {
    const out = {};
    if (!partial || body.name !== undefined) {
        out.name = oneLine(body.name, 120);
        if (!out.name) throw httpError(400, "name is required", [{ field: "name", message: "Name the crew." }]);
    }
    if (!partial || body.type !== undefined) {
        const type = body.type ?? "internal";
        if (!CREW_TYPES.includes(type)) throw httpError(400, `type must be one of: ${CREW_TYPES.join(", ")}`, [{ field: "type", message: "Internal or external." }]);
        out.type = type;
    }
    if (body.members !== undefined) {
        const members = Number(body.members);
        if (!Number.isInteger(members) || members < 1 || members > 200) throw httpError(400, "members must be a whole number from 1 to 200", [{ field: "members", message: "People: 1 to 200." }]);
        out.members = members;
    }
    if (body.leadName !== undefined) out.leadName = oneLine(body.leadName, 120) || null;
    if (body.email !== undefined) {
        const email = oneLine(body.email, 200);
        if (email && !EMAIL.test(email)) throw httpError(400, "Enter a valid email", [{ field: "email", message: "Enter a valid email." }]);
        out.email = email || null;
    }
    if (body.whatsapp !== undefined) {
        const whatsapp = oneLine(body.whatsapp, 40);
        if (whatsapp) {
            const digits = whatsapp.replace(/\D/g, "").length;
            if (!/^\+?[\d\s()-]+$/.test(whatsapp) || digits < 8 || digits > 15) throw httpError(400, "Enter a valid WhatsApp number", [{ field: "whatsapp", message: "Digits only (8 to 15), with an optional + at the start." }]);
        }
        out.whatsapp = whatsapp || null;
    }
    if (body.notes !== undefined) out.notes = multiLine(body.notes, 500) || null;
    if (body.active !== undefined) out.isActive = Boolean(body.active);
    return out;
};

const nameTaken = async (businessUnitId, name, exceptId = null) =>
    Boolean(
        await Crew.findOne({
            where: { businessUnitId, [Op.and]: [sequelize.where(sequelize.fn("lower", sequelize.col("name")), name.toLowerCase())], ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) },
        })
    );

const loadCrew = async (id, actor) => {
    const crew = await Crew.findByPk(parseId(id, "crew id"));
    // Outside the caller's units reads as missing, as the other unit-scoped records do.
    if (!crew) throw httpError(404, "Crew not found");
    try {
        assertUnitAccess(actor, crew.businessUnitId);
    } catch {
        throw httpError(404, "Crew not found");
    }
    return crew;
};

/** ?businessUnitId= &type=internal|external &includeInactive=1 → internal crews first, then by name. */
export const listCrews = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const where = { businessUnitId };
    if (query.type) where.type = String(query.type);
    if (!(query.includeInactive === "1" || query.includeInactive === "true")) where.isActive = true;
    const rows = await Crew.findAll({ where, order: [["name", "ASC"]] });
    // "internal" sorts before "external" the other way round, so order in code.
    return rows.sort((a, b) => (a.type === b.type ? 0 : a.type === "internal" ? -1 : 1)).map(presentCrew);
};

export const createCrew = async (body = {}, actor) => {
    const businessUnitId = parseId(body.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const fields = fieldsOf(body, { partial: false });
    if (await nameTaken(businessUnitId, fields.name)) throw httpError(409, `A crew called "${fields.name}" already exists`, [{ field: "name", message: "That name is taken." }]);
    return presentCrew(await Crew.create({ ...fields, businessUnitId }));
};

export const updateCrew = async (id, body = {}, actor) => {
    const crew = await loadCrew(id, actor);
    const fields = fieldsOf(body, { partial: true });
    if (!Object.keys(fields).length) throw httpError(400, "Nothing to change");
    if (fields.name && (await nameTaken(crew.businessUnitId, fields.name, crew.id))) throw httpError(409, `A crew called "${fields.name}" already exists`, [{ field: "name", message: "That name is taken." }]);
    await crew.update(fields);
    return presentCrew(crew);
};

export const deleteCrew = async (id, actor) => {
    const crew = await loadCrew(id, actor);
    await crew.destroy();
};

// ---- availability ------------------------------------------------------------

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 400;
const MAX_CHANGES = 400;
const isoOf = (d) => d.toISOString().slice(0, 10);
const validDay = (value) => {
    if (!DAY.test(String(value))) return false;
    const d = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && isoOf(d) === value;
};
const addDays = (iso, n) => isoOf(new Date(new Date(`${iso}T00:00:00Z`).getTime() + n * 86400000));
const today = () => isoOf(new Date());

/**
 * ?businessUnitId= &from=YYYY-MM-DD &to=YYYY-MM-DD → every crew of the unit, internal and external,
 * with the days it marked in that range: { from, to, days: { [crewId]: { "YYYY-MM-DD": state } },
 * held: { [crewId]: { "YYYY-MM-DD": [{ id, number, part }] } } }.
 * state: full / first / second = free all day / morning / afternoon; leave / unavailable = away; a day
 * with no entry has not been marked. held are the jobs the crew is booked on (crew & dates locked).
 * Defaults to today and the 120 days after; at most 400 days at a time.
 */
export const crewAvailability = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const from = query.from ? String(query.from) : today();
    const to = query.to ? String(query.to) : addDays(from, 120);
    if (!validDay(from) || !validDay(to)) throw httpError(400, "from and to are dates like 2026-12-21");
    if (to < from) throw httpError(400, "to is before from");
    if ((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000 > MAX_RANGE_DAYS) throw httpError(400, `Ask for at most ${MAX_RANGE_DAYS} days at a time`);
    const crews = await Crew.findAll({ where: { businessUnitId }, attributes: ["id"], raw: true });
    const days = Object.fromEntries(crews.map((c) => [c.id, {}]));
    const held = {};
    if (crews.length) {
        const where = { crewId: { [Op.in]: crews.map((c) => c.id) }, day: { [Op.between]: [from, to] } };
        const rows = await CrewDay.findAll({ where, attributes: ["crewId", "day", "state"], raw: true });
        for (const r of rows) days[r.crewId][r.day] = r.state;
        const bookings = await CrewBooking.findAll({
            where,
            attributes: ["crewId", "day", "part", "opportunityId"],
            include: [{ model: Opportunity, as: "job", attributes: ["id", "number"], required: false }],
            order: [["id", "ASC"]],
        });
        for (const b of bookings) ((held[b.crewId] ??= {})[b.day] ??= []).push({ id: b.opportunityId, number: b.job?.number ?? null, part: b.part });
    }
    return { from, to, days, held };
};

/**
 * { days: { "YYYY-MM-DD": "full" | "first" | "second" | "leave" | "unavailable" | "none" } } → the crew's
 * calendar changed for those days ("none" takes the mark off a day). full / first / second say the crew is
 * free that day; leave / unavailable say it is away. Returns the days as they now stand.
 * A day a job has booked the crew on can only change to a mark that still leaves the booked time free.
 */
export const setCrewDays = async (id, body = {}, actor) => {
    const crew = await loadCrew(id, actor);
    const entries = Object.entries(body.days && typeof body.days === "object" && !Array.isArray(body.days) ? body.days : {});
    if (!entries.length) throw httpError(400, "Say which days to change", [{ field: "days", message: "Nothing to change." }]);
    if (entries.length > MAX_CHANGES) throw httpError(400, `Change at most ${MAX_CHANGES} days at a time`);
    const earliest = addDays(today(), -7);
    const latest = addDays(today(), 800);
    const set = [];
    const clear = [];
    const next = new Map(); // day → the mark it is to have, or null
    for (const [day, state] of entries) {
        if (!validDay(day)) throw httpError(400, `"${day}" is not a date like 2026-12-21`);
        if (day < earliest || day > latest) throw httpError(400, `${day} is outside the days a calendar can hold`);
        if (state === "none" || state === "clear" || state === null) {
            clear.push(day);
            next.set(day, null);
        } else if (CREW_DAY_STATES.includes(state)) {
            set.push({ crewId: crew.id, day, state, updatedById: actor?.id ?? null });
            next.set(day, state);
        } else throw httpError(400, `${day}: state must be one of: none, ${CREW_DAY_STATES.join(", ")}`);
    }
    await sequelize.transaction(async (transaction) => {
        // Bookings and calendar changes for one crew go one at a time, so a day is never booked and taken away together.
        await Crew.findOne({ where: { id: crew.id }, lock: transaction.LOCK.UPDATE, transaction });
        const booked = await CrewBooking.findAll({
            where: { crewId: crew.id, day: { [Op.in]: [...next.keys()] } },
            include: [{ model: Opportunity, as: "job", attributes: ["number"], required: false }],
            order: [["day", "ASC"], ["id", "ASC"]],
            transaction,
        });
        const blocked = booked.filter((b) => !covers(next.get(b.day), b.part));
        if (blocked.length)
            throw httpError(409, `${blocked.map((b) => `${b.day} is booked for ${b.job?.number ?? "a job"}`).join("; ")} - release it from the job's Lock crew & date step first`);
        if (clear.length) await CrewDay.destroy({ where: { crewId: crew.id, day: { [Op.in]: clear } }, transaction });
        if (set.length) await CrewDay.bulkCreate(set, { transaction, updateOnDuplicate: ["state", "updatedById", "updatedAt"], conflictAttributes: ["crewId", "day"] });
    });
    const touched = entries.map(([day]) => day).sort();
    const rows = await CrewDay.findAll({ where: { crewId: crew.id, day: { [Op.between]: [touched[0], touched[touched.length - 1]] } }, attributes: ["day", "state"], raw: true });
    return { crewId: crew.id, days: Object.fromEntries(rows.map((r) => [r.day, r.state])) };
};

/**
 * A job that was lost lets go of the crew days booked for it, so the crews show
 * as free again on the calendar. Called by the lifecycle change; returns how
 * many bookings were released. Closed (finished) jobs keep their days: they are
 * the record of when the work was done.
 */
export const releaseJobBookings = async (opportunityId) => CrewBooking.destroy({ where: { opportunityId } });
