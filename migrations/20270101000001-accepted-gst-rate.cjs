"use strict";

// The GST rate of the quote the customer accepted, kept on the job.
//
// Billing needs it twice: as the GST an invoice starts with (0 for a no-GST
// quote, otherwise the quote's rate - the office can still change it on each
// invoice), and to work out the price with GST for a job that has no stored
// inclusive figure. That fallback used to add 10% to every such job, so a
// no-GST job could be invoiced 10% more than the customer agreed to.
//
// up:   adds accepted_gst_rate_pct and fills it for every job with an accepted
//       value, from its accepted proposal's quote version (else the job's own
//       quote; else left empty, read as 10%). Then, for the jobs whose inclusive
//       price had no accepted proposal to come from, works that price out again
//       with the job's own rate instead of a flat 10%.
// down: drops the column (the recalculated inclusive prices stay).

const RATE_OF = (treatment, rate) => `CASE WHEN ${treatment} = 'no_gst' THEN 0 ELSE COALESCE(NULLIF(${rate}, '')::numeric, 10) END`;

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.addColumn("opportunities", "accepted_gst_rate_pct", { type: Sequelize.DECIMAL(5, 2), allowNull: true });
        await queryInterface.sequelize.query(`
            UPDATE opportunities o
               SET accepted_gst_rate_pct = COALESCE(
                     (SELECT ${RATE_OF("v.snapshot->'quote'->>'taxTreatment'", "v.snapshot->'quote'->>'gstRatePct'")}
                        FROM proposals p JOIN quote_versions v ON v.id = p.quote_version_id
                       WHERE p.opportunity_id = o.id AND p.status = 'accepted'
                       ORDER BY p.accepted_at DESC NULLS LAST, p.id DESC
                       LIMIT 1),
                     (SELECT ${RATE_OF("q.tax_treatment", "q.gst_rate_pct::text")}
                        FROM quotes q
                       WHERE q.opportunity_id = o.id
                       ORDER BY q.id DESC
                       LIMIT 1))
             WHERE o.accepted_value > 0`);
        await queryInterface.sequelize.query(`
            UPDATE opportunities o
               SET accepted_value_inc_gst = ROUND(o.accepted_value * (1 + COALESCE(o.accepted_gst_rate_pct, 10) / 100), 2)
             WHERE o.accepted_value > 0
               AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.opportunity_id = o.id AND p.status = 'accepted' AND p.grand_total IS NOT NULL)`);
    },

    async down(queryInterface) {
        await queryInterface.removeColumn("opportunities", "accepted_gst_rate_pct");
    },
};
