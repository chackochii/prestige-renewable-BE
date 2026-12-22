// One day of an ad platform campaign's delivery (Google Ads today), written by
// modules/campaign/service/campaignSyncService.js. Cost is in the ad
// account's currency. Unique per campaign per day: a re-sync overwrites the
// day, as the platform's figures settle over the following days.
export default (sequelize, DataTypes) => {
    const CampaignDailyMetric = sequelize.define(
        "CampaignDailyMetric",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            campaignId: { type: DataTypes.INTEGER, allowNull: false },
            date: { type: DataTypes.DATEONLY, allowNull: false },
            impressions: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
            clicks: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
            cost: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
            conversions: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
        },
        {
            tableName: "campaign_daily_metrics",
            indexes: [{ unique: true, fields: ["campaign_id", "date"], name: "campaign_daily_metrics_day_uq" }],
        }
    );

    CampaignDailyMetric.associate = (db) => {
        CampaignDailyMetric.belongsTo(db.Campaign, { foreignKey: "campaignId", as: "campaign" });
    };

    return CampaignDailyMetric;
};
