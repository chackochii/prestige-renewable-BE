"use strict";

// Crews (Control Centre → Crews): a business unit's installation teams, kept
// on the server instead of in each browser. Two kinds: "internal" (the unit's
// own installers, scheduled first) and "external" (contractor teams used when
// no internal crew is free). A crew's name is unique within its unit.

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.createTable("crews", {
            id: { type: Sequelize.INTEGER, primaryKey: true, allowNull: false, autoIncrement: true },
            business_unit_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: "business_units", key: "id" }, onDelete: "CASCADE", onUpdate: "CASCADE" },
            name: { type: Sequelize.STRING(120), allowNull: false },
            type: { type: Sequelize.STRING(10), allowNull: false, defaultValue: "internal" },
            lead_name: { type: Sequelize.STRING(120) },
            members: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 1 },
            email: { type: Sequelize.STRING(200) },
            whatsapp: { type: Sequelize.STRING(40) },
            notes: { type: Sequelize.STRING(500) },
            is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
        });
        await queryInterface.sequelize.query("CREATE UNIQUE INDEX crews_unit_name_uq ON crews (business_unit_id, lower(name))");
        await queryInterface.addIndex("crews", ["business_unit_id", "type"], { name: "crews_unit_type_idx" });
    },
    async down(queryInterface) {
        await queryInterface.dropTable("crews");
    },
};
