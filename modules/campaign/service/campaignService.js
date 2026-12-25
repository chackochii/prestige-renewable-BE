// Marketing campaigns (Marketing page): briefs, their approval, and how each
// performs.
//
// Campaigns are not created by hand: the Google Ads sync (campaignSyncService)
// makes a draft for every campaign it finds in the account.
//
// Workflow: draft → submitted (sent for approval) → approved | rejected;
// a rejected brief is edited and sent again; an approved campaign is closed
// when it ends. The approver holds marketing.approve and is never the person
// who sent the brief (ADM excepted) — the same separation purchase orders
// keep. Only an approved campaign can be picked as a lead's source.
//
// Performance comes from the pipeline: leads = opportunities attributed to
// the campaign (campaignId); qualified = qualification "qualified"; won = at
// approvals or beyond, or won / closed — the Quotes page's "accepted"; won
// value = their accepted value; pipeline = the open ones' value. Spend is
// actualSpend: typed in for a manual campaign, summed from
// campaign_daily_metrics for a Google Ads one (campaignSyncService).
// Ad-platform leads still in the lead inbox are counted separately
// (platformLeads), so cost per lead can be read before sales converts them.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { pagingOf } from "../../../utils/pagination.js";
import { multiLine, oneLine } from "../../../utils/text.js";
import { assertUnitAccess, canAccessUnit } from "../../../utils/unitScope.js";
import { usersWithPermissionIn } from "../../../utils/permissionHolders.js";
import logger from "../../../utils/logger.js";
import { notify } from "../../notification/service/notificationService.js";
import { SUPER_ROLE_CODE } from "../../role/service/roleService.js";
import { CAMPAIGN_PLATFORMS, CAMPAIGN_STATUSES } from "../model/campaign.js";
import { attributeConvertedLeads } from "./campaignAttribution.js";

const { Campaign, CampaignDailyMetric, IntegrationConnection, Opportunity, User, sequelize } = db;

const httpError = (status, message, errors = null) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });

// Stage 5 (Approvals) is where an accepted proposal goes — see approvalsService.APPROVALS_STAGE.
const ACCEPTED = "(stage >= 5 OR lifecycle IN ('Won', 'Closed'))";

export const PLATFORM_LABELS = { manual: "Manual", google_ads: "Google Ads", meta_ads: "Meta Ads" };

const money = (value) => Math.round((Number(value) || 0) * 100) / 100;
const ratio = (top, bottom) => (Number(bottom) > 0 ? Math.round((Number(top) / Number(bottom)) * 10000) / 10000 : null);
/** "an approved", "a draft". */
const withArticle = (word) => `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;
const isSuperAdmin = (user) => Array.isArray(user?.roles) && user.roles.includes(SUPER_ROLE_CODE);

// ---- Performance ------------------------------------------------------------

const EMPTY_PERFORMANCE = { leads: 0, qualified: 0, won: 0, lost: 0, pipelineValue: 0, wonValue: 0 };

/** campaign ids → Map(id → { leads, qualified, won, lost, pipelineValue, wonValue }). One query. */
const pipelineFor = async (ids) => {
    if (!ids.length) return new Map();
    const rows = await Opportunity.findAll({
        where: { campaignId: { [Op.in]: ids } },
        attributes: [
            "campaignId",
            [sequelize.literal("COUNT(*)"), "leads"],
            [sequelize.literal("COUNT(*) FILTER (WHERE qualification = 'qualified')"), "qualified"],
            [sequelize.literal(`COUNT(*) FILTER (WHERE ${ACCEPTED} AND lifecycle <> 'Lost')`), "won"],
            [sequelize.literal("COUNT(*) FILTER (WHERE lifecycle = 'Lost')"), "lost"],
            [
                sequelize.literal(
                    `COALESCE(SUM(COALESCE(NULLIF(accepted_value, 0), estimated_value, 0)) FILTER (WHERE lifecycle = 'Active' AND NOT ${ACCEPTED}), 0)`
                ),
                "pipelineValue",
            ],
            [sequelize.literal(`COALESCE(SUM(accepted_value) FILTER (WHERE ${ACCEPTED} AND lifecycle <> 'Lost'), 0)`), "wonValue"],
        ],
        group: ["campaignId"],
        raw: true,
    });
    return new Map(
        rows.map((row) => [
            Number(row.campaignId),
            {
                leads: Number(row.leads) || 0,
                qualified: Number(row.qualified) || 0,
                won: Number(row.won) || 0,
                lost: Number(row.lost) || 0,
                pipelineValue: money(row.pipelineValue),
                wonValue: money(row.wonValue),
            },
        ])
    );
};

/** A unit's ad-platform leads by (platform, campaign id) → Map("platform:id" → { total, pending, rejected }). */
const platformLeadsFor = async (businessUnitId) => {
    const [rows] = await sequelize.query(
        `SELECT source, campaign_id,
                COUNT(*) AS total,
                COUNT(*) FILTER (WHERE status = 'pending') AS pending,
                COUNT(*) FILTER (WHERE status = 'rejected') AS rejected
         FROM inbound_leads
         WHERE business_unit_id = :businessUnitId AND campaign_id IS NOT NULL
         GROUP BY source, campaign_id`,
        { replacements: { businessUnitId } }
    );
    return new Map(
        rows.map((row) => [
            `${row.source}:${row.campaign_id}`,
            { total: Number(row.total) || 0, pending: Number(row.pending) || 0, rejected: Number(row.rejected) || 0 },
        ])
    );
};

const userRef = (user) => (user ? { id: user.id, name: user.name } : null);

export const presentCampaign = (row, { pipeline = null, platformLeads = null } = {}) => {
    const plain = typeof row.get === "function" ? row.get({ plain: true }) : { ...row };
    const perf = pipeline ?? EMPTY_PERFORMANCE;
    const spend = money(plain.actualSpend);
    const budget = money(plain.budget);
    const fromPlatform = platformLeads ?? { total: 0, pending: 0, rejected: 0 };
    return {
        id: plain.id,
        businessUnitId: plain.businessUnitId,
        name: plain.name,
        channel: plain.channel ?? null,
        audience: plain.audience ?? null,
        objective: plain.objective ?? null,
        brief: plain.brief ?? null,
        budget,
        actualSpend: spend,
        status: plain.status,
        platform: plain.platform,
        platformLabel: PLATFORM_LABELS[plain.platform] ?? plain.platform,
        connectionId: plain.connectionId ?? null,
        connection: plain.connection ? { id: plain.connection.id, name: plain.connection.name } : null,
        externalCampaignId: plain.externalCampaignId ?? null,
        externalStatus: plain.externalStatus ?? null,
        startDate: plain.startDate ?? null,
        endDate: plain.endDate ?? null,
        owner: userRef(plain.owner),
        ownerId: plain.ownerId ?? null,
        submittedBy: userRef(plain.submittedBy),
        submittedAt: plain.submittedAt ?? null,
        approver: userRef(plain.approver),
        approvedAt: plain.approvedAt ?? null,
        rejectedAt: plain.rejectedAt ?? null,
        rejectionReason: plain.rejectionReason ?? null,
        closedAt: plain.closedAt ?? null,
        impressions: Number(plain.impressions) || 0,
        clicks: Number(plain.clicks) || 0,
        conversions: Number(plain.conversions) || 0,
        metricsSyncedAt: plain.metricsSyncedAt ?? null,
        // Running on the ad platform without an approved brief behind it.
        runningUnapproved: plain.externalStatus === "ENABLED" && !["approved", "closed"].includes(plain.status),
        performance: {
            ...perf,
            platformLeads: fromPlatform.total,
            platformLeadsPending: fromPlatform.pending,
            costPerLead: perf.leads ? money(spend / perf.leads) : null,
            costPerWon: perf.won ? money(spend / perf.won) : null,
            qualifiedRate: ratio(perf.qualified, perf.leads),
            winRate: ratio(perf.won, perf.leads),
            // (won value − spend) / spend: 1.5 = every dollar spent came back as $2.50 of accepted work.
            roi: spend > 0 ? ratio(perf.wonValue - spend, spend) : null,
            budgetUsed: ratio(spend, budget),
            ctr: ratio(plain.clicks, plain.impressions),
        },
        createdAt: plain.createdAt,
        updatedAt: plain.updatedAt,
    };
};

const PEOPLE = [
    { model: User, as: "owner", attributes: ["id", "name"] },
    { model: User, as: "submittedBy", attributes: ["id", "name"] },
    { model: User, as: "approver", attributes: ["id", "name"] },
    { model: IntegrationConnection, as: "connection", attributes: ["id", "name"] },
];

const presentMany = async (rows, businessUnitId) => {
    const pipeline = await pipelineFor(rows.map((row) => row.id));
    const platform = rows.some((row) => row.externalCampaignId) ? await platformLeadsFor(businessUnitId) : new Map();
    return rows.map((row) =>
        presentCampaign(row, {
            pipeline: pipeline.get(row.id),
            platformLeads: row.externalCampaignId ? platform.get(`${row.platform}:${row.externalCampaignId}`) : null,
        })
    );
};

const totalsOf = (items) => {
    const sum = (pick) => money(items.reduce((total, item) => total + (Number(pick(item)) || 0), 0));
    const spend = sum((c) => c.actualSpend);
    const leads = sum((c) => c.performance.leads);
    const won = sum((c) => c.performance.won);
    const wonValue = sum((c) => c.performance.wonValue);
    return {
        campaigns: items.length,
        budget: sum((c) => c.budget),
        spend,
        leads,
        platformLeads: sum((c) => c.performance.platformLeads),
        qualified: sum((c) => c.performance.qualified),
        won,
        wonValue,
        pipelineValue: sum((c) => c.performance.pipelineValue),
        costPerLead: leads ? money(spend / leads) : null,
        costPerWon: won ? money(spend / won) : null,
        roi: spend > 0 ? ratio(wonValue - spend, spend) : null,
    };
};

// ---- Reading ----------------------------------------------------------------

/**
 * ?businessUnitId= (required) &status= &platform= &search= &page= &pageSize=
 *   → { items: one page, total, page, pageSize, counts, unapproved, totals }.
 * Newest first. `status` narrows the rows; `counts` (per status, and `all`) and `totals` cover every campaign
 * matching the search and platform, whatever the status or page; `unapproved` names the live campaigns that
 * have no approved brief, for the warning above the list.
 */
export const listCampaigns = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const where = { businessUnitId };
    // The status picks the rows shown, but not the counts and totals, which cover every status.
    let status = null;
    if (query.status && query.status !== "all") {
        if (!CAMPAIGN_STATUSES.includes(String(query.status))) throw httpError(400, `status must be one of: ${CAMPAIGN_STATUSES.join(", ")}`);
        status = String(query.status);
    }
    if (query.platform) {
        if (!CAMPAIGN_PLATFORMS.includes(String(query.platform))) throw httpError(400, `platform must be one of: ${CAMPAIGN_PLATFORMS.join(", ")}`);
        where.platform = String(query.platform);
    }
    const term = oneLine(query.search, 100);
    if (term) {
        const like = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
        where[Op.or] = ["name", "channel", "audience", "objective"].map((field) => ({ [field]: { [Op.iLike]: like } }));
    }
    // The figures (the totals and the count under each status tab) cover every campaign matching the search
    // and platform, so they are worked out over all of them; only the rows come a page at a time.
    // A unit holds some hundreds of campaigns at most, not the thousands of leads they bring in.
    const rows = await Campaign.findAll({ where, include: PEOPLE, order: [["createdAt", "DESC"], ["id", "DESC"]] });
    const all = await presentMany(rows, businessUnitId);
    const counts = Object.fromEntries(CAMPAIGN_STATUSES.map((status) => [status, 0]));
    for (const item of all) counts[item.status] = (counts[item.status] ?? 0) + 1;
    counts.all = all.length;
    const unapproved = all.filter((item) => item.runningUnapproved).map((item) => ({ id: item.id, name: item.name }));

    const shown = status ? all.filter((item) => item.status === status) : all;
    const paging = pagingOf(query, { defaultSize: 12, maxSize: 100 });
    return {
        items: shown.slice(paging.offset, paging.offset + paging.limit),
        total: shown.length,
        page: paging.page,
        pageSize: paging.pageSize,
        counts,
        unapproved,
        totals: totalsOf(all),
    };
};

/** ?businessUnitId= → the approved campaigns, for the lead form's "Campaign" picker. */
export const campaignOptions = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const rows = await Campaign.findAll({
        where: { businessUnitId, status: "approved" },
        attributes: ["id", "name", "platform", "channel", "startDate", "endDate"],
        order: [["name", "ASC"]],
    });
    return rows.map((row) => ({
        id: row.id,
        name: row.name,
        platform: row.platform,
        platformLabel: PLATFORM_LABELS[row.platform] ?? row.platform,
        channel: row.channel ?? null,
        startDate: row.startDate ?? null,
        endDate: row.endDate ?? null,
    }));
};

const loadCampaign = async (id, actor, { include = [] } = {}) => {
    const campaign = await Campaign.findByPk(parseId(id, "campaign id"), { include });
    if (!campaign || !canAccessUnit(actor, campaign.businessUnitId)) throw httpError(404, "Campaign not found");
    return campaign;
};

/**
 * One campaign with its performance, the last 90 days of platform delivery
 * (daily: date, cost, impressions, clicks, conversions) and the 20 newest
 * leads attributed to it.
 */
export const getCampaign = async (id, actor) => {
    const campaign = await loadCampaign(id, actor, { include: PEOPLE });
    const [presented] = await presentMany([campaign], campaign.businessUnitId);
    const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
    const [daily, leads] = await Promise.all([
        CampaignDailyMetric.findAll({
            where: { campaignId: campaign.id, date: { [Op.gte]: since } },
            attributes: ["date", "cost", "impressions", "clicks", "conversions"],
            order: [["date", "ASC"]],
        }),
        Opportunity.findAll({
            where: { campaignId: campaign.id },
            attributes: ["id", "number", "customerLegalName", "stage", "lifecycle", "qualification", "estimatedValue", "acceptedValue", "leadSource", "createdAt"],
            order: [["createdAt", "DESC"]],
            limit: 20,
        }),
    ]);
    return {
        ...presented,
        daily: daily.map((row) => ({
            date: row.date,
            cost: money(row.cost),
            impressions: Number(row.impressions) || 0,
            clicks: Number(row.clicks) || 0,
            conversions: Number(row.conversions) || 0,
        })),
        leads: leads.map((row) => ({
            id: row.id,
            number: row.number,
            customerLegalName: row.customerLegalName,
            stage: row.stage,
            lifecycle: row.lifecycle,
            qualification: row.qualification,
            leadSource: row.leadSource,
            value: money(Number(row.acceptedValue) || Number(row.estimatedValue) || 0),
            createdAt: row.createdAt,
        })),
    };
};

// ---- Writing ----------------------------------------------------------------

const dateOnly = (value, field) => {
    if (value === null || value === "") return null;
    const text = String(value).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(text))) throw httpError(400, `${field} must be a date (YYYY-MM-DD)`);
    return text;
};

const amount = (value, field) => {
    if (value === null || value === "") return 0;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1e11) throw httpError(400, `${field} must be an amount of 0 or more`);
    return money(n);
};

// What each status lets change. A brief under review is frozen; an approved
// one keeps its brief and only takes spend, its end date and the link to the
// platform campaign it was set up as; a closed one only its final spend.
const EDITABLE = {
    draft: "all",
    rejected: "all",
    submitted: [],
    approved: ["actualSpend", "endDate", "platform", "externalCampaignId", "connectionId"],
    closed: ["actualSpend"],
};
const BRIEF_FIELDS = ["name", "channel", "audience", "objective", "brief", "budget", "startDate", "endDate", "platform", "externalCampaignId", "connectionId", "actualSpend"];

const cleanFields = (body = {}) => {
    const fields = {};
    if (body.name !== undefined) {
        fields.name = oneLine(body.name, 200);
        if (!fields.name) throw httpError(400, "name is required", [{ field: "name", message: "Give the campaign a name." }]);
    }
    for (const key of ["channel", "audience", "objective"]) if (body[key] !== undefined) fields[key] = oneLine(body[key], 255) || null;
    if (body.brief !== undefined) fields.brief = multiLine(body.brief, 10000) || null;
    if (body.budget !== undefined) fields.budget = amount(body.budget, "budget");
    if (body.actualSpend !== undefined) fields.actualSpend = amount(body.actualSpend, "actualSpend");
    if (body.startDate !== undefined) fields.startDate = dateOnly(body.startDate, "startDate");
    if (body.endDate !== undefined) fields.endDate = dateOnly(body.endDate, "endDate");
    if (body.platform !== undefined) {
        if (!CAMPAIGN_PLATFORMS.includes(String(body.platform))) throw httpError(400, `platform must be one of: ${CAMPAIGN_PLATFORMS.join(", ")}`);
        fields.platform = String(body.platform);
    }
    if (body.externalCampaignId !== undefined) {
        const id = oneLine(body.externalCampaignId, 40);
        if (id && !/^[0-9A-Za-z_-]{1,40}$/.test(id))
            throw httpError(400, "externalCampaignId is the platform's campaign id (digits for Google Ads and Meta)", [
                { field: "externalCampaignId", message: "Paste the campaign id from the ad platform." },
            ]);
        fields.externalCampaignId = id || null;
    }
    if (body.connectionId !== undefined) fields.connectionId = body.connectionId === null || body.connectionId === "" ? null : parseId(body.connectionId, "connection id");
    return fields;
};

// The whole brief after the change, checked as one: dates in order, a platform
// link only on a platform campaign, the connection of the right platform and
// unit, one brief per platform campaign, and a typed spend only where nothing
// syncs it.
const assertConsistent = async (next, { id = null } = {}) => {
    if (next.startDate && next.endDate && next.endDate < next.startDate)
        throw httpError(400, "The end date is before the start date", [{ field: "endDate", message: "End on or after the start date." }]);
    if (next.platform === "manual") {
        next.externalCampaignId = null;
        next.connectionId = null;
    }
    if (next.connectionId) {
        const connection = await IntegrationConnection.findByPk(next.connectionId, { attributes: ["id", "businessUnitId", "platform"] });
        if (!connection || connection.businessUnitId !== next.businessUnitId || connection.platform !== next.platform)
            throw httpError(400, "That connection is not this unit's connection for the campaign's platform");
    } else if (next.platform === "google_ads" && next.externalCampaignId) {
        // Read through the unit's Google Ads connection when none is named.
        const connection = await IntegrationConnection.findOne({
            where: { businessUnitId: next.businessUnitId, platform: "google_ads" },
            order: [["isActive", "DESC"], ["id", "ASC"]],
            attributes: ["id"],
        });
        next.connectionId = connection?.id ?? null;
    }
    if (next.externalCampaignId) {
        const clash = await Campaign.findOne({
            where: {
                businessUnitId: next.businessUnitId,
                platform: next.platform,
                externalCampaignId: next.externalCampaignId,
                ...(id ? { id: { [Op.ne]: id } } : {}),
            },
            attributes: ["id", "name"],
        });
        if (clash)
            throw httpError(409, `"${clash.name}" is already linked to that ${PLATFORM_LABELS[next.platform]} campaign`, [
                { field: "externalCampaignId", message: "Another brief already holds this campaign." },
            ]);
    }
};

/** A synced Google Ads campaign's spend comes from Google; typing it in would be overwritten. */
const spendIsSynced = (campaign) => campaign.platform === "google_ads" && Boolean(campaign.metricsSyncedAt);

/** Any brief field; what may change depends on the status (EDITABLE). */
export const updateCampaign = async (id, body = {}, actor) => {
    const campaign = await loadCampaign(id, actor);
    const fields = cleanFields(body);
    const allowed = EDITABLE[campaign.status];
    // A field sent back unchanged ("1000.00" from the database, 1000 from the form) is not a change.
    const same = (a, b) => String(a ?? "") === String(b ?? "") || (a !== null && b !== null && a !== "" && b !== "" && Number(a) === Number(b));
    const blocked = Object.keys(fields).filter((key) => allowed !== "all" && !allowed.includes(key) && !same(fields[key], campaign[key]));
    if (blocked.length)
        throw httpError(
            409,
            campaign.status === "submitted"
                ? "This brief is waiting for approval — it can be changed once it is approved or rejected"
                : `${withArticle(campaign.status).replace(/^a/, "A")} campaign cannot change ${blocked.join(", ")}`
        );
    if (fields.actualSpend !== undefined && Number(fields.actualSpend) !== Number(campaign.actualSpend) && spendIsSynced(campaign))
        throw httpError(409, "This campaign's spend comes from Google Ads — run a sync instead of typing it in");
    const next = { ...campaign.get({ plain: true }), ...fields };
    await assertConsistent(next, { id: campaign.id });
    const linkChanged = next.externalCampaignId !== campaign.externalCampaignId || next.platform !== campaign.platform;
    await campaign.update(Object.fromEntries(BRIEF_FIELDS.filter((key) => key in fields || key === "connectionId" || key === "externalCampaignId").map((key) => [key, next[key]])));
    if (linkChanged) await attributeConvertedLeads(campaign);
    return getCampaign(campaign.id, actor);
};

/** Drafts and rejected briefs with no leads attributed. Anything that ran stays, closed, for the record. */
export const deleteCampaign = async (id, actor) => {
    const campaign = await loadCampaign(id, actor);
    if (!["draft", "rejected"].includes(campaign.status))
        throw httpError(409, "Only a draft or rejected brief can be deleted — close an approved campaign instead");
    const leads = await Opportunity.count({ where: { campaignId: campaign.id } });
    if (leads) throw httpError(409, `${leads} lead(s) are attributed to this campaign — it cannot be deleted`);
    await campaign.destroy();
    logger.info(`Campaign ${campaign.id} "${campaign.name}" deleted by ${actor.name}`);
};

// ---- Workflow ---------------------------------------------------------------

const tell = async (notice) => {
    try {
        await notify(notice);
    } catch (err) {
        logger.warn(`Campaign notification "${notice.event}" failed — ${err.message}`);
    }
};

/** draft | rejected → submitted. The approvers (marketing.approve in the unit) are told. */
export const submitCampaign = async (id, actor) => {
    const campaign = await loadCampaign(id, actor);
    if (!["draft", "rejected"].includes(campaign.status)) throw httpError(409, `${withArticle(campaign.status).replace(/^a/, "A")} campaign cannot be sent for approval`);
    const missing = [];
    if (!campaign.objective) missing.push({ field: "objective", message: "Say what the campaign is for." });
    if (!(Number(campaign.budget) > 0)) missing.push({ field: "budget", message: "Set the budget being asked for." });
    if (!campaign.startDate) missing.push({ field: "startDate", message: "Set when it starts." });
    if (missing.length) throw httpError(400, "The brief is not complete enough to approve", missing);
    await campaign.update({ status: "submitted", submittedById: actor.id, submittedAt: new Date(), rejectedAt: null, rejectionReason: null, approverId: null, approvedAt: null });

    const approvers = (await usersWithPermissionIn(campaign.businessUnitId, "marketing.approve")).filter((user) => user.id !== actor.id);
    if (approvers.length)
        await tell({
            event: "marketing.campaign.submitted",
            title: `Campaign brief to approve: ${campaign.name}`,
            body: `${actor.name} asks for a budget of $${Number(campaign.budget).toLocaleString("en-AU")}${campaign.channel ? ` on ${campaign.channel}` : ""}. Open Marketing to approve or reject it.`,
            userIds: approvers.map((user) => user.id),
            businessUnitId: campaign.businessUnitId,
            dedupeKey: `campaign-submitted:${campaign.id}:${campaign.submittedAt.toISOString()}`,
            actor,
        });
    return getCampaign(campaign.id, actor);
};

// The person who sent the brief does not approve it (ADM excepted: it is the break-glass account).
const assertNotOwnBrief = (campaign, actor) => {
    if (isSuperAdmin(actor)) return;
    if (Number(campaign.submittedById) === Number(actor.id))
        throw httpError(403, "You sent this brief for approval — someone else with marketing approval has to decide it");
};

const tellOwner = async (campaign, actor, { approved }) => {
    const userIds = [...new Set([campaign.ownerId, campaign.submittedById].filter(Boolean))];
    if (!userIds.length) return;
    await tell({
        event: "marketing.campaign.decided",
        title: `Campaign ${approved ? "approved" : "rejected"}: ${campaign.name}`,
        body: approved
            ? `${actor.name} approved the brief — it can now be picked as a lead source.`
            : `${actor.name} rejected the brief: ${campaign.rejectionReason}`,
        userIds,
        businessUnitId: campaign.businessUnitId,
        actor,
    });
};

/** submitted → approved. { note? } is not kept — the decision and who made it are. */
export const approveCampaign = async (id, actor) => {
    const campaign = await loadCampaign(id, actor);
    if (campaign.status !== "submitted") throw httpError(409, "Only a brief waiting for approval can be approved");
    assertNotOwnBrief(campaign, actor);
    await campaign.update({ status: "approved", approverId: actor.id, approvedAt: new Date(), rejectedAt: null, rejectionReason: null });
    await tellOwner(campaign, actor, { approved: true });
    return getCampaign(campaign.id, actor);
};

/** submitted → rejected, { reason } required: the owner edits the brief and sends it again. */
export const rejectCampaign = async (id, body = {}, actor) => {
    const campaign = await loadCampaign(id, actor);
    if (campaign.status !== "submitted") throw httpError(409, "Only a brief waiting for approval can be rejected");
    assertNotOwnBrief(campaign, actor);
    const reason = multiLine(body.reason, 2000);
    if (!reason) throw httpError(400, "Say why the brief is rejected", [{ field: "reason", message: "The owner needs to know what to change." }]);
    await campaign.update({ status: "rejected", approverId: actor.id, rejectedAt: new Date(), rejectionReason: reason });
    await tellOwner(campaign, actor, { approved: false });
    return getCampaign(campaign.id, actor);
};

/** approved → closed: no longer offered as a lead source; its leads and figures stay. */
export const closeCampaign = async (id, actor) => {
    const campaign = await loadCampaign(id, actor);
    if (campaign.status !== "approved") throw httpError(409, "Only an approved campaign can be closed");
    await campaign.update({ status: "closed", closedAt: new Date(), endDate: campaign.endDate ?? new Date().toISOString().slice(0, 10) });
    return getCampaign(campaign.id, actor);
};

/** closed → approved, for a campaign closed too early. */
export const reopenCampaign = async (id, actor) => {
    const campaign = await loadCampaign(id, actor);
    if (campaign.status !== "closed") throw httpError(409, "Only a closed campaign can be reopened");
    await campaign.update({ status: "approved", closedAt: null });
    return getCampaign(campaign.id, actor);
};
