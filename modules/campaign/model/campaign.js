// Marketing campaign briefs (modules/campaign/service/campaignService.js).
//
// A brief is a draft until it is sent for approval (submitted), then approved
// or rejected by someone holding marketing.approve; an approved campaign is
// closed when it ends. Only an approved campaign is offered as a lead's
// source. Opportunities attribute themselves via campaignId, so performance
// (leads, qualified, won, pipeline value) is one query away.
//
// A brief can name the ad platform campaign it runs as (platform +
// externalCampaignId): leads from that campaign's ads attribute themselves
// to it when converted, and a Google Ads one gets its spend day by day
// (campaign_daily_metrics) from the Google Ads sync.
export const CAMPAIGN_STATUSES = ["draft", "submitted", "approved", "rejected", "closed"];
/** manual = not linked to an ad platform; actualSpend is typed in. */
export const CAMPAIGN_PLATFORMS = ["manual", "google_ads", "meta_ads"];

export default (sequelize, DataTypes) => {
    const Campaign = sequelize.define(
        "Campaign",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            businessUnitId: { type: DataTypes.INTEGER, allowNull: false },
            name: { type: DataTypes.STRING, allowNull: false },
            channel: { type: DataTypes.STRING },
            audience: { type: DataTypes.STRING },
            objective: { type: DataTypes.STRING },
            brief: { type: DataTypes.TEXT },
            budget: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
            actualSpend: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
            status: {
                type: DataTypes.STRING(20),
                allowNull: false,
                defaultValue: "draft",
                validate: { isIn: [CAMPAIGN_STATUSES] },
            },
            platform: {
                type: DataTypes.STRING(20),
                allowNull: false,
                defaultValue: "manual",
                validate: { isIn: [CAMPAIGN_PLATFORMS] },
            },
            // The lead connection the platform campaign is read through (Google Ads sync).
            connectionId: { type: DataTypes.INTEGER, allowNull: true },
            // The platform's campaign id — what its leads carry as inbound_leads.campaign_id.
            externalCampaignId: { type: DataTypes.STRING(40), allowNull: true },
            // As the platform reports it: ENABLED, PAUSED, …
            externalStatus: { type: DataTypes.STRING(30), allowNull: true },
            ownerId: { type: DataTypes.INTEGER, allowNull: true },
            submittedById: { type: DataTypes.INTEGER, allowNull: true },
            submittedAt: { type: DataTypes.DATE },
            approverId: { type: DataTypes.INTEGER, allowNull: true }, // who approved — or rejected
            approvedAt: { type: DataTypes.DATE },
            rejectedAt: { type: DataTypes.DATE },
            rejectionReason: { type: DataTypes.TEXT },
            closedAt: { type: DataTypes.DATE },
            startDate: { type: DataTypes.DATEONLY },
            endDate: { type: DataTypes.DATEONLY },
            // Totals over campaign_daily_metrics (synced campaigns only).
            impressions: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
            clicks: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
            conversions: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
            metricsSyncedAt: { type: DataTypes.DATE },
        },
        { tableName: "campaigns" }
    );

    Campaign.associate = (db) => {
        Campaign.belongsTo(db.BusinessUnit, { foreignKey: "businessUnitId", as: "businessUnit" });
        Campaign.belongsTo(db.User, { foreignKey: "ownerId", as: "owner" });
        Campaign.belongsTo(db.User, { foreignKey: "submittedById", as: "submittedBy" });
        Campaign.belongsTo(db.User, { foreignKey: "approverId", as: "approver" });
        Campaign.belongsTo(db.IntegrationConnection, { foreignKey: "connectionId", as: "connection" });
        Campaign.hasMany(db.Opportunity, { foreignKey: "campaignId", as: "opportunities" });
        Campaign.hasMany(db.CampaignDailyMetric, { foreignKey: "campaignId", as: "dailyMetrics" });
    };

    return Campaign;
};
