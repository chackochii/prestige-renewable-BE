"use strict";

// Indexes for foreign keys that lists filter or join on. Postgres does not index
// a foreign key by itself, so without these each lookup reads the whole table.
const INDEXES = {
    opportunities: ["salesperson_id", "lead_owner_id", "estimator_id", "operational_coordinator_id", "delivery_owner_id"],
    notifications: ["opportunity_id", "request_id"],
    job_schedules: ["opportunity_id", "project_id"],
    installations: ["project_id", "job_schedule_id"],
    customer_payments: ["project_id"],
    supplier_transactions: ["opportunity_id", "purchase_order_id", "business_unit_id"],
    stock_movements: ["purchase_order_id", "warehouse_id"],
    stock_reservations: ["purchase_order_id", "warehouse_id"],
    serial_numbers: ["purchase_order_id", "warehouse_id"],
    stock_levels: ["warehouse_id"],
    stock_requests: ["equipment_id"],
    purchase_orders: ["supplier_id", "delivery_opportunity_id"],
    quote_approvals: ["quote_id"],
    energy_proposals: ["business_unit_id"],
    inbound_leads: ["duplicate_of_id"],
    construction_jobs: ["business_unit_id"],
};

const nameOf = (table, column) => `${table}_${column}_idx`;

module.exports = {
    async up(queryInterface) {
        for (const [table, columns] of Object.entries(INDEXES))
            for (const column of columns) await queryInterface.sequelize.query(`CREATE INDEX IF NOT EXISTS "${nameOf(table, column)}" ON "${table}" ("${column}")`);
    },

    async down(queryInterface) {
        for (const [table, columns] of Object.entries(INDEXES))
            for (const column of columns) await queryInterface.sequelize.query(`DROP INDEX IF EXISTS "${nameOf(table, column)}"`);
    },
};
