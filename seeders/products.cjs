"use strict";

// Starter products (AUD ex GST) for a database that has none — what the old
// quote catalog held, as inventory products: one per brand, in categories,
// with the price as the sales price. Products are maintained on the
// Inventory page, so this only fills an empty product list: re-running it
// (`npm run db:seed`) never brings back a product someone deleted.

const CATEGORIES = [
    // [name, kind, track serials]
    ["Solar panels", "equipment", false],
    ["Inverters", "equipment", true],
    ["Batteries", "equipment", true],
    ["EV chargers", "equipment", true],
    ["Mounting & racking", "equipment", false],
    ["Cable & electrical", "equipment", false],
    ["Monitoring & metering", "equipment", false],
    ["Services", "service", false],
];

const PRODUCTS = [
    // [category, name, unit, [brand, unitPrice], units per stock item]
    ["Solar panels", "Solar panel", "panel", [["Jinko Tiger Neo 440W", 185], ["Trina Vertex S+ 440W", 180], ["LONGi Hi-MO 6 440W", 195], ["REC Alpha Pure-R 430W", 320]]],
    ["Inverters", "Solar inverter (grid-tied)", "unit", [["Fronius Primo GEN24 5kW", 1650], ["SMA Sunny Boy 5.0", 1500], ["Sungrow SG5.0RS", 1050], ["GoodWe DNS 5kW", 900]]],
    ["Inverters", "Hybrid inverter", "unit", [["Sungrow SH5.0RS", 2300], ["Fronius Primo GEN24 Plus 5kW", 2600], ["GoodWe EH 5kW", 1900]]],
    // Priced per kWh, stocked as whole batteries: the units per stock item is the capacity.
    ["Batteries", "Battery storage", "kWh", [["Tesla Powerwall 3", 1050, 13.5], ["Sungrow SBR HV", 780, 12.8], ["BYD Battery-Box Premium HVM", 820, 11.04], ["AlphaESS SMILE", 700, 10.1]]],
    ["EV chargers", "EV charger", "unit", [["Tesla Wall Connector Gen 3", 950], ["Wallbox Pulsar Plus", 1150], ["myenergi zappi", 1450]]],
    ["Mounting & racking", "Mounting & railing", "panel", [["Clenergy PV-ezRack", 45], ["Sunlock", 42], ["Schletter", 55]]],
    ["Cable & electrical", "DC solar cable", "m", [["Prysmian Tecsun 6mm²", 4.2], ["Nexans 6mm²", 3.9]]],
    ["Services", "Switchboard upgrade", "job", [["Clipsal", 1800], ["Hager", 1650]]],
    ["Monitoring & metering", "Monitoring & smart meter", "unit", [["Solar Analytics", 480], ["Fronius Smart Meter", 320]]],
    ["Services", "Installation labour", "hour", [["Standard installer", 95], ["Licensed electrician", 135]]],
    ["Services", "Design & engineering", "job", [["In-house design", 1200], ["External consultant", 2500]]],
];

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        const [[{ count }]] = await sequelize.query("SELECT COUNT(*)::int AS count FROM equipment");
        if (count > 0) return;
        const [[{ next }]] = await sequelize.query("SELECT COALESCE(MAX(NULLIF(regexp_replace(code, '\\D', '', 'g'), '')::int), 0) + 1 AS next FROM equipment_categories");
        let code = Number(next);
        const categoryOf = new Map();
        for (const [index, [name, kind, serials]] of CATEGORIES.entries()) {
            const [[existing]] = await sequelize.query("SELECT id FROM equipment_categories WHERE lower(name) = lower(:name) LIMIT 1", { replacements: { name } });
            let id = existing?.id;
            if (!id) {
                const [[row]] = await sequelize.query(
                    "INSERT INTO equipment_categories (code, name, kind, is_active, sort_order, created_at, updated_at) VALUES (:code, :name, :kind, true, :sort, NOW(), NOW()) RETURNING id",
                    { replacements: { code: `CAT-${String(code++).padStart(3, "0")}`, name, kind, sort: (index + 1) * 10 } }
                );
                id = row.id;
            }
            categoryOf.set(name, { id, serials });
        }
        for (const [category, name, unit, brands] of PRODUCTS) {
            const cat = categoryOf.get(category);
            for (const [brand, price, perItem] of brands)
                await sequelize.query(
                    `INSERT INTO equipment (category_id, name, brand, unit, specifications, sales_price_override, is_active, track_serials, units_per_stock_item, created_at, updated_at)
                     VALUES (:categoryId, :name, :brand, :unit, '{}'::jsonb, :price, true, :serials, :perItem, NOW(), NOW())`,
                    { replacements: { categoryId: cat.id, name, brand, unit, price, serials: cat.serials, perItem: perItem ?? 1 } }
                );
        }
    },

    async down() {
        // Starter data: products may have stock history by now, so nothing is removed.
    },
};
