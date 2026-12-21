"use strict";

// The "Financials" page is now "Invoicing": invoicing moved out of the pipeline
// to this sidebar page, so the page is also switched on for every business unit
// (it was off while it was a placeholder). Its code (billing), path (/billing)
// and permissions stay as they are.

const PAGE = "(SELECT id FROM app_pages WHERE code = 'billing')";

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query("UPDATE app_pages SET label = 'Invoicing', updated_at = NOW() WHERE code = 'billing' AND label = 'Financials'");
        await queryInterface.sequelize.query(`UPDATE business_unit_pages SET enabled = TRUE WHERE page_id = ${PAGE}`);
    },
    async down(queryInterface) {
        await queryInterface.sequelize.query("UPDATE app_pages SET label = 'Financials', updated_at = NOW() WHERE code = 'billing' AND label = 'Invoicing'");
        await queryInterface.sequelize.query(`UPDATE business_unit_pages SET enabled = FALSE WHERE page_id = ${PAGE}`);
    },
};
