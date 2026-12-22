// An installation crew of a business unit: its own installers ("internal") or a
// contractor team ("external"). Managed in the Control Centre; offered on the
// crew calendar and the construction tasks, internal crews first.
export const CREW_TYPES = ["internal", "external"];

export default (sequelize, DataTypes) => {
    const Crew = sequelize.define(
        "Crew",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            businessUnitId: { type: DataTypes.INTEGER, allowNull: false },
            name: { type: DataTypes.STRING(120), allowNull: false },
            type: { type: DataTypes.STRING(10), allowNull: false, defaultValue: "internal", validate: { isIn: [CREW_TYPES] } },
            leadName: { type: DataTypes.STRING(120) },
            members: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
            email: { type: DataTypes.STRING(200) },
            whatsapp: { type: DataTypes.STRING(40) },
            notes: { type: DataTypes.STRING(500) },
            isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        },
        { tableName: "crews" }
    );

    Crew.associate = (db) => {
        Crew.belongsTo(db.BusinessUnit, { foreignKey: "businessUnitId", as: "businessUnit" });
    };

    return Crew;
};
