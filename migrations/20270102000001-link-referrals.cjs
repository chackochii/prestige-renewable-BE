"use strict";

// Referrals sent in through the shared referral link (/refer): one row per
// person named, with who named them as they typed it. Staff match the
// referrer to a client by hand, follow each person up (status), and turn the
// good ones into leads (lead_opportunity_id).
//
// The people clients name on the Close-stage feedback form stay on the job's
// construction record; their follow-up is kept there too (record.feedback.
// response.referrals[i].followUp), so both kinds show in one list.
//
// up:   creates link_referrals.
// down: drops it.

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.createTable("link_referrals", {
            id: { type: Sequelize.INTEGER, primaryKey: true, allowNull: false, autoIncrement: true },
            business_unit_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: "business_units", key: "id" }, onDelete: "CASCADE", onUpdate: "CASCADE" },
            // Who did the referring, as they typed it.
            referrer_name: { type: Sequelize.STRING(100), allowNull: false },
            referrer_phone: { type: Sequelize.STRING(30), allowNull: false },
            referrer_email: { type: Sequelize.STRING(254), allowNull: true },
            referrer_is_customer: { type: Sequelize.BOOLEAN, allowNull: true }, // null: they did not say
            // The person referred.
            name: { type: Sequelize.STRING(120), allowNull: false },
            phone: { type: Sequelize.STRING(30), allowNull: true },
            email: { type: Sequelize.STRING(254), allowNull: true },
            note: { type: Sequelize.STRING(300), allowNull: true },
            // Follow-up: new | contacted | lead | not_interested.
            status: { type: Sequelize.STRING(20), allowNull: false, defaultValue: "new" },
            status_at: { type: Sequelize.DATE, allowNull: true },
            status_by_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: "users", key: "id" }, onDelete: "SET NULL", onUpdate: "CASCADE" },
            status_by: { type: Sequelize.STRING(120), allowNull: true }, // the name, as it was
            lead_opportunity_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: "opportunities", key: "id" }, onDelete: "SET NULL", onUpdate: "CASCADE" },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
        });
        await queryInterface.addIndex("link_referrals", ["business_unit_id", "created_at"], { name: "link_referrals_unit_created_idx" });
    },

    async down(queryInterface) {
        await queryInterface.dropTable("link_referrals");
    },
};
