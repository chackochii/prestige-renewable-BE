// One day on a crew's calendar that is not simply free. No row = free.
export const CREW_DAY_STATES = ["full", "first", "second", "leave", "unavailable"];

export default (sequelize, DataTypes) => {
    const CrewDay = sequelize.define(
        "CrewDay",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            crewId: { type: DataTypes.INTEGER, allowNull: false },
            day: { type: DataTypes.DATEONLY, allowNull: false },
            state: { type: DataTypes.STRING(12), allowNull: false, validate: { isIn: [CREW_DAY_STATES] } },
            // The job this day is booked for (crew & dates locked); null for a day set by hand.
            opportunityId: { type: DataTypes.INTEGER, allowNull: true },
            updatedById: { type: DataTypes.INTEGER, allowNull: true },
        },
        { tableName: "crew_days" }
    );

    CrewDay.associate = (db) => {
        CrewDay.belongsTo(db.Crew, { foreignKey: "crewId", as: "crew" });
        CrewDay.belongsTo(db.Opportunity, { foreignKey: "opportunityId", as: "job" });
    };

    return CrewDay;
};
