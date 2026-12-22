// One day on a crew's calendar, as the crew marked it: full / first / second = FREE (all day, the morning,
// the afternoon), leave / unavailable = away. No row = nothing said, the crew is not offered that day.
// What a free day is booked for is in crew_bookings.
export const CREW_DAY_STATES = ["full", "first", "second", "leave", "unavailable"];

export default (sequelize, DataTypes) => {
    const CrewDay = sequelize.define(
        "CrewDay",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            crewId: { type: DataTypes.INTEGER, allowNull: false },
            day: { type: DataTypes.DATEONLY, allowNull: false },
            state: { type: DataTypes.STRING(12), allowNull: false, validate: { isIn: [CREW_DAY_STATES] } },
            updatedById: { type: DataTypes.INTEGER, allowNull: true },
        },
        { tableName: "crew_days" }
    );

    CrewDay.associate = (db) => {
        CrewDay.belongsTo(db.Crew, { foreignKey: "crewId", as: "crew" });
    };

    return CrewDay;
};
