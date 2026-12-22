// Google Ads → marketing campaigns. For each Google Ads connection signed in
// to Google (modules/lead/service/googleAdsAuthService):
//
//  - every campaign in the account that is not removed gets a brief: an
//    existing one linked to it (platform google_ads + its campaign id), or a
//    new draft named after it. A campaign running in Google Ads without an
//    approved brief therefore shows up on the Marketing page, flagged, rather
//    than spending unseen;
//  - its delivery per day (cost, impressions, clicks, conversions) is written
//    to campaign_daily_metrics — re-synced days are overwritten, since Google
//    settles a day's figures over the next few — and the brief's totals
//    (actualSpend, …) are summed from them;
//  - leads already converted from its ads are attributed to the brief.
//
// Run from Marketing → Google Ads → Sync now, and on the Google Ads poll
// (leadSyncWatcher): 30 days back the first time, 7 days after that.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { assertUnitAccess } from "../../../utils/unitScope.js";
import logger from "../../../utils/logger.js";
import { fromMicros, gaqlDate, googleAuthOf, search } from "../../lead/service/googleAdsApi.js";
import { syncConnection } from "../../lead/service/integrationConnectionService.js";
import { attributeConvertedLeads } from "./campaignAttribution.js";

const { Campaign, CampaignDailyMetric, IntegrationConnection, sequelize } = db;

const httpError = (status, message) => Object.assign(new Error(message), { status });

const FIRST_SYNC_DAYS = 30;
const LATER_SYNC_DAYS = 7;
const MAX_DAYS = 365;

// advertising_channel_type → the brief's channel.
const CHANNELS = {
    SEARCH: "Google Search",
    DISPLAY: "Google Display",
    SHOPPING: "Google Shopping",
    VIDEO: "YouTube",
    PERFORMANCE_MAX: "Performance Max",
    DEMAND_GEN: "Demand Gen",
    DISCOVERY: "Demand Gen",
    LOCAL: "Google Local",
    LOCAL_SERVICES: "Local Services",
    SMART: "Smart campaign",
    MULTI_CHANNEL: "Google App",
};

const sumTotals = async (campaignIds) => {
    if (!campaignIds.length) return;
    const rows = await CampaignDailyMetric.findAll({
        where: { campaignId: { [Op.in]: campaignIds } },
        attributes: [
            "campaignId",
            [sequelize.fn("SUM", sequelize.col("cost")), "cost"],
            [sequelize.fn("SUM", sequelize.col("impressions")), "impressions"],
            [sequelize.fn("SUM", sequelize.col("clicks")), "clicks"],
            [sequelize.fn("SUM", sequelize.col("conversions")), "conversions"],
        ],
        group: ["campaignId"],
        raw: true,
    });
    const now = new Date();
    for (const row of rows)
        await Campaign.update(
            {
                actualSpend: Number(row.cost) || 0,
                impressions: Number(row.impressions) || 0,
                clicks: Number(row.clicks) || 0,
                conversions: Number(row.conversions) || 0,
                metricsSyncedAt: now,
            },
            { where: { id: row.campaignId } }
        );
    // Linked campaigns with no delivery in any synced day: synced, with nothing spent.
    await Campaign.update({ metricsSyncedAt: now }, { where: { id: { [Op.in]: campaignIds }, metricsSyncedAt: null } });
};

/**
 * One connection: campaigns, the last `days` of delivery, totals and lead
 * attribution → { campaigns, created, days, rows, currencyCode }.
 */
export const syncGoogleAdsCampaigns = async (connection, { days = null } = {}) => {
    const auth = googleAuthOf(connection);
    if (!auth.refreshToken) throw httpError(409, `${connection.name} is not signed in to Google`);
    const span = Math.min(MAX_DAYS, Math.max(1, Number(days) || (connection.config?.metricsSyncedAt ? LATER_SYNC_DAYS : FIRST_SYNC_DAYS)));
    const end = new Date();
    const start = new Date(end.getTime() - (span - 1) * 86400000);

    let googleCampaigns;
    let deliveryRows;
    try {
        googleCampaigns = await search({
            ...auth,
            query:
                "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type " +
                "FROM campaign WHERE campaign.status != 'REMOVED'",
        });
        deliveryRows = await search({
            ...auth,
            query:
                "SELECT campaign.id, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions " +
                `FROM campaign WHERE segments.date BETWEEN '${gaqlDate(start)}' AND '${gaqlDate(end)}'`,
        });
    } catch (err) {
        await connection.update({ lastError: err.message, lastErrorAt: new Date() });
        throw httpError(err.status === 401 ? 409 : err.status ?? 502, err.message);
    }

    // Briefs linked to this account's campaigns, made for the ones without.
    const existing = await Campaign.findAll({ where: { businessUnitId: connection.businessUnitId, platform: "google_ads" } });
    const byExternalId = new Map(existing.filter((row) => row.externalCampaignId).map((row) => [row.externalCampaignId, row]));
    let created = 0;
    for (const row of googleCampaigns) {
        const google = row.campaign ?? {};
        const externalId = String(google.id ?? "");
        if (!externalId) continue;
        const campaign = byExternalId.get(externalId);
        if (campaign) {
            await campaign.update({ externalStatus: google.status ?? null, connectionId: campaign.connectionId ?? connection.id });
            continue;
        }
        const brief = await Campaign.create({
            businessUnitId: connection.businessUnitId,
            name: String(google.name || `Google Ads campaign ${externalId}`).slice(0, 255),
            channel: CHANNELS[google.advertisingChannelType] ?? "Google Ads",
            objective: null,
            brief: "Found in Google Ads by the sync — fill in the brief and send it for approval.",
            status: "draft",
            platform: "google_ads",
            connectionId: connection.id,
            externalCampaignId: externalId,
            externalStatus: google.status ?? null,
        });
        byExternalId.set(externalId, brief);
        created += 1;
    }

    // Delivery per day, for every linked brief (a campaign removed since still has its history).
    const days_ = [];
    for (const row of deliveryRows) {
        const campaign = byExternalId.get(String(row.campaign?.id ?? ""));
        const date = row.segments?.date;
        if (!campaign || !date) continue;
        days_.push({
            campaignId: campaign.id,
            date,
            cost: fromMicros(row.metrics?.costMicros),
            impressions: Number(row.metrics?.impressions ?? 0) || 0,
            clicks: Number(row.metrics?.clicks ?? 0) || 0,
            conversions: Math.round((Number(row.metrics?.conversions ?? 0) || 0) * 100) / 100,
        });
    }
    if (days_.length)
        await CampaignDailyMetric.bulkCreate(days_, {
            conflictAttributes: ["campaignId", "date"],
            updateOnDuplicate: ["cost", "impressions", "clicks", "conversions", "updatedAt"],
        });

    const linked = [...byExternalId.values()].filter((campaign) => !campaign.connectionId || campaign.connectionId === connection.id);
    await sumTotals(linked.map((campaign) => campaign.id));
    let attributed = 0;
    for (const campaign of linked) attributed += await attributeConvertedLeads(campaign);

    await connection.update({
        config: { ...(connection.config ?? {}), metricsSyncedAt: new Date().toISOString() },
        lastError: null,
        lastErrorAt: null,
    });
    const summary = { campaigns: googleCampaigns.length, created, days: span, rows: days_.length, attributed, currencyCode: connection.config?.currencyCode ?? null };
    logger.info(`Google Ads sync, connection ${connection.id}: ${summary.campaigns} campaign(s), ${created} new brief(s), ${summary.rows} day row(s) over ${span} day(s)`);
    return summary;
};

/**
 * Marketing → Google Ads → Sync now: every signed-in Google Ads connection of
 * the unit — its campaigns and spend, and its lead form submissions into the
 * lead inbox. { businessUnitId, days? } → { connections: [{ id, name, campaigns?, leads?, error? }] }.
 * One connection failing does not stop the others; its error is reported.
 */
export const syncGoogleAdsForUnit = async (body = {}, actor) => {
    const businessUnitId = parseId(body.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const connections = (
        await IntegrationConnection.findAll({ where: { businessUnitId, platform: "google_ads", isActive: true }, order: [["id", "ASC"]] })
    ).filter((connection) => connection.credentials?.refreshToken);
    if (!connections.length) throw httpError(409, "No Google Ads connection of this unit is signed in to Google — sign in first");
    const results = [];
    for (const connection of connections) {
        const result = { id: connection.id, name: connection.name, campaigns: null, leads: null, error: null };
        try {
            result.campaigns = await syncGoogleAdsCampaigns(connection, { days: body.days });
        } catch (err) {
            result.error = err.message;
        }
        try {
            result.leads = await syncConnection(connection);
        } catch (err) {
            result.error = result.error ? `${result.error} · Leads: ${err.message}` : `Leads: ${err.message}`;
        }
        results.push(result);
    }
    return { connections: results };
};
