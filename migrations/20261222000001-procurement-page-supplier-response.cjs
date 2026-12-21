"use strict";

// The Procurement page and the supplier's answer to a purchase order.
//
//  - purchase_orders gets `extras` (additional items - freight, consumables,
//    anything that is not a stocked product - printed on the order and counted
//    in its total, never received into stock), `link_salt` (makes the
//    supplier's link; changing it cancels the link) and the supplier's answer
//    from that link: accepted or rejected, when, by whom, and their note.
//  - A new page, Procurement (/purchasing), for everything about purchase
//    orders: To order and Purchase orders move there from Inventory. Its code
//    is "purchasing" because "procurement" is the Product Allocation page.
//    page.purchasing.view goes to the Business Operations Manager (ADM bypasses).

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        const add = (name, spec) => queryInterface.addColumn("purchase_orders", name, spec);
        await add("extras", { type: Sequelize.JSONB, allowNull: false, defaultValue: [] });
        await add("link_salt", { type: Sequelize.STRING(40), allowNull: true });
        await add("supplier_response", { type: Sequelize.STRING(10), allowNull: true });
        await add("supplier_responded_at", { type: Sequelize.DATE, allowNull: true });
        await add("supplier_response_name", { type: Sequelize.STRING(120), allowNull: true });
        await add("supplier_response_note", { type: Sequelize.TEXT, allowNull: true });

        await sequelize.query(
            `INSERT INTO permissions (code, name, category, is_system, created_at, updated_at)
             VALUES ('page.purchasing.view', 'View Procurement', 'Pages', true, NOW(), NOW())
             ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, category = 'Pages', is_system = true, updated_at = NOW()`
        );
        await sequelize.query(
            `INSERT INTO app_pages (code, label, path, sort_order, view_permission_code, is_system, created_at, updated_at)
             VALUES ('purchasing', 'Procurement', '/purchasing', 43, 'page.purchasing.view', true, NOW(), NOW())
             ON CONFLICT (code) DO UPDATE SET label = EXCLUDED.label, path = EXCLUDED.path, view_permission_code = EXCLUDED.view_permission_code, is_system = true, updated_at = NOW()`
        );
        await sequelize.query(
            `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
             SELECT r.id, p.id, NOW(), NOW() FROM roles r, permissions p
             WHERE r.code = 'BOM' AND p.code = 'page.purchasing.view'
             ON CONFLICT (role_id, permission_id) DO NOTHING`
        );
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.query("DELETE FROM app_pages WHERE code = 'purchasing'");
        await sequelize.query("DELETE FROM permissions WHERE code = 'page.purchasing.view'");
        for (const name of ["extras", "link_salt", "supplier_response", "supplier_responded_at", "supplier_response_name", "supplier_response_note"])
            await queryInterface.removeColumn("purchase_orders", name);
    },
};
