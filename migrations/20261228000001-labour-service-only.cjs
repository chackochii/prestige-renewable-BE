"use strict";

// "BOS & Labour" becomes "Labour & Service", and only labour and other services are
// kept on it (migration 20261227000001 added the page with BOS items as well).
//  - the permissions bos.* → labour.* and page.bos.view → page.labour.view, and
//  - the page row (code bos → labour, "Labour & Service", /labour)
//    are renamed in place, so the grants roles already hold and the per-unit page
//    switches carry over;
//  - the BOS category kind and the "Balance of system" category go. If a BOS item
//    exists the migration stops: move or remove it first (a BOS item has no home now).
//
// The seeders know the labour permissions and the labour page, so on a server where they
// ran before this migration the labour rows already exist and a rename would hit a
// duplicate key. Then the old row is merged into the existing one instead: its role
// grants and per-unit switches move over (a switch the labour page already has is kept),
// and the old row is removed. The whole migration is one transaction, so a failure
// leaves nothing half renamed.

const ACTIONS = [
    ["create", "Create"],
    ["read", "View"],
    ["update", "Update"],
    ["delete", "Delete"],
];

const rowOf = async (sequelize, transaction, sql, replacements) => {
    const [rows] = await sequelize.query(sql, { replacements, transaction });
    return rows[0] ?? null;
};

/**
 * One permission, from → to. Renamed in place when `to` is free; when it already exists, the
 * grants of `from` are added to it and `from` is deleted. A missing `from` is left alone.
 */
const movePermission = async (sequelize, transaction, { from, to, name, category = null }) => {
    const source = await rowOf(sequelize, transaction, "SELECT id FROM permissions WHERE code = :code", { code: from });
    if (!source) return;
    const target = await rowOf(sequelize, transaction, "SELECT id FROM permissions WHERE code = :code", { code: to });
    if (!target) {
        await sequelize.query(
            "UPDATE permissions SET code = :to, name = :name, category = COALESCE(:category, category), updated_at = NOW() WHERE id = :id",
            { replacements: { to, name, category, id: source.id }, transaction }
        );
        return;
    }
    await sequelize.query(
        `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
         SELECT role_id, :target, NOW(), NOW() FROM role_permissions WHERE permission_id = :source
         ON CONFLICT (role_id, permission_id) DO NOTHING`,
        { replacements: { target: target.id, source: source.id }, transaction }
    );
    await sequelize.query("UPDATE permissions SET name = :name, category = COALESCE(:category, category), updated_at = NOW() WHERE id = :id", {
        replacements: { name, category, id: target.id },
        transaction,
    });
    // The grants still on `from` go with it (role_permissions cascades).
    await sequelize.query("DELETE FROM permissions WHERE id = :id", { replacements: { id: source.id }, transaction });
};

/** The page row, from → to: renamed in place, or merged into the existing `to` page (see above). */
const movePage = async (sequelize, transaction, from, to) => {
    const source = await rowOf(sequelize, transaction, "SELECT id FROM app_pages WHERE code = :code", { code: from.code });
    if (!source) return;
    const target = await rowOf(sequelize, transaction, "SELECT id FROM app_pages WHERE code = :code", { code: to.code });
    const fields = { label: to.label, path: to.path, perm: `page.${to.code}.view` };
    if (!target) {
        await sequelize.query(
            "UPDATE app_pages SET code = :code, label = :label, path = :path, view_permission_code = :perm, updated_at = NOW() WHERE id = :id",
            { replacements: { ...fields, code: to.code, id: source.id }, transaction }
        );
        return;
    }
    await sequelize.query(
        `INSERT INTO business_unit_pages (business_unit_id, page_id, enabled, created_at, updated_at)
         SELECT business_unit_id, :target, enabled, NOW(), NOW() FROM business_unit_pages WHERE page_id = :source
         ON CONFLICT (business_unit_id, page_id) DO NOTHING`,
        { replacements: { target: target.id, source: source.id }, transaction }
    );
    await sequelize.query("UPDATE app_pages SET label = :label, path = :path, view_permission_code = :perm, updated_at = NOW() WHERE id = :id", {
        replacements: { ...fields, id: target.id },
        transaction,
    });
    // The switches still on `from` go with it (business_unit_pages cascades).
    await sequelize.query("DELETE FROM app_pages WHERE id = :id", { replacements: { id: source.id }, transaction });
};

const rename = async (sequelize, transaction, from, to) => {
    for (const [action, verb] of ACTIONS) {
        await movePermission(sequelize, transaction, { from: `${from.code}.${action}`, to: `${to.code}.${action}`, name: `${verb} ${to.label}`, category: to.label });
    }
    await movePermission(sequelize, transaction, { from: `page.${from.code}.view`, to: `page.${to.code}.view`, name: `View ${to.label}` });
    await movePage(sequelize, transaction, from, to);
};

const BOS = { code: "bos", label: "BOS & Labour", path: "/bos" };
const LABOUR = { code: "labour", label: "Labour & Service", path: "/labour" };

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const used = await rowOf(sequelize, transaction, "SELECT COUNT(*)::int AS n FROM equipment e JOIN equipment_categories c ON c.id = e.category_id WHERE c.kind = 'bos'");
            if (used.n) throw new Error(`${used.n} BOS item(s) exist - move them to a labour category or remove them before running this migration`);
            await sequelize.query("DELETE FROM equipment_categories WHERE kind = 'bos'", { transaction });
            await rename(sequelize, transaction, BOS, LABOUR);
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await rename(sequelize, transaction, LABOUR, BOS);
            const existing = await rowOf(sequelize, transaction, "SELECT id FROM equipment_categories WHERE lower(name) = 'balance of system' AND kind = 'bos' LIMIT 1");
            if (!existing) {
                const next = await rowOf(sequelize, transaction, "SELECT COALESCE(MAX(NULLIF(regexp_replace(code, '\\D', '', 'g'), '')::int), 0) + 1 AS n FROM equipment_categories");
                await sequelize.query(
                    `INSERT INTO equipment_categories (code, name, kind, description, is_active, sort_order, created_at, updated_at)
                     VALUES (:code, 'Balance of system', 'bos', 'Cables, mounting, fittings and other balance-of-system items - quoted, not stocked', true, 90, NOW(), NOW())`,
                    { replacements: { code: `CAT-${String(next.n).padStart(3, "0")}` }, transaction }
                );
            }
        });
    },
};
