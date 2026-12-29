// Lead-stage CRUD for opportunities. A "lead" is an opportunity at stage 1;
// creating one snapshots the unit's margin floor and starts the stage-1 SLA
// clock from the unit's slaDays config. Later stages get their own services
// as the pipeline modules ship.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { hasDocumentOfType, presentDocument } from "./leadAttachmentService.js";
import { isEstimationReady, preSiteInspectionBlocker } from "./estimationService.js";
import { CONSTRUCTION_STAGE, PROCUREMENT_STAGE, constructionBlocker, enterProcurement, procurementBlocker } from "./procurementService.js";
import { quoteHasItems, quoteIsGenerated } from "./quoteService.js";
import { notify } from "../../notification/service/notificationService.js";
import { userHasPermission } from "../../role/service/roleService.js";
import { assignedUserIds, customerLabel } from "./opportunityPeople.js";
import { sanitizeEstimationInput } from "./estimationInput.js";
import { SERVICE_REQUIREMENTS, serviceRequirementKeys } from "../model/opportunity.js";
// approvalsService imports moveToNextStage from here in turn (Send to
// Procurement moves the job on); both only call each other at request time.
import { APPROVALS_STAGE, assertApprovalKeys, enterApprovals, installedSystemSummary, sanitizeRequiredApprovals, sendToProcurement } from "./approvalsService.js";
import { completeOpenRequote, presentRequote, REQUOTE_INCLUDE } from "./requoteService.js";
import { advancePermissionFor, isStageNumber, LAST_STAGE, readableStages, RETIRED_STAGES, STAGE_LABELS, viewPermissionFor } from "./stageAccess.js";
import { idListOf, pagingOf } from "../../../utils/pagination.js";
import { unitYear2 } from "../../../utils/unitTime.js";
import logger from "../../../utils/logger.js";
import { assertMayChangeSalesperson, duplicateMode, findDuplicateLeads, recordAssignment } from "./leadAssignmentService.js";
import { diff, recordActivity } from "../../activity/service/activityService.js";

const { Opportunity, BusinessUnit, Referrer, User, Document, Campaign, Project, sequelize } = db;

const httpError = (status, message) => Object.assign(new Error(message), { status });

// Sources a person can pick on the form. The ad/ServiceM8 sources are set by
// inbound-lead conversion only, never by hand.
// client_referral: someone a client referred (Referrals page → Create lead). No referrer or commission.
const MANUAL_LEAD_SOURCES = ["internal", "inbound", "referrer", "client_referral"];

// Fields the client may set directly; everything else (number, stage,
// lifecycle, SLA, margin floor, owners' audit trail) is server-managed.
// Assignments (salesperson, estimator, operational coordinator) have their own
// endpoints in leadWorkflowService; the legacy estimatorId/salespersonId
// fields stay accepted here for older callers.
const LEAD_FIELDS = [
    "customerLegalName", "customerTradingName", "customerAbn", "customerEmail",
    "customerPhone", "customerBillingAddress",
    "siteLine1", "siteSuburb", "siteState", "sitePostcode", "siteJurisdiction",
    "siteContact", "siteAccessNotes", "siteMapUrl",
    "contactName", "contactRole", "contactEmail", "contactPhone",
    "qualification", "qualificationAuthority", "qualificationTiming",
    "estimatedValue", "nextAction", "nextActionDueAt",
    "energyAnnualKwh", "energyHasBills", "energyNotes",
    "leadSource", "leadSourceDetails", "referrerId", "referrerName", "involvementTier", "leadType",
    // The marketing campaign the lead is attributed to (see resolveCampaignId).
    "campaignId",
    "needsClientContact", "contactAttempts",
    "hasOwnerDiscount", "ownerDiscountName", "ownerDiscountAmount",
    "needsClientVisit", "clientVisitReason", "customFields", "notPotentialReason",
    "estimatorId", "salespersonId", "notes",
    // Lead checklist — what sales confirms with the customer before handover.
    "customerFirstName", "customerLastName", "preferredLanguage", "billingSameAsSite",
    "customerComments", "customerIntentConfirmed", "customerIntentNotes", "customerBudget", "businessOffers",
    "serviceRequirement", "propertyStoreys", "roofType", "electricalPhase",
    "financeAssistance", "financeNotes", "siteRequirementsNone", "siteSpecificRequirements",
    "preferredInstallTimeframe", "preferredInstallLocation",
    // The optional rows, merged rather than replaced (see mergeEstimationInput).
    "estimationInput",
    // Which approvals the job will need at stage 5 — keys from the unit's catalogue.
    "requiredApprovals",
];
const BOOLEAN_FIELDS = [
    "energyHasBills", "hasOwnerDiscount", "needsClientVisit",
    "customerIntentConfirmed", "siteRequirementsNone",
];
// Yes/no questions that can also be unanswered: null stays null rather than
// collapsing into "no", so the checklist can tell the two apart.
const NULLABLE_BOOLEAN_FIELDS = ["needsClientContact"];
const NUMERIC_FIELDS = ["energyAnnualKwh", "estimatedValue", "ownerDiscountAmount", "customerBudget"];
// Every field the model validates with isIn — see modules/opportunity/model/opportunity.js.
const CHOICE_FIELDS = [
    "leadType", "involvementTier", "billingSameAsSite", "serviceRequirement", "propertyStoreys",
    "roofType", "electricalPhase", "financeAssistance", "preferredInstallTimeframe",
];
const MAX_LENGTH = {
    siteMapUrl: 1000, leadSourceDetails: 500, customerAbn: 20, siteState: 10, sitePostcode: 10,
    siteJurisdiction: 10, customerFirstName: 100, customerLastName: 100, preferredLanguage: 40,
    preferredInstallLocation: 255, referrerName: 255,
};

const toBool = (value) => value === true || value === 1 || value === "true" || value === "1";
const text = (value, max) => String(value ?? "").trim().slice(0, max);

/**
 * The job requirement as stored: the ticked keys in the form's order,
 * "solar,battery,ev". "both" (what leads carried before the checkboxes) is
 * written as solar and battery. Null when nothing is ticked.
 */
const normalizeServiceRequirement = (value) => {
    const keys = serviceRequirementKeys(value).flatMap((key) => (key === "both" ? ["solar", "battery"] : [key]));
    const unknown = keys.filter((key) => !SERVICE_REQUIREMENTS.includes(key));
    if (unknown.length) throw httpError(400, `serviceRequirement must be any of: ${SERVICE_REQUIREMENTS.join(", ")}`);
    return SERVICE_REQUIREMENTS.filter((key) => keys.includes(key)).join(",") || null;
};

// [{ method, contactedAt, reached, reason, notes }] — kept as given, trimmed and capped.
const sanitizeContactAttempts = (list) => {
    if (!Array.isArray(list)) throw httpError(400, "contactAttempts must be an array");
    if (list.length > 50) throw httpError(400, "contactAttempts: at most 50 entries");
    return list.map((a) => {
        const contactedAt = a?.contactedAt ? String(a.contactedAt).slice(0, 10) : null;
        if (contactedAt && Number.isNaN(new Date(contactedAt).getTime()))
            throw httpError(400, "contactAttempts: contactedAt must be a date");
        return {
            method: text(a?.method, 200),
            contactedAt,
            reached: a?.reached !== false && a?.reached !== "false",
            reason: text(a?.reason, 2000),
            notes: text(a?.notes, 2000), // what was said, reached or not
        };
    });
};

// [{ label, value }]
const sanitizeCustomFields = (list) => {
    if (!Array.isArray(list)) throw httpError(400, "customFields must be an array");
    if (list.length > 50) throw httpError(400, "customFields: at most 50 entries");
    return list
        .map((f) => ({ label: text(f?.label, 100), value: text(f?.value, 1000) }))
        .filter((f) => f.label || f.value);
};

const pickLeadFields = (payload) => {
    const picked = {};
    for (const field of LEAD_FIELDS) if (payload[field] !== undefined) picked[field] = payload[field];
    for (const field of BOOLEAN_FIELDS) if (picked[field] !== undefined) picked[field] = toBool(picked[field]);
    for (const field of NULLABLE_BOOLEAN_FIELDS)
        if (picked[field] !== undefined)
            picked[field] = picked[field] === null || picked[field] === "" ? null : toBool(picked[field]);
    // Choice fields the model checks against a fixed list. A row the customer
    // has not answered yet arrives as "" from the form, which is "not set",
    // not an invalid choice — store it as null so the validator skips it.
    for (const field of CHOICE_FIELDS) if (picked[field] === "") picked[field] = null;
    if (typeof picked.serviceRequirement === "string") picked.serviceRequirement = normalizeServiceRequirement(picked.serviceRequirement);
    if (picked.referrerName !== undefined) picked.referrerName = picked.referrerName === null ? null : String(picked.referrerName).trim() || null;
    for (const numeric of NUMERIC_FIELDS) {
        if (picked[numeric] === "" || picked[numeric] === null) picked[numeric] = null;
        else if (picked[numeric] !== undefined && !Number.isFinite(Number(picked[numeric])))
            throw httpError(400, `${numeric} must be a number`);
    }
    for (const [field, max] of Object.entries(MAX_LENGTH))
        if (typeof picked[field] === "string" && picked[field].length > max)
            throw httpError(400, `${field} is too long (${max} characters max)`);
    if (picked.contactAttempts !== undefined) picked.contactAttempts = sanitizeContactAttempts(picked.contactAttempts);
    if (picked.customFields !== undefined) picked.customFields = sanitizeCustomFields(picked.customFields);
    if (picked.estimationInput !== undefined) picked.estimationInput = sanitizeEstimationInput(picked.estimationInput);
    if (picked.requiredApprovals !== undefined) picked.requiredApprovals = sanitizeRequiredApprovals(picked.requiredApprovals);
    if (picked.hasOwnerDiscount === false) {
        picked.ownerDiscountName = null;
        picked.ownerDiscountAmount = null;
    }
    if (picked.needsClientVisit === false) picked.clientVisitReason = null;
    // Attempts only belong on a lead where the client did have to be chased.
    if (picked.needsClientContact !== undefined && picked.needsClientContact !== true) picked.contactAttempts = [];
    return picked;
};

const assertUserExists = async (id, label) => {
    if (id === undefined || id === null || id === "") return null;
    const user = await User.findByPk(parseId(id, label));
    if (!user) throw httpError(400, `Unknown user for ${label}`);
    return user.id;
};

// Referrer-sourced leads need the referrer and a commission tier; any other
// source must not carry referrer attribution. The referrer is a registered
// one (referrerId) or a name typed in (referrerName); a typed name that is a
// registered referrer's organisation is linked to it, as the form does.
/**
 * The marketing campaign a lead is attributed to, by hand: one of the unit's,
 * and approved — a brief still in draft, waiting or rejected is not a lead
 * source yet. The campaign a lead already carries stays valid once closed.
 * Ad-platform leads are attributed on conversion (inbound.campaignId) instead.
 * "" / null → null.
 */
const resolveCampaignId = async (value, businessUnitId, currentId = null) => {
    if (value === null || value === "" || value === undefined) return null;
    const id = parseId(value, "campaign id");
    if (currentId && Number(currentId) === id) return id;
    const campaign = await Campaign.findByPk(id, { attributes: ["id", "businessUnitId", "status", "name"] });
    if (!campaign || campaign.businessUnitId !== Number(businessUnitId)) throw httpError(400, "Unknown campaign for this business unit");
    if (campaign.status !== "approved")
        throw httpError(400, `"${campaign.name}" is not an approved campaign — only approved campaigns can be a lead's source`);
    return id;
};

const normalizeSource = async (fields) => {
    if (fields.leadSource !== undefined && !MANUAL_LEAD_SOURCES.includes(fields.leadSource))
        throw httpError(400, `leadSource must be one of: ${MANUAL_LEAD_SOURCES.join(", ")}`);
    if (fields.leadSource === "referrer") {
        if (!fields.referrerId && fields.referrerName) {
            const match = await Referrer.findOne({ where: { organisation: { [Op.iLike]: fields.referrerName.replace(/[\\%_]/g, "\\$&") } } });
            if (match) fields.referrerId = match.id;
        }
        if (fields.referrerId) {
            const referrer = await Referrer.findByPk(parseId(fields.referrerId, "referrer id"));
            if (!referrer) throw httpError(400, "Unknown referrer");
            fields.referrerId = referrer.id;
            fields.referrerName = fields.referrerName || referrer.organisation;
        } else if (!fields.referrerName) {
            throw httpError(400, "A referrer-sourced lead needs its referrer — pick a registered one (referrerId) or type their name (referrerName)");
        } else {
            fields.referrerId = null;
        }
        fields.involvementTier = fields.involvementTier || "lead_only";
    } else if (fields.leadSource !== undefined) {
        fields.referrerId = null;
        fields.referrerName = null;
        fields.involvementTier = null;
    }
    return fields;
};

// ---- Numbering --------------------------------------------------------------
// PRS-26-0042: unit code, two-digit year, sequence. Reading the last number
// and inserting the next is a classic race (two concurrent creates — e.g. the
// public form — would pick the same sequence and the loser would trip the
// unique index with a 500), so creation runs inside one transaction that
// first takes a per-unit advisory lock. The lock is released on commit or
// rollback, and other units are never blocked.

// First key of the two-int advisory lock, so this lock never collides with
// any other pg_advisory_xact_lock the app may add later.
const NUMBERING_LOCK_KEY = 1;

const lockNumbering = (unit, transaction) =>
    sequelize.query("SELECT pg_advisory_xact_lock(:key, :unitId)", {
        replacements: { key: NUMBERING_LOCK_KEY, unitId: unit.id },
        transaction,
    });

// Soft-deleted rows keep their number, so the scan is unscoped by paranoid to
// avoid reuse. Must be called with the numbering lock held (see createLead).
const nextNumber = async (unit, transaction) => {
    // The year where the unit is: a lead taken on 1 January in Sydney is that
    // year's, whatever the server's clock says.
    const year = unitYear2(unit);
    const prefix = `${unit.code}-${year}-`;
    // The lead number, not `number`: a signed job's `number` is its job number by now.
    const last = await Opportunity.findOne({
        where: { leadNumber: { [Op.like]: `${prefix}%` } },
        // Longest number first, then lexical: with a fixed prefix that is
        // numeric order, so 10000 still sorts above 9999 once the padding
        // is outgrown.
        order: [[sequelize.fn("LENGTH", sequelize.col("lead_number")), "DESC"], ["leadNumber", "DESC"]],
        paranoid: false,
        transaction,
    });
    const lastSequence = last ? Number(last.leadNumber.slice(prefix.length)) : 0;
    const sequence = (Number.isInteger(lastSequence) && lastSequence > 0 ? lastSequence : 0) + 1;
    return `${prefix}${String(sequence).padStart(4, "0")}`;
};

/** A new lead is known by one number, and that is also its lead number. */
const newLeadNumbers = async (unit, transaction) => {
    const number = await nextNumber(unit, transaction);
    return { number, leadNumber: number };
};

/**
 * The job number of each signed job: its project code (SYD-J-26-0002), opened
 * the moment the customer accepts the proposal. A lead has none yet, so it is
 * simply absent from the map. The lead number (SYD-26-0003) stays on the record.
 */
export const jobNumbersFor = async (opportunityIds) => {
    const ids = [...new Set(opportunityIds)].filter(Number.isInteger);
    if (!ids.length) return new Map();
    const rows = await Project.findAll({ where: { opportunityId: { [Op.in]: ids } }, attributes: ["opportunityId", "code"], raw: true });
    return new Map(rows.map((r) => [r.opportunityId, r.code]));
};

/** The board search also finds a job by its job number (a project code), not only its lead number. */
const jobNumberSearch = (search) => {
    if (!search || !String(search).trim()) return null;
    const term = `%${String(search).trim().replace(/[\\%_]/g, "\\$&")}%`;
    return sequelize.literal(`EXISTS (SELECT 1 FROM projects pj WHERE pj.opportunity_id = "Opportunity"."id" AND pj.code ILIKE ${sequelize.escape(term)})`);
};

/**
 * The condition behind the search box — job number, customer or suburb — or
 * null for a blank search. Shared with the proposals board, which lists
 * opportunities of its own.
 */
export const searchCondition = (search) => {
    if (!search || !String(search).trim()) return null;
    // % and _ are wildcards in LIKE: escaped so a search for "50%" means
    // the characters, not "anything".
    const term = `%${String(search).trim().replace(/[\\%_]/g, "\\$&")}%`;
    return {
        [Op.or]: [
            "number", "leadNumber", "customerLegalName", "customerTradingName", "customerFirstName", "customerLastName",
            "customerEmail", "customerPhone", "siteSuburb",
        ].map((field) => ({ [field]: { [Op.iLike]: term } })),
    };
};

/**
 * The pipeline card's status (prestige-fe helpers/jobStatus.js) as SQL, so the
 * Pipeline's status filter covers every job and not just the page on screen.
 * One status per job, in the card's order of precedence: closed (finished, kept
 * on the Jobs Board for tracking), blocked, re-quote, new, variation, otherwise none. COALESCE keeps every test true or false, so
 * NOT (…) never meets a NULL. A referrer-sourced job has no status of its own
 * (the card dropped "Referral", Dec 2026), so it counts as none.
 */
const STATUS_TESTS = {
    closed: "COALESCE(lifecycle = 'Closed', FALSE)",
    blocked: "COALESCE(stage = 2 AND ((estimation_pre_site_inspection_required IS TRUE AND estimation_site_visit_completed IS NOT TRUE) OR estimation_client_info_needed IS TRUE), FALSE)",
    requote: "COALESCE(stage = 2 AND requote_requested_at IS NOT NULL, FALSE)",
    new: "COALESCE(stage = 1 AND salesperson_id IS NULL, FALSE)",
    variation: "COALESCE(variation_pending IS TRUE, FALSE)",
};
const STATUS_ORDER = ["closed", "blocked", "requote", "new", "variation"];
export const JOB_STATUSES = [...STATUS_ORDER, "none"];

const statusCondition = (status) => {
    if (!JOB_STATUSES.includes(status)) throw httpError(400, `status must be one of: ${JOB_STATUSES.join(", ")}`);
    const at = status === "none" ? STATUS_ORDER.length : STATUS_ORDER.indexOf(status);
    const tests = [...(status === "none" ? [] : [STATUS_TESTS[status]]), ...STATUS_ORDER.slice(0, at).map((key) => `NOT ${STATUS_TESTS[key]}`)];
    return sequelize.literal(`(${tests.join(" AND ")})`);
};

/**
 * hasBill as SQL: whether the record has an electricity bill uploaded — a
 * document the lead screens show under "bill" (leadAttachmentService
 * presentAttachment: its category, else the one its type reads as). Quotes →
 * New quote marks the leads that can be sized from one.
 */
const BILL_EXISTS =
    `EXISTS (SELECT 1 FROM documents d WHERE d.opportunity_id = "Opportunity"."id"` +
    ` AND (d.category = 'bill' OR (d.category IS NULL AND d.type = 'energy_bill')))`;
const billCondition = (value) => {
    const flag = String(value).toLowerCase();
    if (flag === "1" || flag === "true") return sequelize.literal(BILL_EXISTS);
    if (flag === "0" || flag === "false") return sequelize.literal(`NOT ${BILL_EXISTS}`);
    throw httpError(400, "hasBill must be 1 or 0");
};

/**
 * hasQuote as SQL: whether a quote has been started on the record (a quotes
 * row — quoteService.createQuote — draft or generated). The Quotes page lists
 * these: by default the ones still open (maxStage=2), every one when searching.
 */
const QUOTE_EXISTS = `EXISTS (SELECT 1 FROM quotes q WHERE q.opportunity_id = "Opportunity"."id")`;
const quoteCondition = (value) => {
    const flag = String(value).toLowerCase();
    if (flag === "1" || flag === "true") return sequelize.literal(QUOTE_EXISTS);
    if (flag === "0" || flag === "false") return sequelize.literal(`NOT ${QUOTE_EXISTS}`);
    throw httpError(400, "hasQuote must be 1 or 0");
};

/**
 * The Quotes page's figures across every matching record: how many, the value
 * quoted (the accepted value where there is one, the estimate otherwise), and
 * what has been accepted — at approvals or beyond, or won / closed.
 */
const totalsFor = async (where) => {
    const accepted = `stage >= ${APPROVALS_STAGE} OR lifecycle IN ('Won', 'Closed')`;
    const [row] = await Opportunity.findAll({
        where,
        attributes: [
            [sequelize.literal("COUNT(*)"), "count"],
            [sequelize.literal("COALESCE(SUM(COALESCE(NULLIF(accepted_value, 0), estimated_value, 0)), 0)"), "value"],
            [sequelize.literal(`COUNT(*) FILTER (WHERE ${accepted})`), "acceptedCount"],
            [sequelize.literal(`COALESCE(SUM(accepted_value) FILTER (WHERE ${accepted}), 0)`), "acceptedValue"],
        ],
        raw: true,
    });
    return {
        count: Number(row?.count) || 0,
        value: Number(row?.value) || 0,
        acceptedCount: Number(row?.acceptedCount) || 0,
        acceptedValue: Number(row?.acceptedValue) || 0,
    };
};

/**
 * The opportunities of one business unit, a page at a time, newest first
 * (most recently created at the top, so a new lead is always on page 1).
 * Filters, all optional: stage, minStage / maxStage (inclusive — the Lead
 * Board is 1–3, up to the proposal; the Jobs Board is 5 on, every job the
 * customer has accepted), lifecycle (one value, or a comma list such as
 * Active,Closed — the Jobs Board keeps finished jobs on it for tracking), qualification, ownerId,
 * authorId (who captured it), status (the pipeline card's), hasBill (1 = an
 * electricity bill is uploaded, 0 = none), hasQuote (1 = a quote has been
 * started, 0 = none), referred (1 = brought in by a registered referrer), billable (1 = not lost,
 * with an accepted value), ids (a comma list: only those records), search.
 * sort=stage puts the furthest-on stage first.
 * totals=1 adds the Quotes page's figures across every matching record.
 */
export const listOpportunities = async (query = {}, actor = null) => {
    const { businessUnitId, stage, minStage, maxStage, lifecycle, qualification, ownerId, authorId, status, hasBill, hasQuote, referred, billable, ids, sort, search } = query;
    const where = { businessUnitId: parseId(businessUnitId, "business unit id") };

    // A stage somebody cannot read must not reach them as a record, a count or
    // a total — not just as a hidden column. Passing no actor (internal callers)
    // keeps the old unfiltered behaviour.
    const allowed = actor ? await readableStages(actor) : null;
    if (stage) {
        const parsed = Number(stage);
        if (!isStageNumber(parsed)) throw httpError(400, `stage must be 1–${LAST_STAGE}`);
        if (allowed && !allowed.includes(parsed))
            throw httpError(403, `Viewing ${STAGE_LABELS[parsed] ?? `stage ${parsed}`} needs ${viewPermissionFor(parsed)}`);
        where.stage = parsed;
    } else if (allowed) {
        // An empty list would match everything, so fall back to an id no stage has.
        where.stage = { [Op.in]: allowed.length ? allowed : [0] };
    }
    if (lifecycle) {
        const lifecycles = String(lifecycle).split(",").map((value) => value.trim()).filter(Boolean);
        if (lifecycles.length === 1) where.lifecycle = lifecycles[0];
        else if (lifecycles.length > 1) where.lifecycle = { [Op.in]: lifecycles };
    }
    if (qualification) where.qualification = qualification;

    // Search and owner each need their own OR, so they are combined under AND
    // rather than both writing to where[Op.or] and the second winning.
    const conditions = [];
    if (minStage !== undefined && minStage !== null && minStage !== "") {
        const from = Number(minStage);
        if (!isStageNumber(from)) throw httpError(400, `minStage must be 1–${LAST_STAGE}`);
        conditions.push({ stage: { [Op.gte]: from } });
    }
    if (maxStage !== undefined && maxStage !== null && maxStage !== "") {
        const to = Number(maxStage);
        if (!isStageNumber(to)) throw httpError(400, `maxStage must be 1–${LAST_STAGE}`);
        conditions.push({ stage: { [Op.lte]: to } });
    }
    if (hasBill !== undefined && hasBill !== null && hasBill !== "") conditions.push(billCondition(hasBill));
    if (hasQuote !== undefined && hasQuote !== null && hasQuote !== "") conditions.push(quoteCondition(hasQuote));
    if (referred === "1") conditions.push({ referrerId: { [Op.ne]: null } });
    // Jobs that can be invoiced: not lost, with an accepted value (the Invoicing page's list).
    if (billable === "1" || billable === "true") conditions.push({ lifecycle: { [Op.ne]: "Lost" }, acceptedValue: { [Op.gt]: 0 } });
    // Named records only: the ids a page already knows it needs (at most 200).
    if (ids !== undefined && ids !== null && ids !== "") {
        const wanted = idListOf(ids);
        conditions.push({ id: { [Op.in]: wanted.length ? wanted : [0] } });
    }
    const matching = searchCondition(search);
    if (matching) conditions.push({ [Op.or]: [matching, jobNumberSearch(search)] });
    // The board's owner filter: whoever is carrying the record, which is the
    // salesperson once one is assigned and the capturer before that — the
    // person the board's Owner column shows. (It used to match the capturer
    // too, so a lead handed to another salesperson still came up under the
    // person who typed it in, with someone else in the Owner column.)
    if (ownerId) {
        const owner = parseId(ownerId, "ownerId");
        conditions.push({ [Op.or]: [{ salespersonId: owner }, { salespersonId: null, leadOwnerId: owner }] });
    }
    // Who captured it: the record keeps that as the lead owner (helpers/jobStatus.js createdById).
    if (authorId) conditions.push({ leadOwnerId: parseId(authorId, "authorId") });
    if (status) conditions.push(statusCondition(String(status)));
    if (conditions.length) where[Op.and] = conditions;

    const paging = pagingOf(query, { defaultSize: 50, maxSize: 200 });
    const [{ rows, count }, totals] = await Promise.all([
        Opportunity.findAndCountAll({
            where,
            // Newest first; the id keeps records created in the same instant in a fixed order across pages.
            order: [...(sort === "stage" ? [["stage", "DESC"]] : []), ["createdAt", "DESC"], ["id", "DESC"]],
            limit: paging.limit,
            offset: paging.offset,
        }),
        query.totals === "1" || query.totals === "true" || query.totals === true ? totalsFor(where) : null,
    ]);
    // Each signed job carries its job number so the boards can show it.
    const jobNumbers = await jobNumbersFor(rows.map((r) => r.id));
    rows.forEach((r) => r.setDataValue("jobNumber", jobNumbers.get(r.id) ?? null));
    return { rows, total: count, page: paging.page, pageSize: paging.pageSize, ...(totals ? { totals } : {}) };
};

// The detail payload: the record, its people, its documents (with the
// download URL each — see leadAttachmentService.presentDocument) and the
// re-quote round currently with the estimator, if any (`requote`, see
// requoteService) — joined here rather than fetched separately, since every
// stage screen reads this payload.
export const getOpportunity = async (id) => {
    const opportunity = await Opportunity.findByPk(parseId(id, "opportunity id"), {
        include: [
            { model: Referrer, as: "referrer", attributes: ["id", "organisation"] },
            { model: Campaign, as: "campaign", attributes: ["id", "name", "status", "platform"] },
            { model: User, as: "leadOwner", attributes: ["id", "name"] },
            { model: User, as: "estimator", attributes: ["id", "name"] },
            { model: User, as: "salesperson", attributes: ["id", "name"] },
            { model: User, as: "operationalCoordinator", attributes: ["id", "name"] },
            { model: User, as: "siteVisitAssignee", attributes: ["id", "name"] },
            {
                model: Document,
                as: "documents",
                include: [{ model: User, as: "uploader", attributes: ["id", "name"] }],
            },
            // At most one round is open at a time, so this never multiplies rows.
            { model: db.RequoteRequest, as: "requotes", where: { status: "open" }, required: false, include: REQUOTE_INCLUDE },
        ],
        order: [[{ model: Document, as: "documents" }, "createdAt", "DESC"]],
    });
    if (!opportunity) throw httpError(404, "Opportunity not found");
    const plain = opportunity.get({ plain: true });
    plain.documents = (plain.documents || []).map(presentDocument);
    plain.requote = plain.requotes?.length ? presentRequote(plain.requotes[0]) : null;
    delete plain.requotes;
    // From construction on, the equipment going in as the accepted quote had
    // it — the warranty registration and DLP stages show it. Earlier stages
    // read the live quote instead, so the extra query is only paid late.
    plain.systemSummary = plain.stage >= 7 ? await installedSystemSummary(plain.id) : null;
    plain.jobNumber = (await jobNumbersFor([plain.id])).get(plain.id) ?? null;
    return plain;
};

// ---- Qualification gate -----------------------------------------------------
// A lead is marked "qualified" through the Potential-client decision, which
// the form only offers once the mandatory checklist is complete. The same
// checklist is enforced here so the API cannot be bypassed.

const isBlank = (value) => value === undefined || value === null || String(value).trim() === "";

/**
 * What the checklist still needs. `billDocument` = an energy bill is on file;
 * `skipBills` for brand-new records whose bills are uploaded right after.
 */
/**
 * The lead checklist: everything sales must have confirmed with the customer
 * before the lead becomes a potential client. Mirrors the rows the lead form
 * shows (prestige-fe/src/helpers/leadChecklist.js) so the two cannot disagree
 * about what "complete" means.
 */
export const qualificationChecklistItems = (o, { billDocument = false, skipBills = false } = {}) => {
    const missing = [];
    if (o.needsClientContact === null || o.needsClientContact === undefined)
        missing.push("whether the client had to be contacted");
    else if (o.needsClientContact && !(Array.isArray(o.contactAttempts) ? o.contactAttempts : []).length)
        missing.push("a logged contact attempt");
    if (isBlank(o.leadType)) missing.push("lead type");
    // Only the first name is required since Dec 2026: the last name, phone
    // and email are optional on the lead form (an email given must still be
    // valid — the form checks that).
    if (isBlank(o.customerFirstName)) missing.push("customer first name");
    if (isBlank(o.siteLine1) || isBlank(o.siteSuburb) || isBlank(o.sitePostcode)) missing.push("site address");
    if (isBlank(o.serviceRequirement)) missing.push("job requirement (solar, battery, EV or other)");
    else if (serviceRequirementKeys(o.serviceRequirement).includes("other") && isBlank(o.estimationInput?.serviceRequirementOther))
        missing.push("the job requirement typed in for Other");
    if (isBlank(o.billingSameAsSite)) missing.push("billing address confirmation");
    else if (o.billingSameAsSite === "no" && isBlank(o.customerBillingAddress)) missing.push("billing address");
    if (isBlank(o.propertyStoreys)) missing.push("building type");
    else if (o.propertyStoreys === "other" && isBlank(o.estimationInput?.buildingTypeDetails))
        missing.push("the building type typed in for Other");
    if (isBlank(o.roofType)) missing.push("roof type");
    if (isBlank(o.electricalPhase)) missing.push("electrical phase");
    if (!skipBills && !o.energyHasBills && !billDocument) missing.push("electricity bills");
    // Usage and the finance details are optional since UAT (Oct 2026): the
    // bills carry the usage, and "yes" is the finance answer.
    if (isBlank(o.financeAssistance)) missing.push("finance assistance");
    if (!o.siteRequirementsNone && isBlank(o.siteSpecificRequirements))
        missing.push("site-specific requirements (or none identified)");
    if (isBlank(o.preferredInstallTimeframe)) missing.push("preferred installation timeframe");
    if (isBlank(o.preferredInstallLocation)) missing.push("preferred installation location");
    // Notes now (Nov 2026); a lead ticked before the notes existed stays confirmed.
    if (!o.customerIntentConfirmed && isBlank(o.customerIntentNotes))
        missing.push("notes on the customer's genuine interest in proceeding");
    if (isBlank(o.customerComments)) missing.push("initial requirements and comments");
    // The source is the answer; the details beside it are optional.
    if (isBlank(o.leadSource)) missing.push("lead source");
    else if (o.leadSource === "referrer" && !o.referrerId && isBlank(o.referrerName)) missing.push("the referrer");
    return missing;
};

const assertCanQualify = async (merged, { isNew = false } = {}) => {
    const billDocument = isNew ? false : await hasDocumentOfType(merged.id, "energy_bill");
    const missing = qualificationChecklistItems(merged, { billDocument, skipBills: isNew });
    if (missing.length)
        throw httpError(
            400,
            `Complete the lead checklist before marking this a potential client — missing: ${missing.join(", ")}`
        );
};

const assertQualificationConsistent = (fields) => {
    if (fields.qualification === "disqualified" && isBlank(fields.notPotentialReason))
        throw httpError(400, "Give the reason this is not a potential client (notPotentialReason)");
    if (fields.qualification !== undefined && fields.qualification !== "disqualified") fields.notPotentialReason = null;
};

/**
 * `findDuplicate(transaction)`, when given, runs inside the transaction once
 * the unit's numbering lock is held, so two identical creates cannot both miss
 * each other: the second waits for the first to commit, then finds it. When it
 * returns a record nothing is created, and the error thrown carries that
 * record as `duplicate` (the public form answers with its number).
 */
// `inbound` = { id, source }: the inbound_leads row being converted (modules/
// lead/service/inboundLeadService). The source is then the platform — one of
// the automated values nobody can pick by hand — and the record points back.
//
// Staff-entered leads are checked for duplicates by phone and email
// (leadAssignmentService.findDuplicateLeads). A duplicate never refuses the
// lead: it is saved, the matches come back as `duplicateWarnings` and are
// logged on its activity (LEAD_DUPLICATE_CHECK=off skips the lookup).
// Inbound and public-form leads keep their own duplicate handling.
// `skipDuplicateCheck` is for internal scripts only (the demo pipeline), never a request.
export const createLead = async (payload = {}, actor, { findDuplicate = null, inbound = null, ctx = null, skipDuplicateCheck = false } = {}) => {
    const unit = await BusinessUnit.findByPk(parseId(payload.businessUnitId, "business unit id"));
    if (!unit) throw httpError(404, "Business unit not found");

    const fields = pickLeadFields(payload);
    if (!fields.customerLegalName?.trim()) throw httpError(400, "customerLegalName is required");
    if (fields.requiredApprovals) assertApprovalKeys(fields.requiredApprovals, unit);
    fields.qualification = fields.qualification ?? "nurture";
    if (fields.qualification === "qualified") await assertCanQualify(fields, { isNew: true });
    assertQualificationConsistent(fields);
    if (inbound) {
        fields.leadSource = inbound.source;
        fields.campaignId = inbound.campaignId ?? null;
        fields.referrerId = null;
        fields.referrerName = null;
        fields.involvementTier = null;
    } else {
        fields.leadSource = fields.leadSource ?? "inbound";
        await normalizeSource(fields);
        if (fields.campaignId !== undefined) fields.campaignId = await resolveCampaignId(fields.campaignId, unit.id);
    }
    fields.estimatorId = await assertUserExists(fields.estimatorId, "estimator");
    fields.salespersonId = await assertUserExists(fields.salespersonId, "salesperson");

    const slaDays = Number(unit.slaDays?.[1] ?? 3);
    const now = new Date();
    const checkDuplicates = !inbound && !findDuplicate && !skipDuplicateCheck && duplicateMode() !== "off";
    let duplicateWarnings = null;
    // Lock, number and insert in one transaction so concurrent creates in the
    // same unit queue up and each gets a distinct number.
    const opportunity = await sequelize.transaction(async (transaction) => {
        await lockNumbering(unit, transaction);
        const duplicate = findDuplicate ? await findDuplicate(transaction) : null;
        if (duplicate) throw Object.assign(httpError(409, `This lead already exists as ${duplicate.number}`), { duplicate });
        if (checkDuplicates) {
            const matches = await findDuplicateLeads(
                { businessUnitId: unit.id, phone: fields.customerPhone, email: fields.customerEmail, contactPhone: fields.contactPhone, contactEmail: fields.contactEmail },
                { transaction }
            );
            // A shared phone or email never refuses the lead; the matches are reported.
            if (matches.length) duplicateWarnings = matches;
        }
        return Opportunity.create(
            {
                ...fields,
                ...(await newLeadNumbers(unit, transaction)),
                businessUnitId: unit.id,
                stage: 1,
                lifecycle: "Active",
                marginFloor: unit.marginFloor,
                inboundLeadId: inbound?.id ?? null,
                leadOwnerId: actor?.id ?? null,
                slaStartedAt: now,
                slaDueAt: new Date(now.getTime() + slaDays * 86400000),
            },
            { transaction }
        );
    });
    if (opportunity.salespersonId) await recordAssignment(opportunity, { toId: opportunity.salespersonId, reason: "Assigned when the lead was created" }, actor, ctx);
    await recordActivity({
        actor, ctx, source: inbound ? "webhook" : findDuplicate ? "public" : null, businessUnitId: opportunity.businessUnitId,
        entityType: "lead", entityId: opportunity.id, entityLabel: opportunity.number, action: "created",
        meta: { leadSource: opportunity.leadSource, ...(duplicateWarnings ? { duplicateOf: duplicateWarnings.map((d) => d.number) } : {}) },
    });
    const created = await getOpportunity(opportunity.id);
    if (duplicateWarnings) created.duplicateWarnings = duplicateWarnings;
    return created;
};

// Lead details stay editable after the record moves on (matching the
// prototype); stage progression itself will be a separate, guarded action.
export const updateLead = async (id, payload = {}, actor, ctx = null) => {
    const opportunity = await Opportunity.findByPk(parseId(id, "opportunity id"));
    if (!opportunity) throw httpError(404, "Opportunity not found");
    const before = { ...opportunity.get({ plain: true }) }; // a copy: without includes Sequelize hands back the live dataValues

    const fields = pickLeadFields(payload);
    // One representative per lead: a change of salesperson on an assigned lead
    // is a reassignment, for authorised users only (leadAssignmentService).
    if (fields.salespersonId !== undefined) await assertMayChangeSalesperson(opportunity, fields.salespersonId === "" ? null : fields.salespersonId, actor);
    // New contact details are checked against the unit's other active leads —
    // only when they actually change. A match never refuses the save; it is reported.
    const CONTACT_KEYS = ["customerPhone", "customerEmail", "contactPhone", "contactEmail"];
    const contactChanged = CONTACT_KEYS.some((key) => fields[key] !== undefined && String(fields[key] ?? "").trim() !== String(opportunity[key] ?? "").trim());
    let duplicateWarnings = null;
    if (contactChanged && duplicateMode() !== "off") {
        const changed = Object.fromEntries(CONTACT_KEYS.map((key) => [key, fields[key] !== undefined && String(fields[key] ?? "").trim() !== String(opportunity[key] ?? "").trim() ? fields[key] : null]));
        const matches = await findDuplicateLeads({
            businessUnitId: opportunity.businessUnitId, phone: changed.customerPhone, email: changed.customerEmail,
            contactPhone: changed.contactPhone, contactEmail: changed.contactEmail, excludeId: opportunity.id,
        });
        if (matches.length) duplicateWarnings = matches;
    }
    if (fields.customerLegalName !== undefined && !fields.customerLegalName?.trim())
        throw httpError(400, "customerLegalName cannot be blank");
    // The optional checklist rows are merged, never replaced: sales and the
    // estimator both write into the same object and must not wipe each other.
    // Merged before the checklist is checked, which reads one of them (the
    // "Other" job requirement).
    if (fields.estimationInput !== undefined)
        fields.estimationInput = { ...(opportunity.estimationInput || {}), ...fields.estimationInput };
    // The source is only checked when the request changes it. Edits send just
    // the fields that changed, so a save that leaves the source alone must not
    // be refused for a referrer it did not mention — nor reset the commission
    // tier, nor fail on a source an integration set.
    if (["leadSource", "referrerId", "referrerName", "involvementTier"].some((key) => fields[key] !== undefined)) {
        fields.leadSource = fields.leadSource ?? opportunity.leadSource;
        if (fields.leadSource === "referrer") {
            // A new name without a new id is a different referrer, so the old
            // link goes; a new id without a name takes the referrer's own.
            const nameGiven = fields.referrerName !== undefined;
            const idGiven = fields.referrerId !== undefined;
            if (!idGiven) fields.referrerId = nameGiven ? null : opportunity.referrerId;
            if (!nameGiven && !idGiven) fields.referrerName = opportunity.referrerName;
            if (fields.involvementTier === undefined) fields.involvementTier = opportunity.involvementTier;
        }
        await normalizeSource(fields);
    }
    if (fields.campaignId !== undefined)
        fields.campaignId = await resolveCampaignId(fields.campaignId, opportunity.businessUnitId, opportunity.campaignId);
    if (fields.qualification === "qualified" && opportunity.qualification !== "qualified")
        await assertCanQualify({ ...opportunity.get({ plain: true }), ...fields });
    assertQualificationConsistent(fields);
    if (fields.estimatorId !== undefined)
        fields.estimatorId = await assertUserExists(fields.estimatorId, "estimator");
    if (fields.salespersonId !== undefined)
        fields.salespersonId = await assertUserExists(fields.salespersonId, "salesperson");
    if (fields.requiredApprovals !== undefined)
        assertApprovalKeys(fields.requiredApprovals, await BusinessUnit.findByPk(opportunity.businessUnitId), opportunity);
    if (payload.lifecycle !== undefined) fields.lifecycle = payload.lifecycle; // model validates the value
    const lifecycleWas = opportunity.lifecycle;
    // From construction on, a job is closed by finishing its checklist (closeoutService).
    if (fields.lifecycle === "Closed" && lifecycleWas !== "Closed" && opportunity.stage >= CONSTRUCTION_STAGE)
        throw httpError(400, "Finish the job from its Close stage: its checklist has to be complete");
    // Reopened: it is no longer finished.
    if (lifecycleWas === "Closed" && fields.lifecycle === "Active") Object.assign(fields, { closedAt: null, closureChecklistComplete: false });

    // A lead edited after it was handed over leaves a mark the estimator's
    // screen picks up (cleared by estimation/acknowledge-lead-change).
    const handedOver = Number(opportunity.stage) > 1 || Boolean(opportunity.estimatorId);
    const touchesLead = Object.keys(fields).some((field) => field !== "lifecycle");
    if (handedOver && touchesLead) fields.leadEditedAt = new Date();

    await opportunity.update(fields);

    if (fields.salespersonId !== undefined && Number(before.salespersonId || 0) !== Number(opportunity.salespersonId || 0))
        await recordAssignment(opportunity, { fromId: before.salespersonId, toId: opportunity.salespersonId, reason: payload.reassignReason ?? null }, actor, ctx);
    const changes = diff(before, opportunity.get({ plain: true }), Object.keys(fields).filter((key) => key !== "leadEditedAt" && key !== "salespersonId"));
    if (changes)
        await recordActivity({
            actor, ctx, businessUnitId: opportunity.businessUnitId, entityType: "lead", entityId: opportunity.id, entityLabel: opportunity.number,
            action: changes.lifecycle ? `lifecycle_${String(opportunity.lifecycle).toLowerCase()}` : "updated", changes,
            ...(duplicateWarnings ? { meta: { duplicateOf: duplicateWarnings.map((d) => d.number) } } : {}),
        });

    // Closing a record (won, lost, or closed out) is news for everyone working
    // on it — a field edit is not.
    if (fields.lifecycle && fields.lifecycle !== lifecycleWas && fields.lifecycle !== "Active")
        await notify({
            event: "lifecycle.changed",
            title: `${opportunity.number} marked ${fields.lifecycle.toLowerCase()}`,
            body: `${customerLabel(opportunity)} — ${lifecycleWas.toLowerCase()} → ${fields.lifecycle.toLowerCase()}${actor?.name ? ` by ${actor.name}` : ""}.`,
            userIds: assignedUserIds(opportunity),
            opportunity,
            actor,
        });

    // A job lost or closed out lets go of the stock held for it (Inventory).
    if (fields.lifecycle && fields.lifecycle !== lifecycleWas && ["Lost", "Closed"].includes(fields.lifecycle)) {
        const { releaseJobReservations } = await import("../../inventory/service/stockService.js");
        await releaseJobReservations(opportunity.id).catch(() => {});
    }
    // A lost job also lets go of the crew days booked for it (Crew availability).
    if (fields.lifecycle === "Lost" && lifecycleWas !== "Lost") {
        const { releaseJobBookings } = await import("../../crew/service/crewService.js");
        await releaseJobBookings(opportunity.id).catch((err) => logger.error(`Releasing crew days for lost job ${opportunity.id} failed: ${err.message}`));
    }

    const updated = await getOpportunity(opportunity.id);
    if (duplicateWarnings) updated.duplicateWarnings = duplicateWarnings;
    return updated;
};

// Move to the next stage the unit runs (disabled stages are skipped, never
// renumbered) and restart the SLA clock from the unit's slaDays config.
// Stage gates live here — leaving lead capture needs a potential (qualified)
// lead with an estimator.
export const advanceStage = async (id, actor, message = {}) => {
    const opportunity = await Opportunity.findByPk(parseId(id, "opportunity id"));
    if (!opportunity) throw httpError(404, "Opportunity not found");
    if (opportunity.lifecycle !== "Active")
        throw httpError(400, "Only active records can advance");
    if (opportunity.stage >= LAST_STAGE) throw httpError(400, "Already at the final stage");

    // Leaving approvals is Send to Procurement: its own who-may (the unit's
    // send roles, else approvals.update), its own gate — every approval that
    // applies complete, not on hold, no review outstanding, conditions
    // reviewed ({ conditionsReviewed }) — and procurement is told. See
    // approvalsService.sendToProcurement.
    if (opportunity.stage === APPROVALS_STAGE) return sendToProcurement(opportunity, actor, { conditionsReviewed: message.conditionsReviewed === true });

    // Leaving a stage belongs to the department that owns it, so the check is
    // against the record's current stage rather than one blanket permission —
    // see stageAccess.js. The route lets through anyone holding any of the
    // stage permissions; this is where the right one is demanded.
    const required = advancePermissionFor(opportunity.stage);
    if (!(await userHasPermission(actor, required)))
        throw httpError(403, `Moving a record out of ${STAGE_LABELS[opportunity.stage] ?? `stage ${opportunity.stage}`} needs ${required}`);
    if (opportunity.stage === 1) {
        if (opportunity.qualification !== "qualified")
            throw httpError(400, "Lead must be marked a potential client to progress");
        if (!opportunity.estimatorId)
            throw httpError(400, "Assign an estimator before leaving lead capture");
    }
    // Leaving estimation needs no client input outstanding, the pre-site
    // inspection's findings approved when one was needed, and a quote with at
    // least one priced item.
    if (opportunity.stage === 2) {
        if (!isEstimationReady(opportunity))
            throw httpError(400, "Answer the client-input question before leaving estimation");
        const inspection = await preSiteInspectionBlocker(opportunity);
        if (inspection) throw httpError(400, inspection);
        // What goes to proposal is either the manual quote or a final AI
        // (Solar + BESS) proposal — saved as a quote version when it was marked
        // final (energyProposalService). Handing over a proposal version, or a
        // job that has one, needs nothing from the manual quote.
        const proposalVersion = await db.QuoteVersion.findOne({
            where: {
                opportunityId: opportunity.id,
                // A final proposal, or a quote PDF the estimator uploaded.
                [Op.or]: [{ energyProposalId: { [Op.ne]: null } }, { "snapshot.kind": "uploaded_quote" }],
                ...(message.quoteVersionId ? { id: parseId(message.quoteVersionId, "quoteVersionId") } : {}),
            },
            attributes: ["id"],
        });
        if (!proposalVersion) {
            if (!(await quoteHasItems(opportunity.id)))
                throw httpError(400, "Add at least one item to the quote (or mark a Solar + BESS proposal final) before leaving estimation");
            // The proposal stage sends a generated version to the customer, so the
            // quote has to be generated — locked to a version, no draft open on it
            // — before the job gets there.
            if (!(await quoteIsGenerated(opportunity.id)))
                throw httpError(400, "Generate the quote before sending it to proposal");
        }
    }

    // Leaving the proposal stage needs the customer's yes — through their
    // link, or recorded by sales after a call (see proposalService).
    if (opportunity.stage === 3) {
        const accepted = await db.Proposal.count({ where: { opportunityId: opportunity.id, status: "accepted" } });
        if (!accepted) throw httpError(400, "The customer has not accepted a proposal yet");
    }

    // Leaving procurement needs the purchase order released (CL-13); leaving
    // construction needs every construction task done. The Green Deal job id
    // (CL-10) is optional and does not hold the job back.
    if (opportunity.stage === PROCUREMENT_STAGE) {
        const blocker = await procurementBlocker(opportunity);
        if (blocker) throw httpError(400, blocker);
    }
    if (opportunity.stage === CONSTRUCTION_STAGE) {
        const blocker = await constructionBlocker(opportunity);
        if (blocker) throw httpError(400, blocker);
    }

    const from = opportunity.stage;
    const moved = await moveToNextStage(opportunity, actor, message);
    // A job sent back for a re-quote returns to proposal through here (the
    // hand-over step, or a plain move): that completes the round. The
    // hand-over names the revised version and the estimator's note in
    // message.requote; a plain move takes the newest version.
    if (from === 2 && (await completeOpenRequote(opportunity, actor, message.requote ?? {}))) return getOpportunity(opportunity.id);
    return moved;
};

/**
 * The move itself, with no permission check or gate: the next stage the unit
 * runs, a fresh SLA clock and a notification. advanceStage calls it for a
 * person; proposalService calls it when a customer accepts through their
 * link, where there is no signed-in user (actor null, byline passed instead).
 * A hand-over with more to say (estimation sending its quote to proposal)
 * passes its own event, title and body for the notification.
 */
export const moveToNextStage = async (opportunity, actor = null, { byline = null, event = null, title = null, body = null } = {}) => {
    const unit = await BusinessUnit.findByPk(opportunity.businessUnitId);
    const enabled = (Array.isArray(unit?.enabledStages) ? unit.enabledStages : []).map(Number);
    let next = opportunity.stage + 1;
    // Retired stages are skipped for every unit, whatever its config says.
    while (next <= LAST_STAGE && (RETIRED_STAGES.includes(next) || (enabled.length && !enabled.includes(next)))) next += 1;
    if (next > LAST_STAGE) throw httpError(400, "No further stage is enabled for this business unit");

    const slaDays = Number(unit?.slaDays?.[next] ?? 0);
    const now = new Date();
    const from = opportunity.stage;
    await opportunity.update({
        stage: next,
        slaStartedAt: now,
        slaDueAt: slaDays ? new Date(now.getTime() + slaDays * 86400000) : null,
    });

    await notify({
        event: event || "stage.advanced",
        title: title || `${opportunity.number} moved to stage ${next}`,
        body: body || `${customerLabel(opportunity)} — stage ${from} → ${next}${actor?.name ? `, moved by ${actor.name}` : byline ? `, ${byline}` : ""}.`,
        userIds: assignedUserIds(opportunity),
        opportunity,
        actor,
    });

    // Arriving at approvals sets up the approvals the job needs and tells the
    // coordinators (and finance) what there is to lodge.
    if (next === APPROVALS_STAGE) await enterApprovals(opportunity, actor);
    // Arriving at procurement seeds the BOQ from the accepted quote and tells
    // the coordinators there is one to verify.
    if (next === PROCUREMENT_STAGE) await enterProcurement(opportunity, actor);

    return getOpportunity(opportunity.id);
};

// Only records still at the lead stage can be removed; anything further has
// downstream history (estimates, approvals) that must not vanish.
export const deleteLead = async (id, actor) => {
    const opportunity = await Opportunity.findByPk(parseId(id, "opportunity id"));
    if (!opportunity) throw httpError(404, "Opportunity not found");
    if (opportunity.stage > 1)
        throw httpError(400, "Only records still at the lead stage can be deleted");
    await opportunity.destroy(); // paranoid — soft delete
};
