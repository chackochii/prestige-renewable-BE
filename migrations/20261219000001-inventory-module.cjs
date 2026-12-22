"use strict";

// The inventory module (Dec 2026) — and the end of the separate quote catalog.
//
//  - Products are the equipment rows (modules/equipment) the business already
//    prices; they gain track_serials (inverters, batteries… record serial
//    numbers in and out) and units_per_stock_item (a battery quoted per kWh but
//    stocked as whole units: 13.5 for a 13.5 kWh unit).
//  - warehouses: each business unit's stock locations (warehouses, vans). One
//    "Main warehouse" per unit is made here.
//  - stock_levels: on hand / reserved / reorder level per product per warehouse.
//  - stock_movements: every change to stock — opening, receipt, issue to a job,
//    return, transfer, adjustment, write-off (a write-off waits as "pending"
//    until someone with inventory.approve approves it).
//  - stock_reservations: stock held for a job's BOQ line until it is issued.
//  - serial_numbers: one row per serialised unit, where it is and which job it went to.
//  - purchase_orders are raised from Inventory now: one order can cover several
//    jobs and restock (opportunity_id becomes optional; supplier_id,
//    warehouse_id / delivery_opportunity_id, source, notes added), and
//    purchase_order_jobs lists every job an order covers. Orders raised per job
//    before this stay as they were (source "job").
//  - The quote catalog (catalog_items) becomes products: one per catalog brand,
//    named like the catalog item, with the catalog price as the sales price, so
//    quotes read exactly as before. Existing quote lines are pointed at their
//    product (item_key "product:<id>"). The table is dropped.
//  - inventory.* permissions and the Inventory page, with default grants.
//
// On a brand-new database catalog_items is empty here; seeders/products.cjs
// fills the starter products instead.

const CATALOG_CATEGORIES = [
    // [name, kind, catalog keys, track serials]
    ["Solar panels", "equipment", ["solar_panel"], false],
    ["Inverters", "equipment", ["string_inverter", "hybrid_inverter"], true],
    ["Batteries", "equipment", ["battery"], true],
    ["EV chargers", "equipment", ["ev_charger"], true],
    ["Mounting & racking", "equipment", ["mounting"], false],
    ["Cable & electrical", "equipment", ["dc_cable"], false],
    ["Monitoring & metering", "equipment", ["monitoring"], false],
    ["Services", "service", ["switchboard_upgrade", "install_labour", "design_engineering"], false],
];

// Batteries the catalog priced per kWh, as whole units: the kWh in one unit
// (the capacities the demo quotes use). Any other kWh-priced product starts
// at 1 and needs its capacity set on the product.
const KNOWN_KWH_PER_UNIT = {
    "Tesla Powerwall 3": 13.5,
    "Sungrow SBR HV": 12.8,
    "BYD Battery-Box Premium HVM": 11.04,
    "AlphaESS SMILE": 10.1,
};

const ACTIONS = [
    ["create", "Create"],
    ["read", "View"],
    ["update", "Update"],
    ["delete", "Delete"],
    ["approve", "Approve"],
];
const GRANTS = {
    ADM: ["create", "read", "update", "delete", "approve"],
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
const PAGE_ROLES = Object.keys(GRANTS).filter((role) => role !== "ADM");

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        const fk = (model, onDelete = "SET NULL", allowNull = true) => ({
            type: Sequelize.INTEGER,
            allowNull,
            references: { model, key: "id" },
            onUpdate: "CASCADE",
            onDelete,
        });
        const stamps = {
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
        };
        const id = { type: Sequelize.INTEGER, primaryKey: true, allowNull: false, autoIncrement: true };
        const qty = (defaultValue = 0) => ({ type: Sequelize.DECIMAL(14, 3), allowNull: false, defaultValue });

        // ---- Products ---------------------------------------------------------
        await queryInterface.addColumn("equipment", "track_serials", { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false });
        await queryInterface.addColumn("equipment", "units_per_stock_item", { type: Sequelize.DECIMAL(10, 3), allowNull: false, defaultValue: 1 });

        // ---- Stock ------------------------------------------------------------
        await queryInterface.createTable("warehouses", {
            id,
            business_unit_id: fk("business_units", "CASCADE", false),
            code: { type: Sequelize.STRING(30), allowNull: false },
            name: { type: Sequelize.STRING(120), allowNull: false },
            kind: { type: Sequelize.STRING(20), allowNull: false, defaultValue: "warehouse" },
            address: { type: Sequelize.STRING(300) },
            is_default: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
            is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
            ...stamps,
        });
        await queryInterface.addIndex("warehouses", ["business_unit_id", "code"], { unique: true, name: "warehouses_unit_code_uq" });

        await queryInterface.createTable("stock_levels", {
            id,
            equipment_id: fk("equipment", "CASCADE", false),
            warehouse_id: fk("warehouses", "CASCADE", false),
            on_hand: qty(),
            reserved: qty(),
            reorder_level: { type: Sequelize.DECIMAL(14, 3), allowNull: true },
            bin_location: { type: Sequelize.STRING(60) },
            ...stamps,
        });
        await queryInterface.addIndex("stock_levels", ["equipment_id", "warehouse_id"], { unique: true, name: "stock_levels_item_warehouse_uq" });

        await queryInterface.createTable("stock_movements", {
            id,
            business_unit_id: fk("business_units", "CASCADE", false),
            equipment_id: fk("equipment", "RESTRICT", false),
            warehouse_id: fk("warehouses", "RESTRICT", false),
            kind: { type: Sequelize.STRING(20), allowNull: false },
            quantity: { type: Sequelize.DECIMAL(14, 3), allowNull: false },
            unit_cost: { type: Sequelize.DECIMAL(12, 2), allowNull: true },
            status: { type: Sequelize.STRING(20), allowNull: false, defaultValue: "posted" },
            opportunity_id: fk("opportunities"),
            purchase_order_id: fk("purchase_orders"),
            transfer_group: { type: Sequelize.STRING(40) },
            serials: { type: Sequelize.JSONB, allowNull: false, defaultValue: [] },
            reason: { type: Sequelize.STRING(60) },
            note: { type: Sequelize.TEXT },
            created_by_id: fk("users"),
            approved_by_id: fk("users"),
            approved_at: { type: Sequelize.DATE },
            rejection_reason: { type: Sequelize.TEXT },
            ...stamps,
        });
        await queryInterface.addIndex("stock_movements", ["business_unit_id", "created_at"]);
        await queryInterface.addIndex("stock_movements", ["equipment_id"]);
        await queryInterface.addIndex("stock_movements", ["opportunity_id"]);
        await queryInterface.addIndex("stock_movements", ["status"]);

        await queryInterface.createTable("stock_reservations", {
            id,
            business_unit_id: fk("business_units", "CASCADE", false),
            opportunity_id: fk("opportunities", "CASCADE", false),
            boq_key: { type: Sequelize.STRING(80), allowNull: false },
            equipment_id: fk("equipment", "CASCADE", false),
            warehouse_id: fk("warehouses", "CASCADE", false),
            quantity: qty(),
            issued_qty: qty(),
            status: { type: Sequelize.STRING(20), allowNull: false, defaultValue: "active" },
            purchase_order_id: fk("purchase_orders"),
            created_by_id: fk("users"),
            ...stamps,
        });
        await queryInterface.addIndex("stock_reservations", ["opportunity_id"]);
        await queryInterface.addIndex("stock_reservations", ["equipment_id", "warehouse_id", "status"]);

        await queryInterface.createTable("serial_numbers", {
            id,
            business_unit_id: fk("business_units", "CASCADE", false),
            equipment_id: fk("equipment", "CASCADE", false),
            serial: { type: Sequelize.STRING(120), allowNull: false },
            status: { type: Sequelize.STRING(20), allowNull: false, defaultValue: "in_stock" },
            warehouse_id: fk("warehouses"),
            opportunity_id: fk("opportunities"),
            purchase_order_id: fk("purchase_orders"),
            received_at: { type: Sequelize.DATE },
            issued_at: { type: Sequelize.DATE },
            note: { type: Sequelize.STRING(300) },
            ...stamps,
        });
        await queryInterface.addIndex("serial_numbers", ["equipment_id", "serial"], { unique: true, name: "serial_numbers_item_serial_uq" });
        await queryInterface.addIndex("serial_numbers", ["opportunity_id"]);

        // ---- Purchase orders raised from Inventory ------------------------------
        // Raw SQL: changeColumn with a reference does not reliably drop the NOT NULL.
        await sequelize.query("ALTER TABLE purchase_orders ALTER COLUMN opportunity_id DROP NOT NULL");
        await queryInterface.addColumn("purchase_orders", "business_unit_id", fk("business_units"));
        await queryInterface.addColumn("purchase_orders", "supplier_id", fk("suppliers"));
        await queryInterface.addColumn("purchase_orders", "warehouse_id", fk("warehouses"));
        await queryInterface.addColumn("purchase_orders", "delivery_opportunity_id", fk("opportunities"));
        await queryInterface.addColumn("purchase_orders", "source", { type: Sequelize.STRING(20), allowNull: false, defaultValue: "job" });
        await queryInterface.addColumn("purchase_orders", "notes", { type: Sequelize.TEXT });
        await sequelize.query(
            "UPDATE purchase_orders p SET business_unit_id = o.business_unit_id FROM opportunities o WHERE o.id = p.opportunity_id AND p.business_unit_id IS NULL"
        );
        await queryInterface.addIndex("purchase_orders", ["business_unit_id", "source"]);

        await queryInterface.createTable("purchase_order_jobs", {
            id,
            purchase_order_id: fk("purchase_orders", "CASCADE", false),
            opportunity_id: fk("opportunities", "CASCADE", false),
            ...stamps,
        });
        await queryInterface.addIndex("purchase_order_jobs", ["purchase_order_id", "opportunity_id"], { unique: true, name: "purchase_order_jobs_uq" });
        await queryInterface.addIndex("purchase_order_jobs", ["opportunity_id"]);

        // ---- A main warehouse per unit --------------------------------------------
        await sequelize.query(
            `INSERT INTO warehouses (business_unit_id, code, name, kind, is_default, is_active, created_at, updated_at)
             SELECT bu.id, 'WH-01', 'Main warehouse', 'warehouse', true, true, NOW(), NOW()
             FROM business_units bu
             WHERE NOT EXISTS (SELECT 1 FROM warehouses w WHERE w.business_unit_id = bu.id)`
        );

        // ---- The catalog becomes products ----------------------------------------
        const [catalogRows] = await sequelize.query("SELECT key, name, unit, brands, is_active, sort_order FROM catalog_items ORDER BY sort_order, id");
        if (catalogRows.length) {
            const [[{ next }]] = await sequelize.query(
                "SELECT COALESCE(MAX(NULLIF(regexp_replace(code, '\\D', '', 'g'), '')::int), 0) + 1 AS next FROM equipment_categories"
            );
            let code = Number(next);
            const categoryFor = new Map(); // catalog key → { id, trackSerials }
            for (const [index, [name, kind, keys, trackSerials]] of CATALOG_CATEGORIES.entries()) {
                if (!catalogRows.some((row) => keys.includes(row.key))) continue;
                const [[existing]] = await sequelize.query("SELECT id FROM equipment_categories WHERE lower(name) = lower(:name) LIMIT 1", { replacements: { name } });
                let categoryId = existing?.id;
                if (!categoryId) {
                    const [[created]] = await sequelize.query(
                        `INSERT INTO equipment_categories (code, name, kind, is_active, sort_order, created_at, updated_at)
                         VALUES (:code, :name, :kind, true, :sort, NOW(), NOW()) RETURNING id`,
                        { replacements: { code: `CAT-${String(code++).padStart(3, "0")}`, name, kind, sort: (index + 1) * 10 } }
                    );
                    categoryId = created.id;
                }
                for (const key of keys) categoryFor.set(key, { id: categoryId, trackSerials });
                // The column is new: products already in a serialised category (the migration run before) are serialised.
                if (trackSerials) await sequelize.query("UPDATE equipment SET track_serials = true WHERE category_id = :categoryId", { replacements: { categoryId } });
            }
            for (const row of catalogRows) {
                const category = categoryFor.get(row.key) ?? null;
                const brands = Array.isArray(row.brands) ? row.brands : [];
                for (const brand of brands) {
                    const brandName = String(brand?.name ?? "").trim();
                    if (!brandName) continue;
                    // Already a product (the migration was undone and run again): keep the one there.
                    const [[made]] = await sequelize.query("SELECT id FROM equipment WHERE specifications->>'catalogKey' = :key AND brand = :brand LIMIT 1", {
                        replacements: { key: row.key, brand: brandName.slice(0, 120) },
                    });
                    if (made) continue;
                    await sequelize.query(
                        `INSERT INTO equipment (category_id, name, brand, unit, specifications, sales_price_override, is_active, track_serials, units_per_stock_item, created_at, updated_at)
                         VALUES (:categoryId, :name, :brand, :unit, CAST(:specs AS JSONB), :price, :active, :serials, :perItem, NOW(), NOW())`,
                        {
                            replacements: {
                                categoryId: category?.id ?? null,
                                name: String(row.name).slice(0, 200),
                                brand: brandName.slice(0, 120),
                                unit: String(row.unit || "unit").slice(0, 30),
                                specs: JSON.stringify({ catalogKey: row.key }),
                                price: Number(brand.unitPrice) || 0,
                                active: row.is_active !== false,
                                serials: Boolean(category?.trackSerials),
                                perItem: String(row.unit).toLowerCase() === "kwh" ? KNOWN_KWH_PER_UNIT[brandName] ?? 1 : 1,
                            },
                        }
                    );
                }
            }
            // Batteries priced per kWh: the kWh in one unit, where it is known and not set yet.
            for (const [brand, kwh] of Object.entries(KNOWN_KWH_PER_UNIT))
                await sequelize.query("UPDATE equipment SET units_per_stock_item = :kwh WHERE brand = :brand AND lower(unit) = 'kwh' AND units_per_stock_item = 1", {
                    replacements: { brand, kwh },
                });
            // Existing quote lines point at their product.
            await sequelize.query(
                `UPDATE quote_items qi SET item_key = 'product:' || e.id
                 FROM equipment e
                 WHERE e.specifications->>'catalogKey' = qi.item_key AND e.brand = qi.brand`
            );
        }
        await queryInterface.dropTable("catalog_items");

        // ---- Permissions and the page ---------------------------------------------
        for (const [action, verb] of ACTIONS) {
            await sequelize.query(
                `INSERT INTO permissions (code, name, category, is_system, created_at, updated_at)
                 VALUES (:code, :name, 'Inventory', true, NOW(), NOW())
                 ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, category = EXCLUDED.category, is_system = true, updated_at = NOW()`,
                { replacements: { code: `inventory.${action}`, name: `${verb} Inventory` } }
            );
        }
        for (const [role, actions] of Object.entries(GRANTS)) {
            await sequelize.query(
                `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
                 SELECT r.id, p.id, NOW(), NOW() FROM roles r, permissions p
                 WHERE r.code = :role AND p.code IN (:codes)
                 ON CONFLICT (role_id, permission_id) DO NOTHING`,
                { replacements: { role, codes: actions.map((action) => `inventory.${action}`) } }
            );
        }
        await sequelize.query(
            `INSERT INTO permissions (code, name, category, is_system, created_at, updated_at)
             VALUES ('page.inventory.view', 'View Inventory', 'Pages', true, NOW(), NOW())
             ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, category = 'Pages', is_system = true, updated_at = NOW()`
        );
        await sequelize.query(
            `INSERT INTO app_pages (code, label, path, sort_order, view_permission_code, is_system, created_at, updated_at)
             VALUES ('inventory', 'Inventory', '/inventory', 42, 'page.inventory.view', true, NOW(), NOW())
             ON CONFLICT (code) DO UPDATE SET label = EXCLUDED.label, path = EXCLUDED.path, view_permission_code = EXCLUDED.view_permission_code, is_system = true, updated_at = NOW()`
        );
        await sequelize.query(
            `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
             SELECT r.id, p.id, NOW(), NOW() FROM roles r, permissions p
             WHERE r.code IN (:roles) AND p.code = 'page.inventory.view'
             ON CONFLICT (role_id, permission_id) DO NOTHING`,
            { replacements: { roles: PAGE_ROLES } }
        );
    },

    async down(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.query("DELETE FROM app_pages WHERE code = 'inventory'");
        await queryInterface.bulkDelete("permissions", { code: [...ACTIONS.map(([action]) => `inventory.${action}`), "page.inventory.view"] });

        // The catalog back, from the products that came from it.
        await queryInterface.createTable("catalog_items", {
            id: { type: Sequelize.INTEGER, primaryKey: true, allowNull: false, autoIncrement: true },
            key: { type: Sequelize.STRING(100), allowNull: false, unique: true },
            name: { type: Sequelize.STRING, allowNull: false },
            unit: { type: Sequelize.STRING(30), allowNull: false, defaultValue: "unit" },
            brands: { type: Sequelize.JSONB, allowNull: false, defaultValue: [] },
            is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
            sort_order: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
        });
        await sequelize.query(
            `INSERT INTO catalog_items (key, name, unit, brands, is_active, sort_order, created_at, updated_at)
             SELECT e.specifications->>'catalogKey', MIN(e.name), MIN(e.unit),
                    jsonb_agg(jsonb_build_object('name', e.brand, 'unitPrice', COALESCE(e.sales_price_override, 0)) ORDER BY e.id),
                    bool_or(e.is_active), MIN(e.id), NOW(), NOW()
             FROM equipment e WHERE e.specifications ? 'catalogKey'
             GROUP BY e.specifications->>'catalogKey'`
        );
        await sequelize.query(
            `UPDATE quote_items qi SET item_key = e.specifications->>'catalogKey'
             FROM equipment e WHERE qi.item_key = 'product:' || e.id AND e.specifications ? 'catalogKey'`
        );

        await queryInterface.dropTable("purchase_order_jobs");
        // Orders raised from Inventory have no single job; they cannot outlive this.
        await sequelize.query("DELETE FROM purchase_orders WHERE opportunity_id IS NULL");
        for (const column of ["notes", "source", "delivery_opportunity_id", "warehouse_id", "supplier_id", "business_unit_id"])
            await queryInterface.removeColumn("purchase_orders", column);
        await sequelize.query("ALTER TABLE purchase_orders ALTER COLUMN opportunity_id SET NOT NULL");
        await queryInterface.dropTable("serial_numbers");
        await queryInterface.dropTable("stock_reservations");
        await queryInterface.dropTable("stock_movements");
        await queryInterface.dropTable("stock_levels");
        await queryInterface.dropTable("warehouses");
        await queryInterface.removeColumn("equipment", "units_per_stock_item");
        await queryInterface.removeColumn("equipment", "track_serials");
    },
};
