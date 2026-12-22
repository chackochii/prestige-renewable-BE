// A crew booked on a day for a job (crew & dates locked). A job can book several crews, and a free day
// can be shared: one job in the morning, another in the afternoon. The crew's own calendar (crew_days)
// says when it is free; these rows say what that time is already given to.
export const BOOKING_PARTS = ["full", "first", "second"];

export default (sequelize, DataTypes) => {
    const CrewBooking = sequelize.define(
        "CrewBooking",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            crewId: { type: DataTypes.INTEGER, allowNull: false },
            opportunityId: { type: DataTypes.INTEGER, allowNull: false },
            day: { type: DataTypes.DATEONLY, allowNull: false },
            part: { type: DataTypes.STRING(12), allowNull: false, validate: { isIn: [BOOKING_PARTS] } },
            updatedById: { type: DataTypes.INTEGER, allowNull: true },
        },
        { tableName: "crew_bookings" }
    );

    CrewBooking.associate = (db) => {
        CrewBooking.belongsTo(db.Crew, { foreignKey: "crewId", as: "crew" });
        CrewBooking.belongsTo(db.Opportunity, { foreignKey: "opportunityId", as: "job" });
    };

    return CrewBooking;
};
