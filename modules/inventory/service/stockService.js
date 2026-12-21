// Stock: every change to what a warehouse holds goes through here, as a
// movement written in the same transaction as the level it changes — so the
// numbers on screen always have their history behind them.
//
//  - receipt / opening / return add stock; issue (to a job), transfer, a
//    downward adjustment and a write-off take it away. Stock reserved for a job
//    cannot be taken by anything but that job's issue.
//  - A product with track_serials names the units moving, one serial each;
//    the serial follows the unit (in stock here, issued to that job, written off).
//  - A write-off waits as "pending" until someone with inventory.approve —
//    not the person who asked (ADM excepted) — approves it; only then does stock drop.
//  - Reservations hold stock for a job's BOQ line until it is issued.
//  - Falling to a reorder level tells the unit's stock managers (inventory.create).
import crypto from "node:crypto";
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { pagingOf } from "../../../utils/pagination.js";
import { multiLine, oneLine } from "../../../utils/text.js";
import { assertUnitAccess, canAccessUnit } from "../../../utils/unitScope.js";
import { usersWithPermissionIn } from "../../../utils/permissionHolders.js";
import logger from "../../../utils/logger.js";
import { notify } from "../../notification/service/notificationService.js";
import { SUPER_ROLE_CODE } from "../../role/service/roleService.js";
import { recordActivity } from "../../activity/service/activityService.js";
import { cleanSerials, defaultWarehouse, httpError, loadStockProduct, loadWarehouse, positiveQty, productLabel, q3, stockUnitOf } from "./shared.js";
import { jobBrief, jobStockStatus, jobStockStatuses, supplyJobBriefs, supplyJobsPage } from "./jobStockService.js";

const { StockLevel, StockMovement, StockReservation, SerialNumber, Warehouse, Equipment, Opportunity, ProcurementJob, PurchaseOrder, User, sequelize } = db;

export const WRITE_OFF_REASONS = ["damaged", "faulty", "lost", "expired", "returned_to_supplier", "other"];
export const ADJUSTMENT_REASONS = ["stock_count", "found", "lost", "correction", "other"];
const isSuperAdmin = (user) => Array.isArray(user?.roles) && user.roles.includes(SUPER_ROLE_CODE);
const fmt = (n) => String(q3(n));

// ---- Levels and serials ---------------------------------------------------------------

/** The level row for a product in a warehouse, made if missing, locked for this transaction. */
const lockLevel = async (equipmentId, warehouseId, transaction) => {
    await StockLevel.findOrCreate({ where: { equipmentId, warehouseId }, defaults: { equipmentId, warehouseId, onHand: 0, reserved: 0 }, transaction });
    return StockLevel.findOne({ where: { equipmentId, warehouseId }, transaction, lock: transaction.LOCK.UPDATE });
};

const freeOf = (level) => q3(Number(level.onHand) - Number(level.reserved));

/**
 * A serialised product moves whole units. Serial numbers are named where they
 * are known — up to one per unit; units counted without one are still counted
 * and can be given theirs later.
 */
const serialsFor = (product, quantity, serials, verb) => {
    if (!product.trackSerials) return [];
    if (!Number.isInteger(quantity)) throw httpError(400, `${productLabel(product)} is counted by serial number — ${verb} whole units`);
    if (serials.length > quantity)
        throw httpError(400, `${serials.length} serial numbers given for ${quantity} unit${quantity === 1 ? "" : "s"} of ${productLabel(product)} — at most one per unit`, [
            { field: "serials", message: `At most ${quantity} serial number${quantity === 1 ? "" : "s"}.` },
        ]);
    return serials;
};

/** New units arriving: their serials must not be on record yet. */
const addSerials = async ({ product, warehouse, serials, purchaseOrderId = null, transaction }) => {
    if (!serials.length) return;
    const taken = await SerialNumber.findAll({ where: { equipmentId: product.id, serial: { [Op.in]: serials } }, attributes: ["serial", "status"], transaction });
    if (taken.length)
        throw httpError(409, `Already on record for ${productLabel(product)}: ${taken.map((s) => `${s.serial} (${s.status.replace("_", " ")})`).join(", ")} — a unit coming back from a job is a return`);
    const now = new Date();
    await SerialNumber.bulkCreate(
        serials.map((serial) => ({ businessUnitId: warehouse.businessUnitId, equipmentId: product.id, serial, status: "in_stock", warehouseId: warehouse.id, purchaseOrderId, receivedAt: now })),
        { transaction }
    );
};

/** Units leaving a warehouse: each serial must be in stock there. */
const takeSerials = async ({ product, warehouse, serials, transaction }) => {
    if (!serials.length) return [];
    const rows = await SerialNumber.findAll({ where: { equipmentId: product.id, serial: { [Op.in]: serials } }, transaction, lock: transaction.LOCK.UPDATE });
    const bySerial = new Map(rows.map((r) => [r.serial, r]));
    const missing = serials.filter((s) => {
        const row = bySerial.get(s);
        return !row || row.status !== "in_stock" || row.warehouseId !== warehouse.id;
    });
    if (missing.length) throw httpError(409, `Not in stock at ${warehouse.name}: ${missing.join(", ")}`);
    return rows;
};

/**
 * Writes one movement and applies it to the level, inside `transaction`.
 * fromReserved: how much of an outgoing quantity was reserved (an issue
 * against a job's reservation) — the reservation's hold drops with it.
 * Anything else going out can only take free stock.
 */
const post = async ({ product, warehouse, kind, quantity, unitCost = null, opportunityId = null, purchaseOrderId = null, transferGroup = null, serials = [], reason = null, note = null, fromReserved = 0, actor, transaction }) => {
    const level = await lockLevel(product.id, warehouse.id, transaction);
    const onHand = q3(Number(level.onHand) + quantity);
    const reserved = Math.max(0, q3(Number(level.reserved) - fromReserved));
    if (onHand < 0) throw httpError(409, `Only ${fmt(level.onHand)} ${stockUnitOf(product)} of ${productLabel(product)} at ${warehouse.name}`);
    if (quantity < 0 && onHand < reserved)
        throw httpError(409, `Only ${fmt(freeOf(level))} ${stockUnitOf(product)} of ${productLabel(product)} are free at ${warehouse.name} — the rest is reserved for jobs`);
    await level.update({ onHand, reserved }, { transaction });
    return StockMovement.create(
        {
            businessUnitId: warehouse.businessUnitId,
            equipmentId: product.id,
            warehouseId: warehouse.id,
            kind,
            quantity,
            unitCost,
            status: "posted",
            opportunityId,
            purchaseOrderId,
            transferGroup,
            serials,
            reason,
            note,
            createdById: actor?.id ?? null,
        },
        { transaction }
    );
};

/** Below its reorder level after a change: the unit's stock managers hear (once a day per product and warehouse). */
const checkLowStock = async (productId, warehouseId) => {
    try {
        const level = await StockLevel.findOne({
            where: { equipmentId: productId, warehouseId },
            include: [
                { model: Equipment, as: "product", attributes: ["id", "name", "brand", "model", "unit", "unitsPerStockItem"] },
                { model: Warehouse, as: "warehouse", attributes: ["id", "name", "businessUnitId"] },
            ],
        });
        if (!level || level.reorderLevel === null || level.reorderLevel === undefined) return;
        const free = freeOf(level);
        if (free > Number(level.reorderLevel)) return;
        const holders = await usersWithPermissionIn(level.warehouse.businessUnitId, "inventory.create");
        if (!holders.length) return;
        await notify({
            event: "inventory.low_stock",
            title: `Low stock: ${productLabel(level.product)} at ${level.warehouse.name}`,
            body: `${fmt(free)} ${stockUnitOf(level.product)} free (reorder level ${fmt(level.reorderLevel)}). Order more from Procurement → To order.`,
            userIds: holders.map((u) => u.id),
            businessUnitId: level.warehouse.businessUnitId,
            dedupeKey: `low-stock:${level.id}:${new Date().toISOString().slice(0, 10)}`,
        });
    } catch (err) {
        logger.warn(`Low-stock check failed for product ${productId} — ${err.message}`);
    }
};

const loadJobInUnit = async (opportunityId, businessUnitId, { transaction = null } = {}) => {
    const job = await Opportunity.findByPk(parseId(opportunityId, "job (opportunity) id"), { attributes: ["id", "number", "businessUnitId", "stage", "lifecycle"], transaction });
    if (!job || job.businessUnitId !== businessUnitId) throw httpError(400, "That job is not in this warehouse's business unit");
    return job;
};

const unitWarehouse = async (body, actor, transaction) => {
    if (body.warehouseId) return loadWarehouse(body.warehouseId, actor, { transaction });
    if (!body.businessUnitId) throw httpError(400, "Name the warehouse (warehouseId) or the business unit (businessUnitId)");
    const businessUnitId = parseId(body.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    return defaultWarehouse(businessUnitId, { transaction });
};

const optionalCost = (value) => {
    if (value === undefined || value === null || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw httpError(400, "unitCost must be an amount of 0 or more");
    return Math.round(n * 100) / 100;
};

const activity = (actor, ctx, movement, product, action) =>
    recordActivity({
        actor,
        ctx,
        businessUnitId: movement.businessUnitId,
        entityType: "stock",
        entityId: movement.id,
        entityLabel: productLabel(product),
        action,
        meta: { kind: movement.kind, quantity: Number(movement.quantity), warehouseId: movement.warehouseId, opportunityId: movement.opportunityId ?? undefined },
    }).catch(() => {});

// ---- Recording stock -----------------------------------------------------------------

/**
 * Stock coming in without an order (a delivery booked elsewhere, stock found,
 * the opening count): { productId, warehouseId? | businessUnitId, quantity,
 * unitCost?, serials?, note?, opening? }.
 */
export const receiveStock = async (body = {}, actor, ctx) => {
    const product = await loadStockProduct(body.productId);
    const quantity = positiveQty(body.quantity);
    const serials = serialsFor(product, quantity, cleanSerials(body.serials), "receive");
    const movement = await sequelize.transaction(async (transaction) => {
        const warehouse = await unitWarehouse(body, actor, transaction);
        await addSerials({ product, warehouse, serials, transaction });
        return post({
            product,
            warehouse,
            kind: body.opening === true ? "opening" : "receipt",
            quantity,
            unitCost: optionalCost(body.unitCost),
            serials,
            note: multiLine(body.note, 2000) || null,
            actor,
            transaction,
        });
    });
    await activity(actor, ctx, movement, product, "received");
    return presentMovement(await loadMovement(movement.id));
};

/**
 * Stock out to a job: { productId, warehouseId, opportunityId, quantity, serials?, note? }.
 * What the job has reserved in that warehouse goes first; any more must be free stock.
 */
export const issueToJob = async (body = {}, actor, ctx) => {
    const product = await loadStockProduct(body.productId);
    const quantity = positiveQty(body.quantity);
    const serials = serialsFor(product, quantity, cleanSerials(body.serials), "issue");
    const movement = await sequelize.transaction(async (transaction) => {
        const warehouse = await loadWarehouse(body.warehouseId, actor, { transaction });
        const job = await loadJobInUnit(body.opportunityId, warehouse.businessUnitId, { transaction });
        return issueCore({ product, warehouse, job, quantity, serials, note: multiLine(body.note, 2000) || null, actor, transaction });
    });
    await activity(actor, ctx, movement, product, "issued");
    await checkLowStock(product.id, movement.warehouseId);
    return presentMovement(await loadMovement(movement.id));
};

/** The issue itself, inside the caller's transaction: takes the job's holds in that warehouse first, then free stock. */
const issueCore = async ({ product, warehouse, job, quantity, serials, note = null, actor, transaction }) => {
    const holds = await StockReservation.findAll({
        where: { opportunityId: job.id, equipmentId: product.id, warehouseId: warehouse.id, status: "active" },
        order: [["id", "ASC"]],
        transaction,
        lock: transaction.LOCK.UPDATE,
    });
    let left = quantity;
    let fromReserved = 0;
    for (const hold of holds) {
        if (left <= 0) break;
        const open = q3(Number(hold.quantity) - Number(hold.issuedQty));
        const take = Math.min(open, left);
        if (take <= 0) continue;
        const issuedQty = q3(Number(hold.issuedQty) + take);
        await hold.update({ issuedQty, status: issuedQty >= Number(hold.quantity) ? "issued" : "active" }, { transaction });
        fromReserved = q3(fromReserved + take);
        left = q3(left - take);
    }
    const rows = await takeSerials({ product, warehouse, serials, transaction });
    const now = new Date();
    for (const row of rows) await row.update({ status: "issued", warehouseId: null, opportunityId: job.id, issuedAt: now }, { transaction });
    return post({ product, warehouse, kind: "issue", quantity: -quantity, opportunityId: job.id, serials, note, fromReserved, actor, transaction });
};

/** Unused stock back from a job: { productId, warehouseId, opportunityId, quantity, serials?, note? }. */
export const returnFromJob = async (body = {}, actor, ctx) => {
    const product = await loadStockProduct(body.productId);
    const quantity = positiveQty(body.quantity);
    const serials = serialsFor(product, quantity, cleanSerials(body.serials), "return");
    const movement = await sequelize.transaction(async (transaction) => {
        const warehouse = await loadWarehouse(body.warehouseId, actor, { transaction });
        const job = await loadJobInUnit(body.opportunityId, warehouse.businessUnitId, { transaction });
        const issuedNet = -Number(
            (await StockMovement.sum("quantity", { where: { opportunityId: job.id, equipmentId: product.id, kind: { [Op.in]: ["issue", "return"] }, status: "posted" }, transaction })) ?? 0
        );
        if (quantity > q3(issuedNet)) throw httpError(409, `Only ${fmt(issuedNet)} ${stockUnitOf(product)} of ${productLabel(product)} went to ${job.number}`);
        if (serials.length) {
            const rows = await SerialNumber.findAll({ where: { equipmentId: product.id, serial: { [Op.in]: serials } }, transaction, lock: transaction.LOCK.UPDATE });
            const bySerial = new Map(rows.map((r) => [r.serial, r]));
            const wrong = serials.filter((s) => bySerial.get(s)?.status !== "issued" || bySerial.get(s)?.opportunityId !== job.id);
            if (wrong.length) throw httpError(409, `Not issued to ${job.number}: ${wrong.join(", ")}`);
            for (const row of rows) await row.update({ status: "in_stock", warehouseId: warehouse.id, opportunityId: null, issuedAt: null }, { transaction });
        }
        return post({ product, warehouse, kind: "return", quantity, opportunityId: job.id, serials, note: multiLine(body.note, 2000) || null, actor, transaction });
    });
    await activity(actor, ctx, movement, product, "returned");
    return presentMovement(await loadMovement(movement.id));
};

/** Free stock from one warehouse to another in the same unit: { productId, fromWarehouseId, toWarehouseId, quantity, serials?, note? }. */
export const transferStock = async (body = {}, actor, ctx) => {
    const product = await loadStockProduct(body.productId);
    const quantity = positiveQty(body.quantity);
    const serials = serialsFor(product, quantity, cleanSerials(body.serials), "transfer");
    const [out] = await sequelize.transaction(async (transaction) => {
        const from = await loadWarehouse(body.fromWarehouseId, actor, { transaction });
        const to = await loadWarehouse(body.toWarehouseId, actor, { transaction });
        if (from.id === to.id) throw httpError(400, "Pick two different warehouses");
        if (from.businessUnitId !== to.businessUnitId) throw httpError(400, "Stock moves between the warehouses of one business unit only");
        const rows = await takeSerials({ product, warehouse: from, serials, transaction });
        for (const row of rows) await row.update({ warehouseId: to.id }, { transaction });
        const group = crypto.randomUUID();
        const note = multiLine(body.note, 2000) || null;
        const a = await post({ product, warehouse: from, kind: "transfer_out", quantity: -quantity, transferGroup: group, serials, note, actor, transaction });
        const b = await post({ product, warehouse: to, kind: "transfer_in", quantity, transferGroup: group, serials, note, actor, transaction });
        return [a, b];
    });
    await activity(actor, ctx, out, product, "transferred");
    await checkLowStock(product.id, out.warehouseId);
    return presentMovement(await loadMovement(out.id));
};

/**
 * A stock count or correction: { productId, warehouseId, countedQty, reason?, note?, serials? }
 * — the difference from what is on record is posted. Counting below what jobs
 * have reserved is refused (release the reservation first). A serialised
 * product names the units found (more) or missing (fewer).
 */
export const adjustStock = async (body = {}, actor, ctx) => {
    const product = await loadStockProduct(body.productId);
    const counted = Number(body.countedQty);
    if (!Number.isFinite(counted) || counted < 0) throw httpError(400, "countedQty must be the quantity counted (0 or more)");
    const reason = ADJUSTMENT_REASONS.includes(body.reason) ? body.reason : "stock_count";
    const result = await sequelize.transaction(async (transaction) => {
        const warehouse = await loadWarehouse(body.warehouseId, actor, { transaction });
        const level = await lockLevel(product.id, warehouse.id, transaction);
        const delta = q3(counted - Number(level.onHand));
        if (delta === 0) throw httpError(400, `${warehouse.name} already holds ${fmt(counted)} ${stockUnitOf(product)} — nothing to adjust`);
        const serials = serialsFor(product, Math.abs(delta), cleanSerials(body.serials), "count");
        if (delta > 0) await addSerials({ product, warehouse, serials, transaction });
        else for (const row of await takeSerials({ product, warehouse, serials, transaction })) await row.update({ status: "written_off", warehouseId: null, note: "Missing at a stock count" }, { transaction });
        return post({ product, warehouse, kind: "adjustment", quantity: delta, serials, reason, note: multiLine(body.note, 2000) || null, actor, transaction });
    });
    await activity(actor, ctx, result, product, "adjusted");
    await checkLowStock(product.id, result.warehouseId);
    return presentMovement(await loadMovement(result.id));
};

// ---- Write-offs ------------------------------------------------------------------------

/**
 * Asks to write stock off: { productId, warehouseId, quantity, reason, note?, serials? }.
 * Nothing leaves stock yet — the request waits for approval; the approvers hear.
 */
export const requestWriteOff = async (body = {}, actor, ctx) => {
    const product = await loadStockProduct(body.productId);
    const quantity = positiveQty(body.quantity);
    if (!WRITE_OFF_REASONS.includes(body.reason))
        throw httpError(400, `reason must be one of: ${WRITE_OFF_REASONS.join(", ")}`, [{ field: "reason", message: "Say why it is written off." }]);
    const serials = serialsFor(product, quantity, cleanSerials(body.serials), "write off");
    const movement = await sequelize.transaction(async (transaction) => {
        const warehouse = await loadWarehouse(body.warehouseId, actor, { transaction });
        const level = await lockLevel(product.id, warehouse.id, transaction);
        if (quantity > freeOf(level)) throw httpError(409, `Only ${fmt(freeOf(level))} ${stockUnitOf(product)} of ${productLabel(product)} are free at ${warehouse.name}`);
        await takeSerials({ product, warehouse, serials, transaction });
        return StockMovement.create(
            {
                businessUnitId: warehouse.businessUnitId,
                equipmentId: product.id,
                warehouseId: warehouse.id,
                kind: "write_off",
                quantity: -quantity,
                status: "pending",
                serials,
                reason: body.reason,
                note: multiLine(body.note, 2000) || null,
                createdById: actor?.id ?? null,
            },
            { transaction }
        );
    });
    await activity(actor, ctx, movement, product, "write_off_requested");
    try {
        const approvers = (await usersWithPermissionIn(movement.businessUnitId, "inventory.approve")).filter((u) => u.id !== actor?.id);
        if (approvers.length)
            await notify({
                event: "inventory.write_off.requested",
                title: `Write-off to approve: ${fmt(quantity)} ${stockUnitOf(product)} of ${productLabel(product)}`,
                body: `${actor?.name ?? "Someone"} asks to write off ${fmt(quantity)} ${stockUnitOf(product)} (${body.reason.replace(/_/g, " ")}). Open Inventory → Movements to approve or reject it.`,
                userIds: approvers.map((u) => u.id),
                businessUnitId: movement.businessUnitId,
                dedupeKey: `write-off:${movement.id}`,
                actor,
            });
    } catch (err) {
        logger.warn(`Write-off ${movement.id}: approvers not notified — ${err.message}`);
    }
    return presentMovement(await loadMovement(movement.id));
};

/** { outcome: approved | rejected, reason? } on a pending write-off. Approving takes the stock out then. */
export const decideWriteOff = async (id, body = {}, actor, ctx) => {
    const outcome = body.outcome;
    if (!["approved", "rejected"].includes(outcome)) throw httpError(400, "outcome must be approved or rejected");
    const pending = await StockMovement.findByPk(parseId(id, "movement id"));
    if (!pending || !canAccessUnit(actor, pending.businessUnitId)) throw httpError(404, "Movement not found");
    if (pending.kind !== "write_off" || pending.status !== "pending") throw httpError(409, "Only a write-off waiting for approval can be decided");
    if (!isSuperAdmin(actor) && Number(pending.createdById) === Number(actor?.id))
        throw httpError(403, "You asked for this write-off — someone else with inventory approval has to decide it");
    const product = await loadStockProduct(pending.equipmentId);
    if (outcome === "rejected") {
        const reason = multiLine(body.reason, 2000);
        if (!reason) throw httpError(400, "Say why the write-off is rejected", [{ field: "reason", message: "The person who asked needs to know." }]);
        await pending.update({ status: "rejected", approvedById: actor.id, approvedAt: new Date(), rejectionReason: reason });
    } else {
        await sequelize.transaction(async (transaction) => {
            const row = await StockMovement.findByPk(pending.id, { transaction, lock: transaction.LOCK.UPDATE });
            if (row.status !== "pending") throw httpError(409, "This write-off was decided meanwhile");
            const warehouse = await loadWarehouse(row.warehouseId, null, { transaction, mustBeActive: false });
            const level = await lockLevel(product.id, warehouse.id, transaction);
            const onHand = q3(Number(level.onHand) + Number(row.quantity));
            if (onHand < Number(level.reserved))
                throw httpError(409, `Only ${fmt(freeOf(level))} ${stockUnitOf(product)} are free at ${warehouse.name} now — the rest is reserved for jobs`);
            await level.update({ onHand }, { transaction });
            for (const serial of await takeSerials({ product, warehouse, serials: Array.isArray(row.serials) ? row.serials : [], transaction }))
                await serial.update({ status: "written_off", warehouseId: null, note: `Written off (${row.reason})` }, { transaction });
            await row.update({ status: "posted", approvedById: actor.id, approvedAt: new Date() }, { transaction });
        });
    }
    await activity(actor, ctx, pending, product, outcome === "approved" ? "write_off_approved" : "write_off_rejected");
    if (pending.createdById)
        await notify({
            event: "inventory.write_off.decided",
            title: `Write-off ${outcome}: ${productLabel(product)}`,
            body:
                outcome === "approved"
                    ? `${actor.name} approved writing off ${fmt(-Number(pending.quantity))} ${stockUnitOf(product)}.`
                    : `${actor.name} rejected the write-off: ${multiLine(body.reason, 300)}`,
            userIds: [pending.createdById],
            businessUnitId: pending.businessUnitId,
            actor,
        }).catch(() => {});
    if (outcome === "approved") await checkLowStock(product.id, pending.warehouseId);
    return presentMovement(await loadMovement(pending.id));
};

// ---- Reservations for jobs ---------------------------------------------------------------

const loadJobForStock = async (opportunityId, actor, { transaction = null } = {}) => {
    const job = await Opportunity.findByPk(parseId(opportunityId, "job (opportunity) id"), { transaction });
    if (!job || !canAccessUnit(actor, job.businessUnitId)) throw httpError(404, "Job not found");
    const row = await ProcurementJob.findOne({ where: { opportunityId: job.id }, transaction });
    if (!row) throw httpError(409, `${job.number} has no BOQ yet — it gets one when it reaches product allocation`);
    return { job, row };
};

/**
 * Holds free stock for a job's BOQ lines: { boqKey?, warehouseId? } — one line
 * or all of them; from the warehouse given, else the default warehouse first
 * and then the others. Each line takes what it still needs (needed − issued −
 * reserved), as far as stock allows. → the job's stock picture.
 */
export const reserveForJob = async (opportunityId, body = {}, actor, ctx) => {
    const { job, row } = await loadJobForStock(opportunityId, actor);
    const boq = Array.isArray(row.boq) ? row.boq : [];
    const made = [];
    await sequelize.transaction(async (transaction) => {
        const status = await jobStockStatus(job, boq, { transaction });
        const warehouses = body.warehouseId
            ? [await loadWarehouse(body.warehouseId, actor, { transaction })]
            : await Warehouse.findAll({ where: { businessUnitId: job.businessUnitId, isActive: true }, order: [["isDefault", "DESC"], ["id", "ASC"]], transaction });
        if (body.warehouseId && warehouses[0].businessUnitId !== job.businessUnitId) throw httpError(400, "That warehouse is in another business unit");
        for (const line of status.lines) {
            if (body.boqKey && line.key !== body.boqKey) continue;
            let need = q3(line.needed - line.issued - line.reserved);
            for (const warehouse of warehouses) {
                if (need <= 0) break;
                const level = await lockLevel(line.productId, warehouse.id, transaction);
                const take = Math.min(need, freeOf(level));
                if (take <= 0) continue;
                await level.update({ reserved: q3(Number(level.reserved) + take) }, { transaction });
                made.push(
                    await StockReservation.create(
                        { businessUnitId: job.businessUnitId, opportunityId: job.id, boqKey: line.key, equipmentId: line.productId, warehouseId: warehouse.id, quantity: take, createdById: actor?.id ?? null },
                        { transaction }
                    )
                );
                need = q3(need - take);
            }
        }
    });
    if (made.length)
        await recordActivity({
            actor,
            ctx,
            businessUnitId: job.businessUnitId,
            entityType: "lead",
            entityId: job.id,
            entityLabel: job.number,
            action: "stock_reserved",
            meta: { reservations: made.length },
        }).catch(() => {});
    return { reservedNow: made.length, ...(await jobStock(job.id, actor)) };
};

/**
 * Procurement's "secure": takes a BOQ line's stock out of the warehouses the
 * user picked and issues it to the job — { boqKey, allocations: [{ warehouseId,
 * quantity }] }. Nothing is reserved first: the stock leaves on hand at once.
 * A line may be split (6 from one warehouse, 4 from another); each quantity
 * must be free there, and together they may not exceed what the line still
 * needs. Serialised products send the oldest serials in stock at each warehouse.
 * → the job's stock picture.
 */
export const reserveFromWarehouses = async (opportunityId, body = {}, actor, ctx) => {
    const { job, row } = await loadJobForStock(opportunityId, actor);
    if (!body.boqKey) throw httpError(400, "Say which BOQ line (boqKey)");
    const picked = new Map();
    for (const a of Array.isArray(body.allocations) ? body.allocations : []) {
        const warehouseId = parseId(a?.warehouseId, "warehouseId");
        picked.set(warehouseId, q3((picked.get(warehouseId) ?? 0) + positiveQty(a?.quantity, "allocation quantity")));
    }
    if (!picked.size) throw httpError(400, "Pick at least one warehouse and a quantity", [{ field: "allocations", message: "Pick a warehouse and how many." }]);
    const made = [];
    let product = null;
    await sequelize.transaction(async (transaction) => {
        const status = await jobStockStatus(job, Array.isArray(row.boq) ? row.boq : [], { transaction });
        const line = status.lines.find((l) => l.key === String(body.boqKey));
        if (!line) throw httpError(400, `"${body.boqKey}" is not a stocked product line on ${job.number}`);
        const stillNeeded = Math.max(0, q3(line.needed - line.issued - line.reserved));
        const total = q3([...picked.values()].reduce((s, n) => s + n, 0));
        if (total > stillNeeded) throw httpError(409, `${line.product.label}: ${fmt(stillNeeded)} ${line.product.unit} still to secure, not ${fmt(total)}`);
        product = await loadStockProduct(line.productId);
        for (const [warehouseId, quantity] of picked) {
            const warehouse = await loadWarehouse(warehouseId, actor, { transaction });
            if (warehouse.businessUnitId !== job.businessUnitId) throw httpError(400, `${warehouse.name} is in another business unit`);
            const level = await lockLevel(line.productId, warehouse.id, transaction);
            if (quantity > freeOf(level)) throw httpError(409, `Only ${fmt(freeOf(level))} ${line.product.unit} of ${line.product.label} are free at ${warehouse.name}`);
            let serials = [];
            if (product.trackSerials) {
                if (!Number.isInteger(quantity)) throw httpError(400, `${line.product.label} is counted by serial number — secure whole units`);
                const units = await SerialNumber.findAll({ where: { equipmentId: product.id, warehouseId: warehouse.id, status: "in_stock" }, order: [["id", "ASC"]], limit: quantity, transaction });
                serials = units.map((u) => u.serial);
            }
            made.push(await issueCore({ product, warehouse, job, quantity, serials, note: `Secured in product allocation for ${line.key}`, actor, transaction }));
        }
    });
    for (const m of made) await checkLowStock(m.equipmentId, m.warehouseId);
    await recordActivity({ actor, ctx, businessUnitId: job.businessUnitId, entityType: "lead", entityId: job.id, entityLabel: job.number, action: "stock_issued", meta: { movements: made.length, boqKey: body.boqKey } }).catch(() => {});
    return jobStock(job.id, actor);
};

/**
 * Puts a BOQ line's issued stock back where it came from (before the job
 * moves past procurement): { boqKey } → the job's stock picture. Serialised
 * units go back with the serials that left.
 */
export const returnLineToStock = async (opportunityId, body = {}, actor, ctx) => {
    const { job, row } = await loadJobForStock(opportunityId, actor);
    if (!body.boqKey) throw httpError(400, "Say which BOQ line (boqKey)");
    await sequelize.transaction(async (transaction) => {
        const status = await jobStockStatus(job, Array.isArray(row.boq) ? row.boq : [], { transaction });
        const line = status.lines.find((l) => l.key === String(body.boqKey));
        if (!line) throw httpError(400, `"${body.boqKey}" is not a stocked product line on ${job.number}`);
        if (line.issued <= 0) throw httpError(409, `Nothing of ${line.product.label} has been taken for ${job.number}`);
        const product = await loadStockProduct(line.productId);
        const moves = await StockMovement.findAll({
            where: { opportunityId: job.id, equipmentId: product.id, kind: { [Op.in]: ["issue", "return"] }, status: "posted" },
            order: [["id", "DESC"]],
            transaction,
        });
        const net = new Map(); // warehouse id → still out
        for (const m of moves) net.set(m.warehouseId, q3((net.get(m.warehouseId) ?? 0) - Number(m.quantity)));
        let left = line.issued;
        for (const [warehouseId, out] of net) {
            if (left <= 0) break;
            const take = Math.min(out, left);
            if (take <= 0) continue;
            const warehouse = await loadWarehouse(warehouseId, actor, { transaction, mustBeActive: false });
            let serials = [];
            if (product.trackSerials) {
                const units = await SerialNumber.findAll({ where: { equipmentId: product.id, status: "issued", opportunityId: job.id, serial: { [Op.in]: moves.filter((m) => m.warehouseId === warehouseId && Number(m.quantity) < 0).flatMap((m) => m.serials ?? []) } }, order: [["id", "DESC"]], limit: take, transaction });
                serials = units.map((u) => u.serial);
                for (const unit of units) await unit.update({ status: "in_stock", warehouseId: warehouse.id, opportunityId: null, issuedAt: null }, { transaction });
            }
            await post({ product, warehouse, kind: "return", quantity: take, opportunityId: job.id, serials, note: `Taken back in product allocation from ${line.key}`, actor, transaction });
            left = q3(left - take);
        }
    });
    await recordActivity({ actor, ctx, businessUnitId: job.businessUnitId, entityType: "lead", entityId: job.id, entityLabel: job.number, action: "stock_returned", meta: { boqKey: body.boqKey } }).catch(() => {});
    return jobStock(job.id, actor);
};

/** Lets go of a job's holds: { boqKey?, reservationId? } — one hold, one line or all. What was already issued stays issued. */
export const releaseForJob = async (opportunityId, body = {}, actor) => {
    const { job } = await loadJobForStock(opportunityId, actor);
    await sequelize.transaction(async (transaction) => {
        const holds = await StockReservation.findAll({
            where: {
                opportunityId: job.id,
                status: "active",
                ...(body.boqKey ? { boqKey: String(body.boqKey) } : {}),
                ...(body.reservationId ? { id: parseId(body.reservationId, "reservationId") } : {}),
            },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });
        for (const hold of holds) {
            const open = q3(Number(hold.quantity) - Number(hold.issuedQty));
            if (open > 0) {
                const level = await lockLevel(hold.equipmentId, hold.warehouseId, transaction);
                await level.update({ reserved: Math.max(0, q3(Number(level.reserved) - open)) }, { transaction });
            }
            await hold.update(Number(hold.issuedQty) > 0 ? { status: "issued", quantity: hold.issuedQty } : { status: "released" }, { transaction });
        }
    });
    return jobStock(job.id, actor);
};

/** Releases every hold of a job that left the pipeline (lost or closed) — called by the lifecycle change. */
export const releaseJobReservations = async (opportunityId) => {
    const holds = await StockReservation.count({ where: { opportunityId, status: "active" } });
    if (!holds) return;
    await releaseForJob(opportunityId, {}, null);
};

/**
 * Issues what a job has reserved: { lines?: [{ reservationId, quantity?, serials? }] }
 * — the holds named, or every active hold of the job (serialised products need
 * their serials, so name those lines).
 */
export const issueReservations = async (opportunityId, body = {}, actor, ctx) => {
    const { job } = await loadJobForStock(opportunityId, actor);
    const holds = await StockReservation.findAll({ where: { opportunityId: job.id, status: "active" }, order: [["id", "ASC"]] });
    const wanted = Array.isArray(body.lines) && body.lines.length ? body.lines : holds.map((h) => ({ reservationId: h.id }));
    const issued = [];
    for (const entry of wanted) {
        const hold = holds.find((h) => h.id === Number(entry.reservationId));
        if (!hold) throw httpError(400, `Reservation ${entry.reservationId} is not an active hold of ${job.number}`);
        const open = q3(Number(hold.quantity) - Number(hold.issuedQty));
        const quantity = entry.quantity === undefined || entry.quantity === null || entry.quantity === "" ? open : positiveQty(entry.quantity);
        if (quantity > open) throw httpError(400, `Only ${fmt(open)} is held on that line`);
        issued.push(await issueToJob({ productId: hold.equipmentId, warehouseId: hold.warehouseId, opportunityId: job.id, quantity, serials: entry.serials, note: entry.note }, actor, ctx));
    }
    return { issued: issued.length, ...(await jobStock(job.id, actor)) };
};

/** A job's stock picture for the screens: lines, holds (with warehouses), serials issued to it. */
export const jobStock = async (opportunityId, actor) => {
    const { job, row } = await loadJobForStock(opportunityId, actor);
    const status = await jobStockStatus(job, Array.isArray(row.boq) ? row.boq : []);
    const warehouses = await Warehouse.findAll({ where: { businessUnitId: job.businessUnitId }, attributes: ["id", "name", "code"] });
    const warehouseName = new Map(warehouses.map((w) => [w.id, w.name]));
    const serials = await SerialNumber.findAll({
        where: { opportunityId: job.id, status: "issued" },
        include: [{ model: Equipment, as: "product", attributes: ["id", "name", "brand", "model"] }],
        order: [["issuedAt", "ASC"]],
    });
    return {
        job: { id: job.id, number: job.number, stage: job.stage, businessUnitId: job.businessUnitId },
        lines: status.lines,
        ready: status.ready,
        holds: status.reservations
            .filter((r) => r.status === "active")
            .map((r) => ({
                id: r.id,
                boqKey: r.boqKey,
                productId: r.equipmentId,
                warehouseId: r.warehouseId,
                warehouse: warehouseName.get(r.warehouseId) ?? null,
                quantity: Number(r.quantity),
                issuedQty: Number(r.issuedQty),
                open: q3(Number(r.quantity) - Number(r.issuedQty)),
                fromPurchaseOrderId: r.purchaseOrderId ?? null,
            })),
        serials: serials.map((s) => ({ id: s.id, serial: s.serial, productId: s.equipmentId, product: s.product ? productLabel(s.product) : null, issuedAt: s.issuedAt })),
    };
};

// ---- Reading ---------------------------------------------------------------------------

const MOVEMENT_INCLUDE = [
    { model: Equipment, as: "product", attributes: ["id", "name", "brand", "model", "unit", "trackSerials", "unitsPerStockItem"] },
    { model: Warehouse, as: "warehouse", attributes: ["id", "code", "name"] },
    { model: Opportunity, as: "opportunity", attributes: ["id", "number"] },
    { model: PurchaseOrder, as: "purchaseOrder", attributes: ["id", "ref"] },
    { model: User, as: "createdBy", attributes: ["id", "name"] },
    { model: User, as: "approvedBy", attributes: ["id", "name"] },
];

const loadMovement = (id) => StockMovement.findByPk(id, { include: MOVEMENT_INCLUDE });

export const presentMovement = (m) => ({
    id: m.id,
    businessUnitId: m.businessUnitId,
    kind: m.kind,
    status: m.status,
    quantity: Number(m.quantity),
    unitCost: m.unitCost === null || m.unitCost === undefined ? null : Number(m.unitCost),
    product: m.product ? { id: m.product.id, label: productLabel(m.product), unit: stockUnitOf(m.product), trackSerials: Boolean(m.product.trackSerials) } : null,
    warehouse: m.warehouse ? { id: m.warehouse.id, code: m.warehouse.code, name: m.warehouse.name } : null,
    job: m.opportunity ? { id: m.opportunity.id, number: m.opportunity.number } : null,
    purchaseOrder: m.purchaseOrder ? { id: m.purchaseOrder.id, number: m.purchaseOrder.ref } : null,
    transferGroup: m.transferGroup ?? null,
    serials: Array.isArray(m.serials) ? m.serials : [],
    reason: m.reason ?? null,
    note: m.note ?? null,
    createdBy: m.createdBy ? { id: m.createdBy.id, name: m.createdBy.name } : null,
    approvedBy: m.approvedBy ? { id: m.approvedBy.id, name: m.approvedBy.name } : null,
    approvedAt: m.approvedAt ?? null,
    rejectionReason: m.rejectionReason ?? null,
    createdAt: m.createdAt,
});

/** ?businessUnitId= &productId= &warehouseId= &opportunityId= &kind= &status= &page= &pageSize= → newest first. */
export const listMovements = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const where = { businessUnitId };
    if (query.productId) where.equipmentId = parseId(query.productId, "product id");
    if (query.warehouseId) where.warehouseId = parseId(query.warehouseId, "warehouse id");
    if (query.opportunityId) where.opportunityId = parseId(query.opportunityId, "job id");
    if (query.kind) where.kind = String(query.kind);
    if (query.status) where.status = String(query.status);
    const paging = pagingOf(query, { defaultSize: 25, maxSize: 200 });
    const { rows, count } = await StockMovement.findAndCountAll({ where, include: MOVEMENT_INCLUDE, order: [["createdAt", "DESC"], ["id", "DESC"]], limit: paging.limit, offset: paging.offset, distinct: true });
    const pending = await StockMovement.count({ where: { businessUnitId, kind: "write_off", status: "pending" } });
    return { data: rows.map(presentMovement), total: count, page: paging.page, pageSize: paging.pageSize, pendingWriteOffs: pending };
};

/** ?businessUnitId= &productId= &status= &opportunityId= &search= → serial numbers. */
export const listSerials = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const where = { businessUnitId };
    if (query.productId) where.equipmentId = parseId(query.productId, "product id");
    if (query.status) where.status = String(query.status);
    if (query.opportunityId) where.opportunityId = parseId(query.opportunityId, "job id");
    const term = oneLine(query.search, 120);
    if (term) where.serial = { [Op.iLike]: `%${term.replace(/[\\%_]/g, "\\$&")}%` };
    const rows = await SerialNumber.findAll({
        where,
        include: [
            { model: Equipment, as: "product", attributes: ["id", "name", "brand", "model"] },
            { model: Warehouse, as: "warehouse", attributes: ["id", "name"] },
            { model: Opportunity, as: "opportunity", attributes: ["id", "number"] },
        ],
        order: [["updatedAt", "DESC"]],
        limit: 500,
    });
    return rows.map((s) => ({
        id: s.id,
        serial: s.serial,
        status: s.status,
        product: s.product ? { id: s.product.id, label: productLabel(s.product) } : null,
        warehouse: s.warehouse ? { id: s.warehouse.id, name: s.warehouse.name } : null,
        job: s.opportunity ? { id: s.opportunity.id, number: s.opportunity.number } : null,
        receivedAt: s.receivedAt,
        issuedAt: s.issuedAt,
        note: s.note ?? null,
    }));
};

// Used by the purchase orders (receiving) — the same rules, inside their transaction.
export const internal = { post, lockLevel, addSerials, takeSerials, serialsFor, checkLowStock };

/**
 * Inventory → Jobs: ?businessUnitId=&page=&pageSize= → the unit's jobs still
 * being supplied (procurement & construction), a page at a time, each with how
 * much of its BOQ's stock is issued, reserved, on order and still short.
 * brief=1 → every one of them, named only (for the movement form's job picker).
 */
export const listJobsStock = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    if (query.brief === "1") return { data: await supplyJobBriefs(businessUnitId) };
    const paging = pagingOf(query);
    const { rows, count } = await supplyJobsPage(businessUnitId, paging);
    const statuses = await jobStockStatuses(rows.map((row) => ({ id: row.opportunityId, boq: Array.isArray(row.boq) ? row.boq : [] })));
    const data = rows.map((row) => {
        const status = statuses.get(row.opportunityId);
        const sum = (key) => q3(status.lines.reduce((s, l) => s + l[key], 0));
        return {
            ...jobBrief(row.opportunity),
            lines: status.lines.length,
            needed: sum("needed"),
            issued: sum("issued"),
            reserved: sum("reserved"),
            onOrder: sum("onOrder"),
            requested: sum("requested"),
            toOrder: sum("toOrder"),
            ready: status.ready,
            shortLines: status.lines.filter((l) => l.toOrder > 0).length,
        };
    });
    return { data, total: count, page: paging.page, pageSize: paging.pageSize };
};
