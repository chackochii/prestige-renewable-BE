// Inventory products: the equipment rows (modules/equipment — pricing,
// suppliers, categories) seen with the business unit's stock. Products are
// shared by every unit; stock is counted per unit's warehouses.
//
// Pricing fields (marginPct, salesPriceOverride, preferredSupplierId,
// suppliers) need equipment.update as on the equipment API; costs and stock
// value show only with pricing.cost.read.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { assertUnitAccess } from "../../../utils/unitScope.js";
import { userHasPermission } from "../../role/service/roleService.js";
import { createEquipment, deleteEquipment, getEquipment, listEquipment, pricingOf, updateEquipment } from "../../equipment/service/equipmentService.js";
import { UNSTOCKED_KINDS, httpError, isServiceProduct, optionalQty, productLabel, q3, stockUnitOf } from "./shared.js";
import { unitStockTotals } from "./jobStockService.js";
import { receiveStock } from "./stockService.js";

const { Equipment, EquipmentCategory, EquipmentSupplierPrice, Supplier, StockLevel, StockMovement, StockReservation, SerialNumber, Warehouse, Opportunity } = db;

const PRICE_FIELDS = ["marginPct", "salesPriceOverride", "preferredSupplierId", "suppliers"];

const assertMayPrice = async (actor, body) => {
    if (!PRICE_FIELDS.some((key) => body[key] !== undefined)) return;
    if (!(await userHasPermission(actor, "equipment.update"))) throw httpError(403, "Setting prices and suppliers needs equipment.update");
};

const unitOf = (query) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    return businessUnitId;
};

const withStock = (item, totals, showCost) => {
    const t = totals.get(item.id) ?? { onHand: 0, reserved: 0, available: 0, reorderLevel: null };
    const stocked = !UNSTOCKED_KINDS.includes(item.category?.kind);
    return {
        ...item,
        stocked,
        stockUnit: stockUnitOf(item),
        stock: stocked
            ? {
                  onHand: t.onHand,
                  reserved: t.reserved,
                  available: t.available,
                  reorderLevel: t.reorderLevel,
                  low: t.reorderLevel !== null && t.available <= t.reorderLevel,
                  out: t.available <= 0,
                  // What the stock on hand sells for: the selling price × on hand.
                  ...(item.salesPrice !== null && item.salesPrice !== undefined ? { value: Math.round(t.onHand * item.salesPrice * 100) / 100 } : {}),
              }
            : null,
    };
};

/**
 * ?businessUnitId= &search= &categoryId= &warehouseId= &lowStock=1 &includeInactive=1 &page= &pageSize=
 * → products with the unit's stock (on hand, reserved, available, low).
 */
export const listProducts = async (query = {}, actor, { showCost = false } = {}) => {
    const businessUnitId = unitOf(query);
    assertUnitAccess(actor, businessUnitId);
    const lowOnly = query.lowStock === "1" || query.lowStock === "true";
    // ?warehouseId= - only the products this warehouse holds, with its own stock figures.
    let warehouseId = null;
    let held = null;
    if (query.warehouseId !== undefined && query.warehouseId !== "") {
        warehouseId = parseId(query.warehouseId, "warehouse id");
        const warehouse = await Warehouse.findOne({ where: { id: warehouseId, businessUnitId }, attributes: ["id"] });
        if (!warehouse) throw httpError(400, "That warehouse is not in this business unit");
        held = (await StockLevel.findAll({ where: { warehouseId, onHand: { [Op.gt]: 0 } }, attributes: ["equipmentId"], raw: true })).map((l) => l.equipmentId);
    }
    const result = await listEquipment({ ...query, ...(held ? { equipmentIds: held } : {}), ...(lowOnly ? { page: 1, pageSize: 200 } : {}) }, { showCost });
    const totals = await unitStockTotals(businessUnitId, result.data.map((p) => p.id), { warehouseId });
    let data = result.data.map((item) => withStock(item, totals, showCost));
    if (lowOnly) data = data.filter((p) => p.stock?.low || p.stock?.out);
    // Summary across every product of the unit (not just this page).
    const all = await unitStockTotals(businessUnitId);
    let lowCount = 0;
    for (const t of all.values()) if (t.reorderLevel !== null && t.available <= t.reorderLevel) lowCount += 1;
    const pendingWriteOffs = await StockMovement.count({ where: { businessUnitId, kind: "write_off", status: "pending" } });
    return { ...result, data, total: lowOnly ? data.length : result.total, summary: { lowStock: lowCount, pendingWriteOffs } };
};

/**
 * One product with the unit's stock per warehouse, the jobs holding it, its
 * serials in stock and its last 30 movements.
 */
export const getProduct = async (id, query = {}, actor, { showCost = false } = {}) => {
    const businessUnitId = unitOf(query);
    assertUnitAccess(actor, businessUnitId);
    const product = await getEquipment(id, { showCost });
    const warehouses = await Warehouse.findAll({ where: { businessUnitId }, order: [["isDefault", "DESC"], ["name", "ASC"]] });
    const levels = await StockLevel.findAll({ where: { equipmentId: product.id, warehouseId: { [Op.in]: warehouses.map((w) => w.id) } } });
    const levelOf = new Map(levels.map((l) => [l.warehouseId, l]));
    const [holds, serials, movements] = await Promise.all([
        StockReservation.findAll({
            where: { equipmentId: product.id, businessUnitId, status: "active" },
            include: [{ model: Opportunity, as: "opportunity", attributes: ["id", "number", "customerLegalName", "customerTradingName"] }],
            order: [["id", "ASC"]],
        }),
        product.trackSerials ? SerialNumber.findAll({ where: { equipmentId: product.id, businessUnitId, status: "in_stock" }, order: [["serial", "ASC"]], limit: 500 }) : [],
        StockMovement.findAll({ where: { equipmentId: product.id, businessUnitId }, include: [{ model: Warehouse, as: "warehouse", attributes: ["id", "name"] }, { model: Opportunity, as: "opportunity", attributes: ["id", "number"] }], order: [["createdAt", "DESC"]], limit: 30 }),
    ]);
    const totals = await unitStockTotals(businessUnitId, [product.id]);
    return {
        ...withStock(product, totals, showCost),
        label: productLabel(product),
        warehouses: warehouses.map((w) => {
            const level = levelOf.get(w.id);
            const onHand = level ? Number(level.onHand) : 0;
            const reserved = level ? Number(level.reserved) : 0;
            return {
                warehouseId: w.id,
                code: w.code,
                name: w.name,
                isActive: w.isActive,
                onHand,
                reserved,
                available: q3(onHand - reserved),
                reorderLevel: level?.reorderLevel === null || level?.reorderLevel === undefined ? null : Number(level.reorderLevel),
                binLocation: level?.binLocation ?? null,
            };
        }),
        holds: holds.map((h) => ({
            id: h.id,
            job: h.opportunity ? { id: h.opportunity.id, number: h.opportunity.number, customer: h.opportunity.customerTradingName || h.opportunity.customerLegalName } : null,
            boqKey: h.boqKey,
            warehouseId: h.warehouseId,
            open: q3(Number(h.quantity) - Number(h.issuedQty)),
        })),
        serials: serials.map((s) => ({ id: s.id, serial: s.serial, warehouseId: s.warehouseId })),
        movements: movements.map((m) => ({
            id: m.id,
            kind: m.kind,
            status: m.status,
            quantity: Number(m.quantity),
            warehouse: m.warehouse?.name ?? null,
            job: m.opportunity ? { id: m.opportunity.id, number: m.opportunity.number } : null,
            reason: m.reason ?? null,
            createdAt: m.createdAt,
        })),
    };
};

/** Reorder levels and bin locations per warehouse: [{ warehouseId, reorderLevel?, binLocation? }] for one unit's warehouses. */
const saveLevels = async (productId, businessUnitId, entries = []) => {
    if (!Array.isArray(entries)) throw httpError(400, "stockSettings must be a list of { warehouseId, reorderLevel?, binLocation? }");
    for (const entry of entries) {
        const warehouse = await Warehouse.findByPk(parseId(entry?.warehouseId, "warehouseId"));
        if (!warehouse || warehouse.businessUnitId !== businessUnitId) throw httpError(400, "A warehouse named is not in this business unit");
        const [level] = await StockLevel.findOrCreate({ where: { equipmentId: productId, warehouseId: warehouse.id }, defaults: { equipmentId: productId, warehouseId: warehouse.id } });
        const fields = {};
        if (entry.reorderLevel !== undefined) fields.reorderLevel = optionalQty(entry.reorderLevel, "reorderLevel");
        if (entry.binLocation !== undefined) fields.binLocation = String(entry.binLocation ?? "").trim().slice(0, 60) || null;
        if (Object.keys(fields).length) await level.update(fields);
    }
};

/**
 * { businessUnitId, name, categoryId, brand?, model?, sku?, unit?, description?,
 *   specifications?, trackSerials?, unitsPerStockItem?, (pricing fields),
 *   openingStock?: [{ warehouseId, quantity, unitCost?, serials? }],
 *   stockSettings?: [{ warehouseId, reorderLevel?, binLocation? }] }
 * → the product with its stock. Opening stock is posted as "opening" movements.
 */
export const createProduct = async (body = {}, actor, ctx) => {
    const businessUnitId = unitOf(body);
    assertUnitAccess(actor, businessUnitId);
    await assertMayPrice(actor, body);
    if (!body.categoryId) throw httpError(400, "Pick the product's category", [{ field: "categoryId", message: "Pick a category." }]);
    const created = await createEquipment(body, actor, ctx);
    const isService = UNSTOCKED_KINDS.includes(created.category?.kind);
    if (!isService) {
        await saveLevels(created.id, businessUnitId, body.stockSettings ?? []);
        for (const entry of Array.isArray(body.openingStock) ? body.openingStock : []) {
            if (!entry || !(Number(entry.quantity) > 0)) continue;
            await receiveStock({ productId: created.id, warehouseId: entry.warehouseId, quantity: entry.quantity, unitCost: entry.unitCost, serials: entry.serials, opening: true, note: "Opening stock" }, actor, ctx);
        }
    }
    return getProduct(created.id, { businessUnitId }, actor, { showCost: await userHasPermission(actor, "pricing.cost.read") });
};

/** Any create field, plus stockSettings for the unit's warehouses. Stock itself moves through movements, never here. */
export const updateProduct = async (id, body = {}, actor, ctx) => {
    const businessUnitId = unitOf(body);
    assertUnitAccess(actor, businessUnitId);
    await assertMayPrice(actor, body);
    const fields = { ...body };
    delete fields.stockSettings;
    delete fields.openingStock;
    delete fields.businessUnitId;
    if (Object.keys(fields).length) await updateEquipment(id, fields, actor, ctx);
    if (body.stockSettings !== undefined) await saveLevels(parseId(id, "product id"), businessUnitId, body.stockSettings);
    return getProduct(id, { businessUnitId }, actor, { showCost: await userHasPermission(actor, "pricing.cost.read") });
};

/** Removes a product whose stock is 0 (409 while any is on hand); one with stock history is deactivated instead (it stays on record). */
export const deleteProduct = async (id, actor, ctx) => {
    const product = await Equipment.findByPk(parseId(id, "product id"));
    if (!product) throw httpError(404, "Product not found");
    const onHand = Number((await StockLevel.sum("onHand", { where: { equipmentId: product.id } })) ?? 0);
    if (onHand > 0)
        throw httpError(409, `"${product.name}" still has ${onHand} in stock. A product can only be deleted once its quantity is 0 — write the stock off, issue it or return it to the supplier first.`);
    const history = await StockMovement.count({ where: { equipmentId: product.id } });
    if (history) {
        await updateEquipment(product.id, { isActive: false }, actor, ctx);
        return { deactivated: true };
    }
    await deleteEquipment(product.id, actor, ctx);
    return { deleted: true };
};

/**
 * The quote builder's price list: every active product as an item with its
 * sales price — { key: "product:<id>", name, unit, category, brands: [{ name, unitPrice }],
 * stock } — the shape the quote builder and the AI quote already read.
 * Out-of-stock products are listed too (quote now, order later), with their
 * free stock in the unit so the screen can say so.
 */
export const priceList = async (query = {}, actor, { showCost = false } = {}) => {
    const businessUnitId = query.businessUnitId ? parseId(query.businessUnitId, "business unit id") : null;
    if (businessUnitId) assertUnitAccess(actor, businessUnitId);
    const rows = await Equipment.findAll({
        where: { isActive: true },
        include: [
            { model: EquipmentCategory, as: "category", attributes: ["id", "name", "kind", "sortOrder"] },
            { model: EquipmentSupplierPrice, as: "supplierPrices", include: [{ model: Supplier, as: "supplier", attributes: ["id", "name", "isActive"] }] },
        ],
        order: [["name", "ASC"], ["brand", "ASC"]],
    });
    const totals = businessUnitId ? await unitStockTotals(businessUnitId) : new Map();
    return rows
        .map((row) => {
            const price = pricingOf(row).salesPrice;
            const variant = [row.brand, row.model].filter(Boolean).join(" ") || row.name;
            const t = totals.get(row.id);
            const service = isServiceProduct(row);
            return {
                key: `product:${row.id}`,
                productId: row.id,
                name: row.name,
                unit: row.unit,
                category: row.category ? { id: row.category.id, name: row.category.name, kind: row.category.kind } : null,
                specifications: row.specifications ?? {},
                trackSerials: Boolean(row.trackSerials),
                unitsPerStockItem: Number(row.unitsPerStockItem) || 1,
                brands: price === null ? [] : [{ name: variant, unitPrice: price, ...(showCost ? { cost: pricingOf(row).cost ?? null } : {}) }],
                stock: service || !businessUnitId ? null : { available: t?.available ?? 0, out: (t?.available ?? 0) <= 0 },
                sortOrder: row.category?.sortOrder ?? 0,
            };
        })
        .filter((item) => item.brands.length)
        .sort((a, b) => a.sortOrder - b.sortOrder || String(a.category?.name).localeCompare(String(b.category?.name)) || a.name.localeCompare(b.name));
};

/** The product a quote line names ("product:<id>"), or null. */
export const productForQuoteKey = async (itemKey) => {
    const match = /^product:(\d+)$/.exec(String(itemKey ?? ""));
    if (!match) return null;
    return Equipment.findByPk(Number(match[1]));
};

/** The Inventory page's figures: ?businessUnitId= → products, low stock, pending write-offs, open and awaiting orders, and stock value (selling price × on hand). */
export const inventorySummary = async (query = {}, actor, { showCost = false } = {}) => {
    const businessUnitId = unitOf(query);
    assertUnitAccess(actor, businessUnitId);
    const totals = await unitStockTotals(businessUnitId);
    let low = 0;
    let out = 0;
    for (const t of totals.values()) {
        if (t.reorderLevel !== null && t.available <= t.reorderLevel) low += 1;
        if (t.onHand > 0 && t.available <= 0) out += 1;
    }
    const [products, pendingWriteOffs, openOrders, awaitingApproval] = await Promise.all([
        Equipment.count({ where: { isActive: true } }),
        StockMovement.count({ where: { businessUnitId, kind: "write_off", status: "pending" } }),
        db.PurchaseOrder.count({ where: { businessUnitId, status: { [Op.in]: ["draft", "sent", "confirmed", "scheduled"] } } }),
        db.PurchaseOrder.count({ where: { businessUnitId, source: "inventory", status: "draft", approvedAt: null } }),
    ]);
    let stockValue;
    if (totals.size) {
        const rows = await Equipment.findAll({
            where: { id: { [Op.in]: [...totals.keys()] } },
            include: [{ model: EquipmentSupplierPrice, as: "supplierPrices", include: [{ model: Supplier, as: "supplier", attributes: ["id", "name", "isActive"] }] }],
        });
        stockValue = Math.round(rows.reduce((s, row) => s + (totals.get(row.id)?.onHand ?? 0) * (pricingOf(row).salesPrice ?? 0), 0) * 100) / 100;
    }
    return { products, lowStock: low, outOfStock: out, pendingWriteOffs, openOrders, awaitingApproval, stockValue: stockValue ?? 0 };
};
