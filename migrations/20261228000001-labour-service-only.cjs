"use strict";

// "BOS & Labour" becomes "Labour & Service", and only labour and other services are
// kept on it (migration 20261227000001 added the page with BOS items as well).
//  - the permissions bos.* → labour.* and page.bos.view → page.labour.view, renamed in
//    place, so the grants roles already hold carry over;
//  - the page row (code bos → labour, "Labour & Service", /labour), renamed in place,
//    so the per-unit switches carry over;
//  - the BOS category kind and the "Balance of system" category go. If a BOS item
//    exists the migration stops: move or remove it first (a BOS item has no home now).

const ACTIONS = [
    ["create", "Create"],
    ["read", "View"],
    ["update", "Update"],
    ["delete", "Delete"],
];

const rename = async (sequelize, from, to) => {
    for (const [action, verb] of ACTIONS) {
        await sequelize.query(
            "UPDATE permissions SET code = :to, name = :name, category = :category, updated_at = NOW() WHERE code = :from",
            { replacements: { from: `${from.code}.${action}`, to: `${to.code}.${action}`, name: `${verb} ${to.label}`, category: to.label } }
        );
    }
    await sequelize.query("UPDATE permissions SET code = :to, name = :name, updated_at = NOW() WHERE code = :from", {
        replacements: { from: `page.${from.code}.view`, to: `page.${to.code}.view`, name: `View ${to.label}` },
    });
    await sequelize.query(
        "UPDATE app_pages SET code = :code, label = :label, path = :path, view_permission_code = :perm, updated_at = NOW() WHERE code = :from",
        { replacements: { from: from.code, code: to.code, label: to.label, path: to.path, perm: `page.${to.code}.view` } }
    );
};

const BOS = { code: "bos", label: "BOS & Labour", path: "/bos" };
const LABOUR = { code: "labour", label: "Labour & Service", path: "/labour" };

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        const [[used]] = await sequelize.query("SELECT COUNT(*)::int AS n FROM equipment e JOIN equipment_categories c ON c.id = e.category_id WHERE c.kind = 'bos'");
        if (used.n) throw new Error(`${used.n} BOS item(s) exist - move them to a labour category or remove them before running this migration`);
        await sequelize.query("DELETE FROM equipment_categories WHERE kind = 'bos'");
        await rename(sequelize, BOS, LABOUR);
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await rename(sequelize, LABOUR, BOS);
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
};
