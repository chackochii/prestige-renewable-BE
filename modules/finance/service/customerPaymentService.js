// Customer payments: what each customer owes on a job, GST included, and what
// has come in against it. One row per amount owed (a deposit, a progress
// claim, the final invoice); receipts are recorded against the row. The
// status follows from the figures and the due date — never set by hand except
// to cancel.
import crypto from "node:crypto";
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { idListOf, pagingOf } from "../../../utils/pagination.js";
import { assertUnitAccess, canAccessUnit, unitScopeOf } from "../../../utils/unitScope.js";
import { recordActivity, diff } from "../../activity/service/activityService.js";
import { notify } from "../../notification/service/notificationService.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { assignedUserIds, customerLabel } from "../../opportunity/service/opportunityPeople.js";
import { PAYMENT_STATUSES, RECEIPT_METHODS } from "../model/customerPayment.js";
import { outstandingCondition, receiptsWaitingCondition, statusCondition, totalsFor } from "../paymentQuery.js";
import { nextInvoiceNumber } from "../invoiceNumber.js";
import { planStagesOf, syncPlan } from "./invoicePlanService.js";
import { STAGE_KEY, calendarDate, checkedExtras, daysBetween, extraLinesOf, extrasTotal } from "./invoiceRules.js";
import { httpError, isBlank, requiredText, optionalText, optionalLongText, money, oneOf, today, round2, userBrief } from "../../equipment/service/shared.js";
import { contractIncGstOf, gstRateOf } from "../contract.js";

const { CustomerPayment, Opportunity, BusinessUnit, Project, User } = db;

const fmt = (value) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(Number(value) || 0);

const INCLUDE = [
    {
        model: Opportunity,
        as: "opportunity",
        attributes: ["id", "number", "stage", "lifecycle", "businessUnitId", "customerLegalName", "customerTradingName", "acceptedValue", "acceptedValueIncGst", "acceptedGstRatePct", "customerEmail", "customerPhone", "salespersonId", "leadOwnerId", "estimatorId", "operationalCoordinatorId", "deliveryOwnerId"],
    },
    // timezone: a payment is due, overdue and received on the unit's calendar.
    { model: BusinessUnit, as: "businessUnit", attributes: ["id", "code", "name", "timezone"] },
    { model: Project, as: "project", attributes: ["id", "code", "status", "paymentType"] },
    { model: User, as: "createdBy", attributes: ["id", "name"] },
];

export const receivedOf = (row) => round2((row.receipts ?? []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0));

/**
 * unpaid | partial | paid | overdue | cancelled from the figures (cancelled
 * stays cancelled). Overdue once the unit's own date is past the due date.
 */
export const statusOf = (row, asOf = today(row.businessUnit)) => {
    if (row.status === "cancelled") return "cancelled";
    const inc = Number(row.amountInc) || 0;
    const received = receivedOf(row);
    if (inc > 0 && received >= inc - 0.005) return "paid";
    if (row.dueAt && row.dueAt < asOf) return "overdue";
    return received > 0 ? "partial" : "unpaid";
};

export const presentPayment = (row) => {
    const received = receivedOf(row);
    const status = statusOf(row);
    return {
        id: row.id,
        description: row.description,
        milestone: row.milestone ?? null,
        job: row.opportunity
            ? { id: row.opportunity.id, number: row.opportunity.number, customer: customerLabel(row.opportunity), email: row.opportunity.customerEmail ?? null, phone: row.opportunity.customerPhone ?? null, gstRatePct: gstRateOf(row.opportunity) }
            : { id: row.opportunityId },
        businessUnit: row.businessUnit ? { id: row.businessUnit.id, code: row.businessUnit.code, name: row.businessUnit.name } : { id: row.businessUnitId },
        project: row.project ? { id: row.project.id, code: row.project.code, status: row.project.status, paymentType: row.project.paymentType } : null,
        amountEx: round2(row.amountEx),
        gstRatePct: Number(row.gstRatePct),
        gstAmount: round2(row.gstAmount),
        amountInc: round2(row.amountInc),
        received,
        balance: status === "cancelled" ? 0 : round2(Number(row.amountInc) - received),
        dueAt: row.dueAt ?? null,
        overdueDays: status === "overdue" ? Math.max(0, Math.round((new Date(today(row.businessUnit)) - new Date(row.dueAt)) / 86400000)) : 0,
        invoiceNumber: row.invoiceNumber ?? null,
        status,
        receipts: row.receipts ?? [],
        notes: row.notes ?? null,
        paymentDetails: row.paymentDetails ?? null,
        acceptance: row.acceptance ?? null,
        submission: row.submission ?? null,
        createdBy: userBrief(row.createdBy),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
};

const MAX_AMOUNT = 100000000;

const gstFigures = (amountEx, ratePct) => {
    const gst = round2(amountEx * (ratePct / 100));
    return { amountEx: round2(amountEx), gstRatePct: ratePct, gstAmount: gst, amountInc: round2(amountEx + gst) };
};

/**
 * amountEx (+ gstRatePct) or amountInc: either way the three figures come back consistent. The GST rate is the one
 * sent, else the invoice's own, else `defaultRatePct` (a new invoice starts with the accepted quote's rate).
 */
const amountsFrom = (payload, current = null, defaultRatePct = 10) => {
    let ratePct = Number(current?.gstRatePct ?? defaultRatePct);
    if (payload.gstRatePct !== undefined) {
        ratePct = Number(payload.gstRatePct);
        if (!Number.isFinite(ratePct) || ratePct < 0 || ratePct > 100) throw httpError(400, "gstRatePct must be between 0 and 100");
        ratePct = round2(ratePct);
    }
    if (payload.amountInc !== undefined && payload.amountEx === undefined) {
        const inc = money(payload.amountInc, "amountInc", { min: 0.01 });
        if (inc > MAX_AMOUNT) throw httpError(400, "The invoice amount is too large. Check the figure.");
        const ex = round2(inc / (1 + ratePct / 100));
        return { amountEx: ex, gstRatePct: ratePct, gstAmount: round2(inc - ex), amountInc: inc };
    }
    if (payload.amountEx !== undefined) {
        const figures = gstFigures(money(payload.amountEx, "amountEx", { min: 0.01 }), ratePct);
        if (figures.amountInc > MAX_AMOUNT) throw httpError(400, "The invoice amount is too large. Check the figure.");
        return figures;
    }
    // Only the GST rate changed: the customer still pays the same total (invoices are GST-inclusive), split again.
    if (current) {
        const inc = round2(current.amountInc);
        const ex = round2(inc / (1 + ratePct / 100));
        return { amountEx: ex, gstRatePct: ratePct, gstAmount: round2(inc - ex), amountInc: inc };
    }
    throw httpError(400, "amountEx (ex GST) or amountInc (inc GST) is required");
};

export const loadPayment = async (id, actor) => {
    const row = await CustomerPayment.findByPk(parseId(id, "payment id"), { include: INCLUDE });
    if (!row || !canAccessUnit(actor, row.businessUnitId)) throw httpError(404, "Customer payment not found");
    return row;
};

const refreshStatus = async (row) => {
    const status = statusOf(row);
    if (status !== row.status) await row.update({ status });
    return row;
};

const labelOf = (row) => `${row.opportunity?.number ?? ""} ${row.description}`.trim();

// ---- Reads ----------------------------------------------------------------

export const totalsOf = (rows) =>
    rows.reduce(
        (acc, p) => {
            if (p.status === "cancelled") return acc;
            acc.owedEx = round2(acc.owedEx + p.amountEx);
            acc.gst = round2(acc.gst + p.gstAmount);
            acc.owedInc = round2(acc.owedInc + p.amountInc);
            acc.received = round2(acc.received + p.received);
            acc.balance = round2(acc.balance + p.balance);
            if (p.status === "overdue") {
                acc.overdue = round2(acc.overdue + p.balance);
                acc.overdueCount += 1;
            }
            return acc;
        },
        { owedEx: 0, gst: 0, owedInc: 0, received: 0, balance: 0, overdue: 0, overdueCount: 0 }
    );

/** The unit / job / project a list is read within: the part of the filters that does not depend on the search or the status. */
const scopeOf = (query, actor) => {
    const where = {};
    const scope = unitScopeOf(actor);
    if (!isBlank(query.businessUnitId)) {
        const unitId = parseId(query.businessUnitId, "businessUnitId");
        assertUnitAccess(actor, unitId);
        where.businessUnitId = unitId;
    } else if (scope) where.businessUnitId = { [Op.in]: scope };
    if (!isBlank(query.opportunityId)) where.opportunityId = parseId(query.opportunityId, "opportunityId");
    const jobIds = idListOf(query.opportunityIds);
    if (jobIds.length) where.opportunityId = { [Op.in]: jobIds };
    if (!isBlank(query.projectId)) where.projectId = parseId(query.projectId, "projectId");
    return where;
};

/**
 * One page of the invoices, newest or by due date, with the figures over every match.
 *
 * ?businessUnitId=&opportunityId=&opportunityIds=1,2,3&projectId=&status=&outstanding=1
 * &receipts=waiting&search=&sort=due|newest&page=&pageSize=
 *   → { data: [one page], total, page, pageSize, totals }
 *
 * The filters, the count, the totals and the page are all done by the database (see
 * paymentQuery.js): nothing here reads the unit's whole history into memory.
 */
export const listPayments = async (query = {}, actor) => {
    const scoped = scopeOf(query, actor);
    const conditions = [];
    if (query.search) {
        const term = `%${String(query.search).trim().slice(0, 100)}%`;
        conditions.push({
            [Op.or]: [
                { description: { [Op.iLike]: term } },
                { invoiceNumber: { [Op.iLike]: term } },
                { "$opportunity.number$": { [Op.iLike]: term } },
                { "$opportunity.customer_legal_name$": { [Op.iLike]: term } },
                { "$opportunity.customer_trading_name$": { [Op.iLike]: term } },
            ],
        });
    }
    if (query.status) conditions.push(statusCondition(oneOf(query.status, PAYMENT_STATUSES, "status")));
    if (query.outstanding === "1" || query.outstanding === "true") conditions.push(outstandingCondition());
    if (query.receipts === "waiting") conditions.push(receiptsWaitingCondition());
    const where = conditions.length ? { ...scoped, [Op.and]: conditions } : scoped;

    const paging = pagingOf(query, { defaultSize: 12, maxSize: 200 });
    const order = query.sort === "newest" ? [["id", "DESC"]] : [["dueAt", "ASC"], ["id", "ASC"]];
    const [rows, { totals, count }] = await Promise.all([
        CustomerPayment.findAll({ where, include: INCLUDE, order, limit: paging.limit, offset: paging.offset, subQuery: false }),
        totalsFor(where),
    ]);
    return { data: rows.map(presentPayment), total: count, page: paging.page, pageSize: paging.pageSize, totals };
};

/**
 * The stat cards of the Invoicing page: the figures over every invoice of the unit (or job), whatever
 * the page is showing — what was invoiced, received, is outstanding and overdue, and how many receipts wait.
 */
export const paymentSummary = async (query = {}, actor) => {
    const { totals, receiptsWaiting, count } = await totalsFor(scopeOf(query, actor));
    return { data: { totals, invoices: count, receiptsWaiting } };
};

export const getPayment = async (id, actor) => presentPayment(await refreshStatus(await loadPayment(id, actor)));

// ---- Rules for raising and changing an invoice ------------------------------

/** An invoice's stage (its milestone): blank, or the key of a stage. */
const stageKey = (value) => {
    const key = optionalText(value, "milestone", 40);
    if (key && !STAGE_KEY.test(key)) throw httpError(400, "milestone must be a stage key: lowercase letters, numbers and dashes");
    return key;
};

/** The due date: required, a real date, not already past (unless it is the one the invoice already had), not years away. */
const dueDate = (value, unit, current = null) => {
    const date = calendarDate(value, "dueAt", { allowNull: false }); // an invoice always has a due date: it is what makes it overdue
    const now = today(unit);
    if (date !== current && date < now) throw httpError(400, `The due date cannot be before today (${now})`);
    if (daysBetween(now, date) > 365) throw httpError(400, "The due date is more than a year away. Check the year.");
    return date;
};

/**
 * Runs `work(job, transaction)` with the job's row locked, so two invoices raised at the same moment cannot
 * both be checked against the same room left on the accepted value.
 */
const withJobLock = (opportunityId, work) =>
    db.sequelize.transaction(async (transaction) => {
        const job = await Opportunity.findByPk(opportunityId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!job) throw httpError(404, "Opportunity not found");
        return work(job, transaction);
    });

/** Only a job with an accepted value, still alive, can be billed. */
const assertBillable = (job) => {
    if (job.lifecycle === "Lost") throw httpError(409, `${job.number} was lost, so it cannot be invoiced`);
    if (!(Number(job.acceptedValue) > 0)) throw httpError(409, `${job.number} has no accepted value yet, so there is nothing to invoice`);
};

/**
 * An invoice is worth more than $0 in all (amountsFrom checks that). Without its extras it may be $0 only when it
 * has extras: the final invoice of a job billed in full up front carries just the variations.
 */
const assertBase = (amountInc, extras) => {
    const base = round2(amountInc - extras);
    if (base < 0) throw httpError(400, "The extras are more than the whole invoice");
    if (base === 0 && !(extras > 0)) throw httpError(400, "The invoice itself must be more than $0");
};

/** What the job's other live invoices bill of the accepted price (their extras left out). */
const billedBaseOf = async ({ job, exceptId = null, transaction }) => {
    const where = { opportunityId: job.id, status: { [Op.ne]: "cancelled" } };
    if (exceptId) where.id = { [Op.ne]: exceptId };
    const others = await CustomerPayment.findAll({ where, attributes: ["id", "amountInc", "notes"], transaction });
    return round2(others.reduce((sum, p) => sum + Number(p.amountInc) - extrasTotal(p.notes), 0));
};

/**
 * An invoice for the extras alone ($0 of the accepted price) only once the other invoices bill the whole price:
 * raised earlier, it would take a stage of the plan at 0% and leave the rest of the price with nowhere to go.
 */
const assertExtrasOnlyAllowed = async ({ job, exceptId = null, transaction }) => {
    const contract = contractIncGstOf(job);
    const billed = await billedBaseOf({ job, exceptId, transaction });
    if (round2(contract - billed) > 0.02)
        throw httpError(409, `An invoice for the extras alone can only be raised once the whole accepted price (${fmt(contract)}) is invoiced. ${fmt(round2(contract - billed))} is still to invoice: put the extras on the invoice for the rest of the price.`);
};

/** The live invoices of the job, with this one at `amountInc` less `extras`, cannot come to more than the accepted value. */
const assertWithinContract = async ({ job, amountInc, extras, exceptId = null, transaction }) => {
    const contract = contractIncGstOf(job);
    const billed = await billedBaseOf({ job, exceptId, transaction });
    const base = round2(amountInc - extras);
    if (round2(billed + base) > contract + 0.01)
        throw httpError(409, `That would invoice ${fmt(round2(billed + base))} of the ${fmt(contract)} accepted price (GST included). Only ${fmt(Math.max(0, round2(contract - billed)))} is left to invoice.`);
};

/** A stage of the plan is invoiced once: a second live invoice for it is refused. */
const assertStageFree = async ({ job, milestone, exceptId = null, transaction }) => {
    if (!milestone) return;
    const stage = (await planStagesOf(job)).find((s) => s.key === milestone);
    if (!stage) return; // an invoice for something outside the plan
    const where = { opportunityId: job.id, milestone, status: { [Op.ne]: "cancelled" } };
    if (exceptId) where.id = { [Op.ne]: exceptId };
    const taken = await CustomerPayment.findOne({ where, attributes: ["id", "invoiceNumber"], transaction });
    if (taken) throw httpError(409, `${stage.label} has already been invoiced (${taken.invoiceNumber || `invoice ${taken.id}`}). Change that invoice, or cancel it first.`);
};

/** No two invoices of a business unit carry the same number. */
const assertNumberFree = async ({ businessUnitId, invoiceNumber, exceptId = null, transaction }) => {
    if (!invoiceNumber) return;
    const where = { businessUnitId, invoiceNumber: { [Op.iLike]: invoiceNumber.replace(/[\\%_]/g, "\\$&") } };
    if (exceptId) where.id = { [Op.ne]: exceptId };
    const clash = await CustomerPayment.findOne({ where, attributes: ["id"], transaction });
    if (clash) throw httpError(409, `Invoice number ${invoiceNumber} is already used. Pick another number.`);
};

// ---- Writes ---------------------------------------------------------------

/** { opportunityId, description, amountEx | amountInc, gstRatePct?, milestone?, dueAt?, invoiceNumber?, projectId?, notes? } */
export const createPayment = async (payload = {}, actor, ctx) => {
    const opportunity = await Opportunity.findByPk(parseId(payload.opportunityId, "opportunityId"));
    if (!opportunity || !canAccessUnit(actor, opportunity.businessUnitId)) throw httpError(404, "Opportunity not found");
    let project = null;
    if (!isBlank(payload.projectId)) {
        project = await Project.findByPk(parseId(payload.projectId, "projectId"));
        if (!project || project.opportunityId !== opportunity.id) throw httpError(400, "That project is not this job's");
    } else project = await Project.findOne({ where: { opportunityId: opportunity.id } });
    const unit = await BusinessUnit.findByPk(opportunity.businessUnitId, { attributes: ["id", "timezone"] });
    // Everything that can be checked from what was sent comes first; then the job is locked for the figures.
    const fields = {
        description: requiredText(payload.description, "description", 255),
        milestone: stageKey(payload.milestone),
        ...amountsFrom(payload, null, gstRateOf(opportunity)),
        dueAt: dueDate(payload.dueAt, unit),
        invoiceNumber: optionalText(payload.invoiceNumber, "invoiceNumber", 60),
        notes: optionalLongText(payload.notes, "notes", 5000),
    };
    const extras = checkedExtras(fields.notes);
    assertBase(fields.amountInc, extras);
    const row = await withJobLock(opportunity.id, async (job, transaction) => {
        assertBillable(job);
        await assertWithinContract({ job, amountInc: fields.amountInc, extras, transaction });
        if (round2(fields.amountInc - extras) === 0) await assertExtrasOnlyAllowed({ job, transaction });
        await assertStageFree({ job, milestone: fields.milestone, transaction });
        // Left blank, an invoice is numbered from its job (SYD-J-26-0040-1) - never from its own row id.
        if (!fields.invoiceNumber) {
            const taken = await CustomerPayment.findAll({ where: { opportunityId: job.id }, attributes: ["invoiceNumber"], raw: true, transaction });
            fields.invoiceNumber = nextInvoiceNumber(job.number, taken.map((t) => t.invoiceNumber));
        }
        await assertNumberFree({ businessUnitId: job.businessUnitId, invoiceNumber: fields.invoiceNumber, transaction });
        return CustomerPayment.create(
            { opportunityId: job.id, businessUnitId: job.businessUnitId, projectId: project?.id ?? null, ...fields, receipts: [], createdById: actor?.id ?? null },
            { transaction }
        );
    });
    await refreshStatus(row);
    await syncPlan(opportunity.id, actor); // the stages still to be invoiced take what is left
    // What was billed as extras is itemised in the job's history and the activity log, not only inside the invoice's notes.
    const billedExtras = extraLinesOf(row.notes);
    const extrasText = billedExtras.length ? ` Includes extras: ${billedExtras.map((e) => `${e.description} ${fmt(e.amount)}`).join(", ")}.` : "";
    await recordSystemEvent(opportunity, `Customer payment recorded as owed: ${row.description} ${fmt(row.amountInc)} inc GST${row.dueAt ? `, due ${row.dueAt}` : ""}.${extrasText}`, actor);
    await recordActivity({
        actor, ctx, businessUnitId: row.businessUnitId, entityType: "customer_payment", entityId: row.id,
        entityLabel: `${opportunity.number} ${row.description}`, action: "created",
        meta: { amountInc: round2(row.amountInc), dueAt: row.dueAt, ...(billedExtras.length ? { extras: billedExtras } : {}) },
    });
    return getPayment(row.id, actor);
};

export const updatePayment = async (id, payload = {}, actor, ctx) => {
    const row = await loadPayment(id, actor);
    if (row.status === "cancelled" && payload.status !== "unpaid") throw httpError(409, "A cancelled payment can only be reinstated (status: unpaid)");
    const before = { ...row.get({ plain: true }) }; // a copy: without includes Sequelize hands back the live dataValues
    const updates = {};
    if (payload.description !== undefined) updates.description = requiredText(payload.description, "description", 255);
    if (payload.milestone !== undefined) updates.milestone = stageKey(payload.milestone);
    if (payload.amountEx !== undefined || payload.amountInc !== undefined || payload.gstRatePct !== undefined) Object.assign(updates, amountsFrom(payload, row));
    if (payload.dueAt !== undefined) updates.dueAt = dueDate(payload.dueAt, row.businessUnit, row.dueAt);
    if (payload.invoiceNumber !== undefined) updates.invoiceNumber = optionalText(payload.invoiceNumber, "invoiceNumber", 60);
    if (payload.notes !== undefined) updates.notes = optionalLongText(payload.notes, "notes", 5000);
    const newExtras = updates.notes !== undefined ? checkedExtras(updates.notes) : null; // refuses a malformed extras line
    if (payload.status !== undefined) {
        const status = oneOf(payload.status, ["cancelled", "unpaid"], "status");
        if (status === "cancelled" && receivedOf(row) > 0) throw httpError(409, "Money has been received against this payment — it cannot be cancelled");
        if (status === "cancelled" && row.submission?.status === "waiting") throw httpError(409, "The customer has sent a receipt for this invoice — check it before cancelling");
        updates.status = status;
    }
    if (!Object.keys(updates).length) throw httpError(400, "No fields provided");
    if (updates.amountInc !== undefined && updates.amountInc < receivedOf(row)) throw httpError(400, `${fmt(receivedOf(row))} has already been received — the amount cannot be less than that`);
    // An acceptance is of an amount: a changed invoice has to be accepted again.
    if (updates.amountInc !== undefined && updates.amountInc !== Number(row.amountInc)) updates.acceptance = null;

    // The checks that depend on the job's other invoices, with the job locked.
    const reinstating = row.status === "cancelled" && updates.status === "unpaid";
    const stays = updates.status !== "cancelled" && (row.status !== "cancelled" || reinstating); // an invoice that is, or will be, live
    const amountInc = updates.amountInc ?? Number(row.amountInc);
    const extras = newExtras ?? extrasTotal(row.notes);
    const growing = round2(amountInc - extras) > round2(Number(row.amountInc) - extrasTotal(row.notes)) + 0.005;
    const restaged = updates.milestone !== undefined && updates.milestone !== (row.milestone ?? null);
    const renumbered = Boolean(updates.invoiceNumber) && updates.invoiceNumber.toLowerCase() !== String(row.invoiceNumber ?? "").toLowerCase();
    if (stays && (updates.amountInc !== undefined || updates.notes !== undefined || reinstating)) assertBase(amountInc, extras);
    await withJobLock(row.opportunityId, async (job, transaction) => {
        if (reinstating) assertBillable(job);
        if (stays && (reinstating || growing)) await assertWithinContract({ job, amountInc, extras, exceptId: row.id, transaction });
        if (stays && round2(amountInc - extras) === 0 && (reinstating || restaged || updates.amountInc !== undefined || updates.notes !== undefined))
            await assertExtrasOnlyAllowed({ job, exceptId: row.id, transaction });
        if (stays && (reinstating || restaged)) await assertStageFree({ job, milestone: updates.milestone !== undefined ? updates.milestone : row.milestone, exceptId: row.id, transaction });
        if (renumbered) await assertNumberFree({ businessUnitId: row.businessUnitId, invoiceNumber: updates.invoiceNumber, exceptId: row.id, transaction });
        await row.update(updates, { transaction });
    });
    await refreshStatus(row);
    if (["amountInc", "status", "milestone", "notes"].some((key) => updates[key] !== undefined)) await syncPlan(row.opportunityId, actor); // a changed, re-staged or cancelled invoice moves the balance
    const changes = diff(before, row.get({ plain: true }), [...Object.keys(updates).filter((key) => key !== "acceptance"), "status"]);
    // Extras added to, changed on or taken off an invoice are written into the job's history as well.
    if (updates.notes !== undefined) {
        const was = extraLinesOf(before.notes);
        const now = extraLinesOf(row.notes);
        if (JSON.stringify(was) !== JSON.stringify(now)) {
            const opportunity = row.opportunity ?? (await Opportunity.findByPk(row.opportunityId));
            const list = (lines) => (lines.length ? lines.map((e) => `${e.description} ${fmt(e.amount)}`).join(", ") : "none");
            await recordSystemEvent(opportunity, `Extras on ${row.description} changed: ${list(now)} (was ${list(was)}).`, actor);
        }
    }
    if (changes)
        await recordActivity({
            actor, ctx, businessUnitId: row.businessUnitId, entityType: "customer_payment", entityId: row.id, entityLabel: labelOf(row),
            action: updates.status === "cancelled" ? "cancelled" : "updated", changes,
        });
    return getPayment(row.id, actor);
};

/**
 * { amount, receivedAt?, method?, reference?, note? } → the payment with the receipt added. Overpaying is refused.
 * `submissionId` marks the customer's waiting receipt approved in the same write.
 */
export const addReceipt = async (id, payload = {}, actor, ctx, { submissionId = null } = {}) => {
    const row = await loadPayment(id, actor);
    const amount = money(payload.amount, "amount", { min: 0.01 });
    const now = today(row.businessUnit);
    const receivedAt = calendarDate(payload.receivedAt, "receivedAt") ?? now;
    if (receivedAt > now) throw httpError(400, "The date received cannot be in the future");
    let receipt;
    let balance;
    // Locked, so two approvals at once cannot record the same money twice.
    await db.sequelize.transaction(async (transaction) => {
        const current = await CustomerPayment.findByPk(row.id, { transaction, lock: transaction.LOCK.UPDATE });
        if (current.status === "cancelled") throw httpError(409, "This payment is cancelled");
        if (submissionId && (current.submission?.id !== submissionId || current.submission.status !== "waiting")) throw httpError(409, "That receipt has already been checked");
        balance = round2(Number(current.amountInc) - receivedOf(current));
        if (amount > balance + 0.005) throw httpError(400, `Only ${fmt(balance)} is outstanding on this payment`);
        receipt = {
            id: crypto.randomUUID(),
            amount,
            receivedAt,
            method: isBlank(payload.method) ? null : oneOf(payload.method, RECEIPT_METHODS, "method"),
            reference: optionalText(payload.reference, "reference", 120),
            note: optionalText(payload.note, "note", 500),
            recordedById: actor?.id ?? null,
            recordedBy: actor?.name ?? null,
            recordedAt: new Date().toISOString(),
        };
        const updates = { receipts: [...(current.receipts ?? []), receipt] };
        if (submissionId) updates.submission = { ...current.submission, status: "approved", reviewedBy: actor?.name ?? null, reviewedById: actor?.id ?? null, reviewedAt: receipt.recordedAt };
        await current.update(updates, { transaction });
    });
    await row.reload();
    await refreshStatus(row);
    const opportunity = row.opportunity ?? (await Opportunity.findByPk(row.opportunityId));
    const left = round2(balance - amount);
    await recordSystemEvent(
        opportunity,
        `Payment received: ${fmt(amount)} against ${row.description}${receipt.reference ? ` (${receipt.reference})` : ""} — ${left <= 0 ? "paid in full" : `${fmt(left)} still owing`}.`,
        actor
    );
    await recordActivity({
        actor, ctx, businessUnitId: row.businessUnitId, entityType: "customer_payment", entityId: row.id, entityLabel: labelOf(row),
        action: "receipt_added", meta: { amount, reference: receipt.reference, method: receipt.method, status: row.status },
    });
    await notify({
        event: "customer_payment.received",
        title: `${opportunity.number}: ${fmt(amount)} received`,
        body: `${customerLabel(opportunity)} paid ${fmt(amount)} against ${row.description}${left <= 0 ? " — paid in full." : `; ${fmt(left)} still owing.`}`,
        userIds: assignedUserIds(opportunity),
        opportunity,
        actor,
    });
    return getPayment(row.id, actor);
};

export const removeReceipt = async (id, receiptId, actor, ctx) => {
    const row = await loadPayment(id, actor);
    const receipt = (row.receipts ?? []).find((r) => r.id === receiptId);
    if (!receipt) throw httpError(404, "Receipt not found");
    await row.update({ receipts: row.receipts.filter((r) => r.id !== receiptId) });
    await refreshStatus(row);
    await recordActivity({
        actor, ctx, businessUnitId: row.businessUnitId, entityType: "customer_payment", entityId: row.id, entityLabel: labelOf(row),
        action: "receipt_removed", meta: { amount: receipt.amount, reference: receipt.reference },
    });
    return getPayment(row.id, actor);
};

export const deletePayment = async (id, actor, ctx) => {
    const row = await loadPayment(id, actor);
    if (receivedOf(row) > 0) throw httpError(409, "Money has been received against this payment — cancel it instead of deleting it");
    await row.destroy();
    await syncPlan(row.opportunityId, actor);
    await recordActivity({ actor, ctx, businessUnitId: row.businessUnitId, entityType: "customer_payment", entityId: row.id, entityLabel: labelOf(row), action: "deleted" });
};

/** The unit's position for the dashboard. */
export const paymentStats = async (businessUnitId) => (await totalsFor({ businessUnitId })).totals;

/** Daily (SLA watcher): the job's people and finance hear once per payment per day while it is overdue. */
export const runCustomerPaymentOverdueCheck = async () => {
    // Each unit is on its own date, and none is more than a day ahead of UTC,
    // so this reads every payment that could be overdue anywhere; the status
    // below (the unit's date) decides which are.
    const latest = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const rows = await CustomerPayment.findAll({ where: { status: { [Op.ne]: "cancelled" }, dueAt: { [Op.lt]: latest } }, include: INCLUDE });
    let raised = 0;
    for (const row of rows) {
        const p = presentPayment(row);
        if (p.status !== "overdue" || !row.opportunity) continue;
        const asOf = today(row.businessUnit);
        await refreshStatus(row);
        const { created } = await notify({
            event: "customer_payment.overdue",
            title: `${p.job.number}: ${fmt(p.balance)} overdue`,
            body: `${p.job.customer} — ${row.description} was due ${row.dueAt}, ${p.overdueDays} day${p.overdueDays === 1 ? "" : "s"} ago.`,
            userIds: assignedUserIds(row.opportunity),
            roleCode: "FIN",
            opportunity: row.opportunity,
            dedupeKey: `customer-payment-overdue:${row.id}:${asOf}`,
        });
        raised += created;
    }
    return raised;
};
