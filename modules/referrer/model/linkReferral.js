// A person named through the shared referral link (/refer), with who named
// them. See migrations/20270102000001-link-referrals.cjs.
import { REFERRAL_STATUSES } from "../referralLink.js";

export default (sequelize, DataTypes) => {
    const LinkReferral = sequelize.define(
        "LinkReferral",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            businessUnitId: { type: DataTypes.INTEGER, allowNull: false },
            referrerName: { type: DataTypes.STRING(100), allowNull: false },
            referrerPhone: { type: DataTypes.STRING(30), allowNull: false },
            referrerEmail: { type: DataTypes.STRING(254), allowNull: true },
            referrerIsCustomer: { type: DataTypes.BOOLEAN, allowNull: true },
            name: { type: DataTypes.STRING(120), allowNull: false },
            phone: { type: DataTypes.STRING(30), allowNull: true },
            email: { type: DataTypes.STRING(254), allowNull: true },
            note: { type: DataTypes.STRING(300), allowNull: true },
            status: {
                type: DataTypes.STRING(20),
                allowNull: false,
                defaultValue: "new",
                validate: { isIn: [REFERRAL_STATUSES] },
            },
            statusAt: { type: DataTypes.DATE, allowNull: true },
            statusById: { type: DataTypes.INTEGER, allowNull: true },
            statusBy: { type: DataTypes.STRING(120), allowNull: true },
            leadOpportunityId: { type: DataTypes.INTEGER, allowNull: true },
        },
        { tableName: "link_referrals" }
    );

    LinkReferral.associate = (db) => {
        LinkReferral.belongsTo(db.BusinessUnit, { foreignKey: "businessUnitId", as: "businessUnit" });
        LinkReferral.belongsTo(db.Opportunity, { foreignKey: "leadOpportunityId", as: "lead" });
    };

    return LinkReferral;
};
