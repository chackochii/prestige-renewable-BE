// A job's construction record: the tasks (crew, customer slots, pre-start, site
// photos, extras, warranty…), contractors, install window and variations, kept
// as one JSON document with a version. The crew's booked days are not in it:
// they are crew_bookings rows held for the job (see constructionService).
export default (sequelize, DataTypes) => {
    const ConstructionJob = sequelize.define(
        "ConstructionJob",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            opportunityId: { type: DataTypes.INTEGER, allowNull: false, unique: true },
            businessUnitId: { type: DataTypes.INTEGER, allowNull: false },
            record: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
            version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
            updatedById: { type: DataTypes.INTEGER, allowNull: true },
        },
        { tableName: "construction_jobs" }
    );

    ConstructionJob.associate = (db) => {
        ConstructionJob.belongsTo(db.Opportunity, { foreignKey: "opportunityId", as: "opportunity" });
    };

    return ConstructionJob;
};
