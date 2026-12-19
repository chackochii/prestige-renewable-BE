// A business unit's stock locations: warehouses, vans, site stores. One is the
// default — where stock lands when no other is named. A location holding stock
// or reserved for jobs can be switched off only once it is empty.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { oneLine } from "../../../utils/text.js";
import { assertUnitAccess } from "../../../utils/unitScope.js";
import { WAREHOUSE_KINDS } from "../model/warehouse.js";
import { httpError, loadWarehouse, q3 } from "./shared.js";

const { Warehouse, StockLevel, sequelize } = db;

const present = (w, totals = null) => ({
    id: w.id,
    businessUnitId: w.businessUnitId,
    code: w.code,
    name: w.name,
    kind: w.kind,
    address: w.address ?? null,
    suburb: w.suburb ?? null,
    postcode: w.postcode ?? null,
    state: w.state ?? null,
    isDefault: w.isDefault,
    isActive: w.isActive,
    ...(totals ? { products: totals.products, units: totals.units } : {}),
});

/** ?businessUnitId= &includeInactive=1 → the unit's locations, default first, with how many products and units each holds. */
export const listWarehouses = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const where = { businessUnitId };
    if (!(query.includeInactive === "1" || query.includeInactive === "true")) where.isActive = true;
    const rows = await Warehouse.findAll({ where, order: [["isDefault", "DESC"], ["name", "ASC"]] });
    const levels = rows.length
        ? await StockLevel.findAll({ where: { warehouseId: { [Op.in]: rows.map((r) => r.id) }, onHand: { [Op.gt]: 0 } }, attributes: ["warehouseId", "onHand"], raw: true })
        : [];
    const totals = new Map();
    for (const l of levels) {
        const t = totals.get(l.warehouseId) ?? { products: 0, units: 0 };
        t.products += 1;
        t.units = q3(t.units + Number(l.onHand));
        totals.set(l.warehouseId, t);
    }
    return rows.map((w) => present(w, totals.get(w.id) ?? { products: 0, units: 0 }));
};

const fieldsOf = (body, { partial }) => {
    const out = {};
    if (!partial || body.name !== undefined) {
        out.name = oneLine(body.name, 120);
        if (!out.name) throw httpError(400, "name is required", [{ field: "name", message: "Name the location." }]);
    }
    if (!partial || body.code !== undefined) {
        const code = oneLine(body.code, 30).toUpperCase();
        if (code) out.code = code;
    }
    if (body.kind !== undefined) {
        if (!WAREHOUSE_KINDS.includes(body.kind)) throw httpError(400, `kind must be one of: ${WAREHOUSE_KINDS.join(", ")}`);
        out.kind = body.kind;
    }
    if (body.address !== undefined) out.address = oneLine(body.address, 300) || null;
    if (body.suburb !== undefined) out.suburb = oneLine(body.suburb, 100) || null;
    if (body.state !== undefined) {
        const state = oneLine(body.state, 10).toUpperCase();
        if (state && !["NSW", "ACT", "VIC", "QLD", "SA", "WA", "TAS", "NT"].includes(state)) throw httpError(400, "state must be NSW, ACT, VIC, QLD, SA, WA, TAS or NT", [{ field: "state", message: "Use an Australian state code." }]);
        out.state = state || null;
    }
    if (body.postcode !== undefined) {
        const postcode = oneLine(body.postcode, 10);
        if (postcode && !/^\d{4}$/.test(postcode)) throw httpError(400, "postcode must be 4 digits", [{ field: "postcode", message: "A 4-digit postcode." }]);
        out.postcode = postcode || null;
    }
    return out;
};

const assertCodeFree = async (businessUnitId, code, exceptId = null) => {
    const clash = await Warehouse.findOne({ where: { businessUnitId, code, ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) } });
    if (clash) throw httpError(409, `Code ${code} is already used by ${clash.name}`, [{ field: "code", message: "Pick another code." }]);
};

/** { businessUnitId, name, code?, kind?, address?, isDefault? } → the location. */
export const createWarehouse = async (body = {}, actor) => {
    const businessUnitId = parseId(body.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const fields = fieldsOf(body, { partial: false });
    if (!fields.code) fields.code = `WH-${String((await Warehouse.count({ where: { businessUnitId } })) + 1).padStart(2, "0")}`;
    await assertCodeFree(businessUnitId, fields.code);
    const row = await sequelize.transaction(async (transaction) => {
        const first = !(await Warehouse.count({ where: { businessUnitId, isActive: true }, transaction }));
        const makeDefault = first || body.isDefault === true;
        if (makeDefault) await Warehouse.update({ isDefault: false }, { where: { businessUnitId }, transaction });
        return Warehouse.create({ ...fields, businessUnitId, kind: fields.kind ?? "warehouse", isDefault: makeDefault, isActive: true }, { transaction });
    });
    return present(row);
};

/** { name?, code?, kind?, address?, isDefault?, isActive? }. Switching off needs it empty and not the only active one. */
export const updateWarehouse = async (id, body = {}, actor) => {
    const warehouse = await loadWarehouse(id, actor, { mustBeActive: false });
    const fields = fieldsOf(body, { partial: true });
    if (fields.code) await assertCodeFree(warehouse.businessUnitId, fields.code, warehouse.id);
    await sequelize.transaction(async (transaction) => {
        if (body.isActive === false && warehouse.isActive) {
            const held = await StockLevel.findOne({ where: { warehouseId: warehouse.id, [Op.or]: [{ onHand: { [Op.gt]: 0 } }, { reserved: { [Op.gt]: 0 } }] }, transaction });
            if (held) throw httpError(409, `${warehouse.name} still holds stock — transfer it elsewhere before switching it off`);
            const others = await Warehouse.count({ where: { businessUnitId: warehouse.businessUnitId, isActive: true, id: { [Op.ne]: warehouse.id } }, transaction });
            if (!others) throw httpError(409, "A business unit keeps at least one active location");
            fields.isActive = false;
            if (warehouse.isDefault) {
                fields.isDefault = false;
                const next = await Warehouse.findOne({ where: { businessUnitId: warehouse.businessUnitId, isActive: true, id: { [Op.ne]: warehouse.id } }, order: [["id", "ASC"]], transaction });
                await next.update({ isDefault: true }, { transaction });
            }
        } else if (body.isActive === true) fields.isActive = true;
        if (body.isDefault === true && !warehouse.isDefault) {
            if (fields.isActive === false || (!warehouse.isActive && fields.isActive !== true)) throw httpError(409, "Only an active location can be the default");
            await Warehouse.update({ isDefault: false }, { where: { businessUnitId: warehouse.businessUnitId }, transaction });
            fields.isDefault = true;
        }
        if (!Object.keys(fields).length) throw httpError(400, "Nothing to change");
        await warehouse.update(fields, { transaction });
    });
    return present(await Warehouse.findByPk(warehouse.id));
};
