"use strict";

// Reassigning the people on a job (Dec 2026).
//
// The Business Owner can move a job to another salesperson, estimator or
// operations coordinator when the person on it is not available. Two things
// change:
//
//   leads.reassign   a new permission — held by the Business Owner (and ADM).
//                    It replaces leads.approve for this: the Sales & Marketing
//                    Manager and the Senior Sales Representative still hold
//                    leads.approve but no longer reassign.
//   lead_assignments.role   which place changed hands. The trail used to hold
//                    salesperson changes only, so every existing row is
//                    'salesperson'.

const PERMISSION = ["leads.reassign", "Reassign the salesperson, estimator or operations coordinator on a job", "Leads"];
const HOLDERS = ["ADM", "BO"];

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        const [code, name, category] = PERMISSION;
        await sequelize.query(
            `INSERT INTO permissions (code, name, category, is_system, created_at, updated_at)
             VALUES (:code, :name, :category, true, NOW(), NOW())
             ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, category = EXCLUDED.category, is_system = true, updated_at = NOW()`,
            { replacements: { code, name, category } }
        );
        await sequelize.query(
            `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
             SELECT r.id, p.id, NOW(), NOW()
             FROM roles r, permissions p
             WHERE r.code IN (:holders) AND p.code = :code
             ON CONFLICT (role_id, permission_id) DO NOTHING`,
            { replacements: { holders: HOLDERS, code } }
        );
        await sequelize.query("ALTER TABLE lead_assignments ADD COLUMN IF NOT EXISTS role varchar(20) NOT NULL DEFAULT 'salesperson'");
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        // Estimator and coordinator rows have no place in the old, salesperson-only trail.
        await sequelize.query("DELETE FROM lead_assignments WHERE role <> 'salesperson'");
        await sequelize.query("ALTER TABLE lead_assignments DROP COLUMN IF EXISTS role");
        await sequelize.query("DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE code = :code)", { replacements: { code: PERMISSION[0] } });
        await sequelize.query("DELETE FROM permissions WHERE code = :code", { replacements: { code: PERMISSION[0] } });
    },
};
