"use strict";

// One number per job, from approvals to close.
//
// A record used to carry two numbers: the lead number (SYD-26-0041, made at lead capture) and,
// once the customer accepted the proposal, the job number (projects.code, SYD-J-26-0040). Every
// screen after approvals still showed the lead number, so invoices read INV-SYD-26-0041-1 while
// the Jobs Board said SYD-J-26-0040.
//
// From now on the moment a job is opened its `number` becomes the job number, and the lead number
// it started with moves to `lead_number` (kept for the lead's own history, the lead counter, quote
// and proposal numbers and the file folder). Everything that reads `number` - boards, approvals,
// product allocation, purchase orders, stock, construction, invoicing, notifications - then shows
// the job number without being changed one by one.
//
// up:   adds lead_number (= the old number of every record), then number = the job's code for
//       every record that already has a job.
// down: puts the lead number back in `number` and drops lead_number. Invoices, quotes and proposals
//       already numbered keep the text they were given in either direction.

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        const sql = (text) => queryInterface.sequelize.query(text);

        await queryInterface.addColumn("opportunities", "lead_number", { type: Sequelize.STRING(20), allowNull: true });
        await sql("UPDATE opportunities SET lead_number = number WHERE lead_number IS NULL");
        await queryInterface.changeColumn("opportunities", "lead_number", { type: Sequelize.STRING(20), allowNull: false });

        // The job's code, one per record (the oldest project if a record ever had two).
        await sql(`
            UPDATE opportunities o
               SET number = p.code
              FROM (SELECT DISTINCT ON (opportunity_id) opportunity_id, code
                      FROM projects
                     ORDER BY opportunity_id, id) p
             WHERE p.opportunity_id = o.id
               AND o.number <> p.code`);

        // Lead numbers are never reused, as before: unique among records that are not deleted.
        await sql("CREATE UNIQUE INDEX opportunities_lead_number_active_uq ON opportunities (lead_number) WHERE deleted_at IS NULL");
    },

    async down(queryInterface) {
        const sql = (text) => queryInterface.sequelize.query(text);

        await sql("DROP INDEX IF EXISTS opportunities_lead_number_active_uq");
        await sql("UPDATE opportunities SET number = lead_number WHERE lead_number IS NOT NULL AND number <> lead_number");
        await queryInterface.removeColumn("opportunities", "lead_number");
    },
};
