"use strict";

// Crew availability now means FREE: a marked day (full / first / second) is a day the crew can work, and
// leave / unavailable is away. What a free day is booked for moves out of crew_days.opportunity_id into
// its own table, so one job can book several crews and a day can be shared between two jobs (a half each).
// Days already held for a job are copied across and taken off the crew's calendar marks.

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.createTable("crew_bookings", {
            id: { type: Sequelize.INTEGER, primaryKey: true, allowNull: false, autoIncrement: true },
            crew_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: "crews", key: "id" }, onDelete: "CASCADE", onUpdate: "CASCADE" },
            opportunity_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: "opportunities", key: "id" }, onDelete: "CASCADE", onUpdate: "CASCADE" },
            day: { type: Sequelize.DATEONLY, allowNull: false },
            part: { type: Sequelize.STRING(12), allowNull: false },
            updated_by_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: "users", key: "id" }, onDelete: "SET NULL", onUpdate: "CASCADE" },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
        });
        await queryInterface.addIndex("crew_bookings", ["opportunity_id", "crew_id", "day"], { unique: true, name: "crew_bookings_job_crew_day_uq" });
        await queryInterface.addIndex("crew_bookings", ["crew_id", "day"], { name: "crew_bookings_crew_day_idx" });
        await queryInterface.sequelize.query(`
            INSERT INTO crew_bookings (crew_id, opportunity_id, day, part, updated_by_id, created_at, updated_at)
            SELECT crew_id, opportunity_id, day, state, updated_by_id, created_at, updated_at
            FROM crew_days WHERE opportunity_id IS NOT NULL AND state IN ('full', 'first', 'second')`);
        await queryInterface.sequelize.query("DELETE FROM crew_days WHERE opportunity_id IS NOT NULL");
        await queryInterface.removeIndex("crew_days", "crew_days_opportunity_idx").catch(() => {});
        await queryInterface.removeColumn("crew_days", "opportunity_id");
    },
    async down(queryInterface, Sequelize) {
        await queryInterface.addColumn("crew_days", "opportunity_id", {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: "opportunities", key: "id" },
            onDelete: "CASCADE",
            onUpdate: "CASCADE",
        });
        await queryInterface.addIndex("crew_days", ["opportunity_id"], { name: "crew_days_opportunity_idx" });
        // Back to one holder per crew day: the first job's booking is kept as the day's mark.
        await queryInterface.sequelize.query(`
            INSERT INTO crew_days (crew_id, day, state, opportunity_id, updated_by_id, created_at, updated_at)
            SELECT DISTINCT ON (crew_id, day) crew_id, day, part, opportunity_id, updated_by_id, created_at, updated_at
            FROM crew_bookings ORDER BY crew_id, day, id
            ON CONFLICT (crew_id, day) DO UPDATE SET state = EXCLUDED.state, opportunity_id = EXCLUDED.opportunity_id`);
        await queryInterface.dropTable("crew_bookings");
    },
};
