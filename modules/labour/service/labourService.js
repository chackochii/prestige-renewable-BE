// The Labour & Service list: a flat, priced list of labour and other services
// (installation, design, an electrician's time), kept on its own sidebar page and
// offered in the quote's item picker.
//
// They are ordinary products (the equipment rows) in a category of kind "service",
// so quote lines, the price list, invoicing and the job's materials list read them
// as they read any product; they are quoted, never stocked. This service only lets
// the list be kept without the inventory: each item has a name, category, unit, a
// variant (brand) and one sales price (ex GST).
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { createEquipment, getEquipment, listEquipment, updateEquipment } from "../../equipment/service/equipmentService.js";
import { listCategories } from "../../equipment/service/categoryService.js";

const { Equipment, EquipmentCategory } = db;

const KIND = "service";

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });

/** The categories items can go in: &includeInactive=1 */
export const listLabourCategories = async (query = {}) => listCategories({ kind: KIND, includeInactive: query.includeInactive });

/** ?search= &categoryId= &includeInactive=1 &page= &pageSize= → the items with their sales price. */
export const listLabourItems = async (query = {}, { showCost = false } = {}) => listEquipment({ ...query, kind: KIND }, { showCost });

const assertLabourCategory = async (categoryId) => {
    const category = await EquipmentCategory.findByPk(parseId(categoryId, "category id"));
    if (!category) throw httpError(400, "That category does not exist", [{ field: "categoryId", message: "Pick a category." }]);
    if (category.kind !== KIND) throw httpError(400, `"${category.name}" is for stocked products - use a labour or service category here`, [{ field: "categoryId", message: "Pick a labour or service category." }]);
    if (!category.isActive) throw httpError(400, `"${category.name}" is switched off`, [{ field: "categoryId", message: "That category is switched off." }]);
};

const price = (value) => {
    const n = Number(value);
    if (value === "" || value === null || value === undefined || !Number.isFinite(n) || n <= 0 || n > 10000000) throw httpError(400, "Enter the sales price (above 0)", [{ field: "salesPrice", message: "Enter a price above 0." }]);
    return Math.round(n * 100) / 100;
};

const fieldsOf = (body) => {
    const out = {};
    for (const key of ["name", "brand", "unit", "description", "sku"]) if (body[key] !== undefined) out[key] = body[key];
    return out;
};

/** { name, categoryId, salesPrice, unit?, brand?, description?, sku? } → the item. */
export const createLabourItem = async (body = {}, actor, ctx) => {
    if (!String(body.name ?? "").trim()) throw httpError(400, "Name the item", [{ field: "name", message: "Name the item." }]);
    await assertLabourCategory(body.categoryId);
    const created = await createEquipment({ ...fieldsOf(body), categoryId: body.categoryId, salesPriceOverride: price(body.salesPrice) }, actor, ctx);
    return getEquipment(created.id, { showCost: false });
};

const loadLabourItem = async (id) => {
    const row = await Equipment.findByPk(parseId(id, "item id"), { include: [{ model: EquipmentCategory, as: "category", attributes: ["id", "kind"] }] });
    if (!row || row.category?.kind !== KIND) throw httpError(404, "Item not found");
    return row;
};

/** Any of the create fields, and isActive to take an item off the list or put it back. */
export const updateLabourItem = async (id, body = {}, actor, ctx) => {
    const row = await loadLabourItem(id);
    const fields = fieldsOf(body);
    if (fields.name !== undefined && !String(fields.name).trim()) throw httpError(400, "Name the item", [{ field: "name", message: "Name the item." }]);
    if (body.categoryId !== undefined) {
        await assertLabourCategory(body.categoryId);
        fields.categoryId = body.categoryId;
    }
    if (body.salesPrice !== undefined) fields.salesPriceOverride = price(body.salesPrice);
    if (body.isActive !== undefined) fields.isActive = Boolean(body.isActive);
    if (!Object.keys(fields).length) throw httpError(400, "Nothing to change");
    await updateEquipment(row.id, fields, actor, ctx);
    return getEquipment(row.id, { showCost: false });
};

/** Takes the item off the list (the quotes that name it keep it). Put back with isActive: true. */
export const removeLabourItem = async (id, actor, ctx) => {
    const row = await loadLabourItem(id);
    await updateEquipment(row.id, { isActive: false }, actor, ctx);
    return { removed: true };
};
