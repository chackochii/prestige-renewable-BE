"use strict";

// BOS & Labour: a sidebar page with the priced list of balance-of-system items and
// labour services the quote offers.
//  - the category kind "bos" (no column change: equipment_categories.kind is text,
//    checked by the model) and a first BOS category, "Balance of system";
//  - the bos.* permissions (create, read, update, delete) and the page.bos.view page
//    permission, with the page "BOS & Labour" (/bos) in the registry;
//  - default grants: BO and BOM manage the list, DEST (designer & estimator) adds
//    and changes items, and ADM bypasses. Change them in Admin → Roles.
// Existing labour services stay where they are (the "Services" category, kind
// service); they show on the page as Labour.

const ACTIONS = [
    ["create", "Create"],
    ["read", "View"],
    ["update", "Update"],
    ["delete", "Delete"],
];
const GRANTS = {
    BO: ["create", "read", "update", "delete"],
    BOM: ["create", "read", "update", "delete"],
    DEST: ["create", "read", "update"],
};
const PAGE_ROLES = ["BO", "BOM", "DEST"];

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        for (const [action, verb] of ACTIONS) {
            await sequelize.query(
                `INSERT INTO permissions (code, name, category, is_system, created_at, updated_at)
                 VALUES (:code, :name, 'BOS & Labour', true, NOW(), NOW())
                 ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, category = EXCLUDED.category, is_system = true, updated_at = NOW()`,
                { replacements: { code: `bos.${action}`, name: `${verb} BOS & Labour` } }
            );
        }
        await sequelize.query(
            `INSERT INTO permissions (code, name, category, is_system, created_at, updated_at)
             VALUES ('page.bos.view', 'View BOS & Labour', 'Pages', true, NOW(), NOW())
             ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, category = 'Pages', is_system = true, updated_at = NOW()`
        );
        await sequelize.query(
            `INSERT INTO app_pages (code, label, path, sort_order, view_permission_code, is_system, created_at, updated_at)
             VALUES ('bos', 'BOS & Labour', '/bos', 44, 'page.bos.view', true, NOW(), NOW())
             ON CONFLICT (code) DO UPDATE SET label = EXCLUDED.label, path = EXCLUDED.path, view_permission_code = EXCLUDED.view_permission_code, is_system = true, updated_at = NOW()`
        );
        for (const [role, actions] of Object.entries(GRANTS)) {
            await sequelize.query(
                `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
                 SELECT r.id, p.id, NOW(), NOW() FROM roles r, permissions p
                 WHERE r.code = :role AND p.code IN (:codes)
                 ON CONFLICT (role_id, permission_id) DO NOTHING`,
                { replacements: { role, codes: actions.map((a) => `bos.${a}`) } }
            );
        }
        await sequelize.query(
            `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
             SELECT r.id, p.id, NOW(), NOW() FROM roles r, permissions p
             WHERE r.code IN (:roles) AND p.code = 'page.bos.view'
             ON CONFLICT (role_id, permission_id) DO NOTHING`,
            { replacements: { roles: PAGE_ROLES } }
        );
        // A first BOS category, so the page can take items straight away.
        const [[existing]] = await sequelize.query("SELECT id FROM equipment_categories WHERE lower(name) = 'balance of system' AND kind = 'bos' LIMIT 1");
        if (!existing) {
            const [[next]] = await sequelize.query("SELECT COALESCE(MAX(NULLIF(regexp_replace(code, '\\D', '', 'g'), '')::int), 0) + 1 AS n FROM equipment_categories");
            await sequelize.query(
                `INSERT INTO equipment_categories (code, name, kind, description, is_active, sort_order, created_at, updated_at)
                 VALUES (:code, 'Balance of system', 'bos', 'Cables, mounting, fittings and other balance-of-system items - quoted, not stocked', true, 90, NOW(), NOW())`,
                { replacements: { code: `CAT-${String(next.n).padStart(3, "0")}` } }
            );
        }
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        // Items in a BOS category would lose their kind: move them out by hand first.
        const [[used]] = await sequelize.query("SELECT COUNT(*)::int AS n FROM equipment e JOIN equipment_categories c ON c.id = e.category_id WHERE c.kind = 'bos'");
        if (used.n) throw new Error(`${used.n} item(s) are in BOS categories - move or remove them before undoing this migration`);
        await sequelize.query("DELETE FROM equipment_categories WHERE kind = 'bos'");
        await sequelize.query("DELETE FROM app_pages WHERE code = 'bos'");
        await queryInterface.bulkDelete("permissions", { code: [...ACTIONS.map(([a]) => `bos.${a}`), "page.bos.view"] });
    },
};
