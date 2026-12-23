// Small pieces every inventory service uses: quantities, the warehouse and
// product lookups, and which product a job's BOQ line is.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { canAccessUnit } from "../../../utils/unitScope.js";

const { Warehouse, Equipment, EquipmentCategory } = db;

export const httpError = (status, message, errors = null) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });

/** Stock quantities keep three decimals (cable in metres, part-used rolls). */
export const q3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

/** A quantity above zero. */
export const positiveQty = (value, label = "quantity") => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) throw httpError(400, `${label} must be a number above 0`);
    return q3(n);
};

/** A quantity of zero or more, or null for blank. */
export const optionalQty = (value, label) => {
    if (value === undefined || value === null || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw httpError(400, `${label} must be a number of 0 or more`);
    return q3(n);
};

/** Serial numbers as given: trimmed, de-duplicated, at most 500. */
export const cleanSerials = (value) => {
    if (value === undefined || value === null || value === "") return [];
    const list = Array.isArray(value) ? value : String(value).split(/[\n,]+/);
    const out = [...new Set(list.map((s) => String(s ?? "").trim().slice(0, 120)).filter(Boolean))];
    if (out.length > 500) throw httpError(400, "At most 500 serial numbers at a time");
    return out;
};

/** Category kinds whose products are quoted but never stocked: labour and other services. */
export const UNSTOCKED_KINDS = ["service"];
export const isServiceProduct = (product) => UNSTOCKED_KINDS.includes(product?.category?.kind);

export const loadWarehouse = async (id, actor, { transaction = null, mustBeActive = true } = {}) => {
    const warehouse = await Warehouse.findByPk(parseId(id, "warehouse id"), { transaction });
    if (!warehouse || (actor && !canAccessUnit(actor, warehouse.businessUnitId))) throw httpError(404, "Warehouse not found");
    if (mustBeActive && !warehouse.isActive) throw httpError(409, `${warehouse.name} is switched off — switch it back on to move stock there`);
    return warehouse;
};

/** The unit's default warehouse — made ("Main warehouse") when the unit has none yet. */
export const defaultWarehouse = async (businessUnitId, { transaction = null } = {}) => {
    const existing = await Warehouse.findOne({
        where: { businessUnitId, isActive: true },
        order: [["isDefault", "DESC"], ["id", "ASC"]],
        transaction,
    });
    if (existing) return existing;
    return Warehouse.create({ businessUnitId, code: "WH-01", name: "Main warehouse", kind: "warehouse", isDefault: true, isActive: true }, { transaction });
};

/** A stocked product (not a service), with its category. */
export const loadStockProduct = async (id, { transaction = null } = {}) => {
    const product = await Equipment.findByPk(parseId(id, "product id"), {
        include: [{ model: EquipmentCategory, as: "category", attributes: ["id", "name", "kind"] }],
        transaction,
    });
    if (!product) throw httpError(404, "Product not found");
    if (isServiceProduct(product)) throw httpError(400, `"${product.name}" is a service — services are quoted, not stocked`);
    return product;
};

/** "Solar panel · Jinko Tiger Neo 440W" — how a product reads in lists, orders and history. */
export const productLabel = (product) => {
    const variant = [product?.brand, product?.model].filter(Boolean).join(" ");
    return variant && variant !== product?.name ? `${product?.name} · ${variant}` : product?.name ?? "Product";
};

/** What stock is counted in: whole units when the quote prices per something else (kWh), else the product's own unit. */
export const stockUnitOf = (product) => (Number(product?.unitsPerStockItem ?? 1) !== 1 ? "unit" : product?.unit ?? "unit");

/** A quantity in quote units (13.5 kWh) as stock items (1 battery): rounded up to whole items when the product is counted that way. */
export const toStockUnits = (quantity, product) => {
    const per = Number(product?.unitsPerStockItem ?? 1) || 1;
    if (per === 1) return q3(quantity);
    return Math.ceil(q3(Number(quantity) / per) - 1e-9);
};

/**
 * Which product each BOQ line is: the line's productId when it has one, else
 * the product named the same (item + brand) — how lines seeded before
 * products existed, and quote lines moved over from the old catalog, find
 * theirs. → Map(line key → product row). Services are left out.
 */
export const productsForLines = async (lines = [], { transaction = null } = {}) => {
    const materials = lines.filter((line) => line && line.kind !== "service");
    if (!materials.length) return new Map();
    const ids = [...new Set(materials.map((line) => Number(line.productId)).filter((id) => Number.isInteger(id) && id > 0))];
    const names = [...new Set(materials.filter((line) => !line.productId && line.item).map((line) => String(line.item).trim().toLowerCase()))];
    const or = [];
    if (ids.length) or.push({ id: { [Op.in]: ids } });
    if (names.length) or.push(db.sequelize.where(db.sequelize.fn("lower", db.sequelize.col("Equipment.name")), { [Op.in]: names }));
    if (!or.length) return new Map();
    const products = await Equipment.findAll({
        where: { [Op.or]: or },
        include: [{ model: EquipmentCategory, as: "category", attributes: ["id", "name", "kind"] }],
        transaction,
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    const out = new Map();
    for (const line of materials) {
        let product = line.productId ? byId.get(Number(line.productId)) : null;
        if (!product && line.item) {
            const name = String(line.item).trim().toLowerCase();
            const brand = String(line.brand ?? "").trim().toLowerCase();
            const sameName = products.filter((p) => p.name.trim().toLowerCase() === name);
            product =
                sameName.find((p) => String(p.brand ?? "").trim().toLowerCase() === brand) ??
                sameName.find((p) => [p.brand, p.model].filter(Boolean).join(" ").trim().toLowerCase() === brand) ??
                (sameName.length === 1 && !brand ? sameName[0] : null);
        }
        if (product && !isServiceProduct(product)) out.set(line.key, product);
    }
    return out;
};
