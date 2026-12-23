"use strict";

// What the customer agreed to pay, GST included.
//
// opportunities.accepted_value is the accepted quote WITHOUT GST (the pipeline,
// Quotes totals and referrer commission count it that way). Invoices, though,
// are raised in GST-inclusive amounts, and they were being cut from the ex-GST
// figure — so a job billed in full came out about 10% under the accepted price.
// Billing now uses this column instead.
//
// up:   adds accepted_value_inc_gst and fills it for every job that has an
//       accepted value: from its accepted proposal's grand total (what the
//       customer saw and agreed to), else the ex-GST value plus 10%.
// down: drops the column; billing then has no inclusive figure to read.

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.addColumn("opportunities", "accepted_value_inc_gst", {
            type: Sequelize.DECIMAL(14, 2),
            allowNull: false,
            defaultValue: 0,
        });
        await queryInterface.sequelize.query(`
            UPDATE opportunities o
               SET accepted_value_inc_gst = COALESCE(
                     (SELECT p.grand_total
                        FROM proposals p
                       WHERE p.opportunity_id = o.id AND p.status = 'accepted' AND p.grand_total IS NOT NULL
                       ORDER BY p.accepted_at DESC NULLS LAST, p.id DESC
                       LIMIT 1),
                     ROUND(o.accepted_value * 1.1, 2))
             WHERE o.accepted_value > 0`);
    },

    async down(queryInterface) {
        await queryInterface.removeColumn("opportunities", "accepted_value_inc_gst");
    },
};
