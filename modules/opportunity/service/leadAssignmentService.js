// Lead assignment rules and the duplicate-lead check.
//
// One lead, one sales representative, one estimator, one operations
// coordinator. Once one of them is set, moving the job to another person (or
// taking the person off it) is a reassignment: only an authorised user —
// leads.reassign (the Business Owner; ADM always) — may make it, and it is
// recorded in lead_assignments with who, when and why. Anyone else is refused;
// for the salesperson with:
//
//   "This lead has already been assigned to <name>. Please check the existing
//    assignment before proceeding."
//
// The same check runs wherever a salesperson can be set: the assign endpoint,
// PATCH /opportunities/:id and lead creation. (Until Dec 2026 the permission
// was leads.approve, which Sales & Marketing Manager and Senior Sales
// Representative also hold; they no longer reassign.)
//
// Duplicate leads are found by phone number and email address, not the name,
// so two representatives never chase the same customer: an active lead in the
// same business unit with the same phone (last nine digits, so 0412 345 678
// and +61 412 345 678 match) or the same email (ignoring case).
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { userHasPermission } from "../../role/service/roleService.js";
import { notify } from "../../notification/service/notificationService.js";
import { recordActivity } from "../../activity/service/activityService.js";
import { PEOPLE, alreadyAssignedMessage, lockedReason } from "./assignmentPeople.js";

const { Opportunity, LeadAssignment, User, sequelize } = db;

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

/** The permission that lets someone change a person who is already on a lead or job. */
export const REASSIGN_PERMISSION = "leads.reassign";

export const canReassign = (actor) => userHasPermission(actor, REASSIGN_PERMISSION);

const userName = async (id) => (id ? (await User.findByPk(id, { attributes: ["id", "name"], paranoid: false }))?.name ?? null : null);

/**
 * Throws 409 unless `actor` may move the lead's `role` (salesperson, estimator
 * or coordinator) from its current person to `nextId` (null = take them off).
 * Filling an empty place, or keeping the same person, is always allowed; once
 * the job is Closed or Lost nobody can change a person who is set.
 */
export const assertMayChangePerson = async (opportunity, role, nextId, actor) => {
    const field = PEOPLE[role].field;
    const current = opportunity[field] ? Number(opportunity[field]) : null;
    const next = nextId === null || nextId === undefined || nextId === "" ? null : Number(nextId);
    if (!current || current === next) return;
    const locked = lockedReason(opportunity);
    if (locked) throw httpError(409, locked);
    if (await canReassign(actor)) return;
    const name = await userName(current);
    const message = alreadyAssignedMessage(name, role);
    throw httpError(409, message, {
        errors: [{ field, message }],
        code: "LEAD_ALREADY_ASSIGNED",
        details: { role, person: { id: current, name }, ...(role === "salesperson" ? { salesperson: { id: current, name } } : {}) },
    });
};

/** The salesperson case of assertMayChangePerson (lead creation, PATCH and the assign endpoint). */
export const assertMayChangeSalesperson = (opportunity, nextId, actor) => assertMayChangePerson(opportunity, "salesperson", nextId, actor);

/** Records one step of the trail and tells the previous person when the lead was taken off them. */
export const recordAssignment = async (opportunity, { role = "salesperson", fromId = null, toId = null, reason = null }, actor, ctx = null) => {
    const from = fromId ? Number(fromId) : null;
    const to = toId ? Number(toId) : null;
    if (from === to) return null;
    const label = PEOPLE[role].label;
    const kind = !from ? "assigned" : to ? "reassigned" : "unassigned";
    const row = await LeadAssignment.create({
        opportunityId: opportunity.id,
        role,
        fromUserId: from,
        toUserId: to,
        assignedById: actor?.id ?? null,
        kind,
        reason: reason ? String(reason).trim().slice(0, 2000) || null : null,
    });
    const [fromName, toName] = await Promise.all([userName(from), userName(to)]);
    await recordActivity({
        actor, ctx, businessUnitId: opportunity.businessUnitId, entityType: "lead", entityId: opportunity.id, entityLabel: opportunity.number,
        action: `${role}_${kind}`, changes: { [PEOPLE[role].field]: { from: fromName ?? from, to: toName ?? to } }, meta: { reason: row.reason },
    });
    if (kind === "reassigned" && from && from !== actor?.id)
        await notify({
            event: `assignment.${role}.reassigned`,
            title: `${opportunity.number}: ${label.toLowerCase()} changed to ${toName ?? "someone else"}`,
            body: `You are no longer the ${label.toLowerCase()} on this job. It was moved to ${toName ?? "another person"}${actor?.name ? ` by ${actor.name}` : ""}${row.reason ? `: ${row.reason}` : "."}`,
            userIds: [from],
            opportunity,
            actor,
        });
    return row;
};

const INCLUDE = [
    { model: User, as: "fromUser", attributes: ["id", "name"], paranoid: false },
    { model: User, as: "toUser", attributes: ["id", "name"], paranoid: false },
    { model: User, as: "assignedBy", attributes: ["id", "name"], paranoid: false },
];

const brief = (u) => (u ? { id: u.id, name: u.name } : null);

/**
 * The lead's assignment trail, newest first, with who holds each place now.
 * `current` / `assignedAt` are the salesperson (as before); `people` has all three.
 */
export const listAssignments = async (id) => {
    const opportunity = await Opportunity.findByPk(parseId(id, "opportunity id"), {
        attributes: ["id", "number", "lifecycle", ...Object.values(PEOPLE).map((p) => p.field)],
    });
    if (!opportunity) throw httpError(404, "Opportunity not found");
    const rows = await LeadAssignment.findAll({ where: { opportunityId: opportunity.id }, include: INCLUDE, order: [["createdAt", "DESC"], ["id", "DESC"]] });
    const holders = await User.findAll({
        where: { id: Object.values(PEOPLE).map((p) => opportunity[p.field]).filter(Boolean) },
        attributes: ["id", "name"],
        paranoid: false,
    });
    const byId = new Map(holders.map((u) => [u.id, u]));
    const people = {};
    for (const [role, { field }] of Object.entries(PEOPLE)) {
        const userId = opportunity[field];
        people[role] = {
            user: userId ? brief(byId.get(userId)) : null,
            assignedAt: rows.find((r) => r.role === role && r.toUserId && r.toUserId === userId)?.createdAt ?? null,
        };
    }
    return {
        current: people.salesperson.user,
        assignedAt: people.salesperson.assignedAt,
        people,
        locked: lockedReason(opportunity),
        history: rows.map((r) => ({
            id: r.id,
            role: r.role,
            kind: r.kind,
            from: brief(r.fromUser),
            to: brief(r.toUser),
            by: brief(r.assignedBy),
            reason: r.reason ?? null,
            at: r.createdAt,
        })),
    };
};

// ---- Duplicate leads --------------------------------------------------------

/** The digits that identify a phone number: the last nine (Australian numbers, with or without +61 / 0). */
export const phoneKey = (value) => {
    const digits = String(value ?? "").replace(/\D/g, "");
    return digits.length >= 8 ? digits.slice(-9) : null;
};

export const emailKey = (value) => {
    const email = String(value ?? "").trim().toLowerCase();
    return email.includes("@") ? email : null;
};

const phoneSql = (column) => `RIGHT(regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g'), 9)`;

/**
 * Active leads in the unit that share a phone number or email with the given
 * contact details: [{ id, number, stage, customer, salesperson, matchedOn: ["phone" | "email"] }].
 */
export const findDuplicateLeads = async ({ businessUnitId, phone, email, contactPhone, contactEmail, excludeId = null } = {}, { transaction = null } = {}) => {
    const unitId = parseId(businessUnitId, "businessUnitId");
    const phones = [...new Set([phoneKey(phone), phoneKey(contactPhone)].filter(Boolean))];
    const emails = [...new Set([emailKey(email), emailKey(contactEmail)].filter(Boolean))];
    if (!phones.length && !emails.length) return [];
    const ors = [];
    if (phones.length) {
        ors.push(sequelize.where(sequelize.literal(phoneSql('"Opportunity"."customer_phone"')), { [Op.in]: phones }));
        ors.push(sequelize.where(sequelize.literal(phoneSql('"Opportunity"."contact_phone"')), { [Op.in]: phones }));
    }
    if (emails.length) {
        ors.push(sequelize.where(sequelize.fn("lower", sequelize.col("Opportunity.customer_email")), { [Op.in]: emails }));
        ors.push(sequelize.where(sequelize.fn("lower", sequelize.col("Opportunity.contact_email")), { [Op.in]: emails }));
    }
    const rows = await Opportunity.findAll({
        where: { businessUnitId: unitId, lifecycle: "Active", ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}), [Op.or]: ors },
        attributes: ["id", "number", "stage", "customerLegalName", "customerTradingName", "customerFirstName", "customerLastName", "customerPhone", "customerEmail", "contactPhone", "contactEmail", "salespersonId", "createdAt"],
        include: [{ model: User, as: "salesperson", attributes: ["id", "name"] }],
        order: [["createdAt", "ASC"]],
        limit: 20,
        transaction,
    });
    return rows.map((r) => {
        const matchedOn = [];
        if (phones.length && [phoneKey(r.customerPhone), phoneKey(r.contactPhone)].some((p) => p && phones.includes(p))) matchedOn.push("phone");
        if (emails.length && [emailKey(r.customerEmail), emailKey(r.contactEmail)].some((e) => e && emails.includes(e))) matchedOn.push("email");
        return {
            id: r.id,
            number: r.number,
            stage: r.stage,
            customer: r.customerLegalName || r.customerTradingName || [r.customerFirstName, r.customerLastName].filter(Boolean).join(" ") || null,
            salesperson: brief(r.salesperson),
            matchedOn,
            createdAt: r.createdAt,
        };
    });
};

/**
 * How lead creation treats a duplicate — another active lead with the same
 * phone or email: warn (the default — the lead is saved, and the matches are
 * reported back and logged) or off (not looked for). A duplicate never refuses
 * a lead (Nov 2026): one phone or email is often used for several leads (a
 * household, a business, a partner). LEAD_DUPLICATE_CHECK sets it; the old
 * "block" value reads as warn.
 */
export const duplicateMode = () =>
    String(process.env.LEAD_DUPLICATE_CHECK ?? "warn").trim().toLowerCase() === "off" ? "off" : "warn";
