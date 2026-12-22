"use strict";

// "Procurement" is now called "Product Allocation" on screen. Only the page's
// title changes: its code, path (/procurement) and permissions stay as they are.

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query("UPDATE app_pages SET label = 'Product Allocation', updated_at = NOW() WHERE code = 'procurement' AND label = 'Procurement'");
    },
    async down(queryInterface) {
        await queryInterface.sequelize.query("UPDATE app_pages SET label = 'Procurement', updated_at = NOW() WHERE code = 'procurement' AND label = 'Product Allocation'");
    },
};
