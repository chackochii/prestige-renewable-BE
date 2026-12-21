"use strict";

// Inventory is managed by the Business Operations Manager (BOM) and the system
// administrator (ADM, which bypasses permission checks) - no other role keeps
// the inventory.* permissions or the Inventory page. BOM gets every action:
// create, read, update, delete and approve. A purchase order still cannot be
// approved by whoever raised it (approvalPolicy), so a second BOM or an
// administrator approves it.
//
// Not touched: the quote price list (GET /inventory/price-list) has no
// inventory permission on it, so sales and estimators still see their prices;
// procurement raises stock requests under its own procurement.* permissions.

const ACTIONS = ["create", "read", "update", "delete", "approve"];

// What each role held before this migration (from 20261219000001), to restore on down.
const PREVIOUS = {
    PROC: ["create", "read", "update", "delete", "approve"],
    BO: ["read", "approve"],
    BOM: ["create", "read", "update"],
    OPC: ["create", "read", "update"],
    SITEOM: ["read", "update"],
    CREW: ["read"],
    SMM: ["read"],
    SREP: ["read"],
    SSREP: ["read"],
    DEST: ["read"],
    FIN: ["read"],
    OMM: ["read"],
};
const PREVIOUS_PAGE_ROLES = Object.keys(PREVIOUS);

const grant = (sequelize, role, codes) =>
    sequelize.query(
        `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
         SELECT r.id, p.id, NOW(), NOW() FROM roles r, permissions p
         WHERE r.code = :role AND p.code IN (:codes)
         ON CONFLICT (role_id, permission_id) DO NOTHING`,
        { replacements: { role, codes } }
    );

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        const codes = [...ACTIONS.map((a) => `inventory.${a}`), "page.inventory.view"];
        await sequelize.query(
            `DELETE FROM role_permissions
             WHERE permission_id IN (SELECT id FROM permissions WHERE code IN (:codes))
               AND role_id IN (SELECT id FROM roles WHERE code NOT IN ('ADM', 'BOM'))`,
            { replacements: { codes } }
        );
        await grant(sequelize, "BOM", codes);
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        for (const [role, actions] of Object.entries(PREVIOUS)) await grant(sequelize, role, actions.map((a) => `inventory.${a}`));
        for (const role of PREVIOUS_PAGE_ROLES) await grant(sequelize, role, ["page.inventory.view"]);
        // BOM goes back to create / read / update only.
        await sequelize.query(
            `DELETE FROM role_permissions
             WHERE role_id = (SELECT id FROM roles WHERE code = 'BOM')
               AND permission_id IN (SELECT id FROM permissions WHERE code IN ('inventory.delete', 'inventory.approve'))`
        );
    },
};
