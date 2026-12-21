"use strict";

// The customer's invoice form: the signed link emailed to them, how to pay as
// shown on it, their acceptance, and the payment receipt they send back for the
// office to check.

const TABLE = "customer_payments";

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.addColumn(TABLE, "link_salt", { type: Sequelize.STRING(40), allowNull: true });
        await queryInterface.addColumn(TABLE, "link_made_at", { type: Sequelize.DATE, allowNull: true });
        await queryInterface.addColumn(TABLE, "payment_details", { type: Sequelize.STRING(500), allowNull: true });
        await queryInterface.addColumn(TABLE, "acceptance", { type: Sequelize.JSONB, allowNull: true });
        await queryInterface.addColumn(TABLE, "submission", { type: Sequelize.JSONB, allowNull: true });
    },
    async down(queryInterface) {
        for (const column of ["link_salt", "link_made_at", "payment_details", "acceptance", "submission"]) await queryInterface.removeColumn(TABLE, column);
    },
};
