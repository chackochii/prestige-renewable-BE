// Stock requests: what procurement asks Inventory for when the warehouses
// cannot cover a job's BOQ line. A request names the job, the BOQ line, the
// product and the quantity (never more than the line still needs after what is
// issued, held, on order or already requested). Inventory → To order works
// through the open ones into purchase orders (purchaseOrderService), and the
// request is fulfilled as the goods arrive — they are held for the job then.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { multiLine } from "../../../utils/text.js";
import { canAccessUnit } from "../../../utils/unitScope.js";
import { usersWithPermissionIn } from "../../../utils/permissionHolders.js";
import logger from "../../../utils/logger.js";
import { notify } from "../../notification/service/notificationService.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { httpError, positiveQty, productLabel, q3, stockUnitOf } from "./shared.js";
import { jobStockStatus } from "./jobStockService.js";

const { StockRequest, Opportunity, ProcurementJob, Equipment, User } = db;

export const presentRequest = (r) => ({
    id: r.id,
    businessUnitId: r.businessUnitId,
    opportunityId: r.opportunityId,
    job: r.opportunity ? { id: r.opportunity.id, number: r.opportunity.number } : null,
    boqKey: r.boqKey,
    product: r.product ? { id: r.product.id, label: productLabel(r.product), unit: stockUnitOf(r.product) } : null,
    quantity: Number(r.quantity),
    orderedQty: Number(r.orderedQty),
    receivedQty: Number(r.receivedQty),
    toOrder: Math.max(0, q3(Number(r.quantity) - Number(r.orderedQty))),
    status: r.status,
    note: r.note ?? null,
    requestedBy: r.requestedBy ? { id: r.requestedBy.id, name: r.requestedBy.name } : null,
    createdAt: r.createdAt,
});

const INCLUDE = [
    { model: Opportunity, as: "opportunity", attributes: ["id", "number"] },
    { model: Equipment, as: "product", attributes: ["id", "name", "brand", "model", "unit", "unitsPerStockItem"] },
    { model: User, as: "requestedBy", attributes: ["id", "name"] },
];

/** A job's requests, newest first (open ones and what became of the rest). */
export const requestsForJob = async (opportunityId) =>
    (await StockRequest.findAll({ where: { opportunityId }, include: INCLUDE, order: [["id", "DESC"]] })).map(presentRequest);

/**
 * { boqKey, quantity, note? } on a job → the request. The quantity is capped at
 * what the line still needs — jobStockStatus's toOrder — so the same shortfall
 * cannot be asked for twice.
 */
export const createRequest = async (opportunityId, body = {}, actor) => {
    const job = await Opportunity.findByPk(parseId(opportunityId, "job (opportunity) id"));
    if (!job || !canAccessUnit(actor, job.businessUnitId)) throw httpError(404, "Job not found");
    const row = await ProcurementJob.findOne({ where: { opportunityId: job.id } });
    if (!row) throw httpError(409, `${job.number} has no materials list yet — it gets one when it reaches product allocation`);
    if (!body.boqKey) throw httpError(400, "Say which BOQ line (boqKey)");
    const quantity = positiveQty(body.quantity);
    const created = await db.sequelize.transaction(async (transaction) => {
        const status = await jobStockStatus(job, Array.isArray(row.boq) ? row.boq : [], { transaction });
        const line = status.lines.find((l) => l.key === String(body.boqKey));
        if (!line) throw httpError(400, `"${body.boqKey}" is not a stocked product line on ${job.number}`);
        if (quantity > line.toOrder)
            throw httpError(409, line.toOrder > 0 ? `${line.product.label}: only ${q3(line.toOrder)} ${line.product.unit} still need securing, not ${quantity}` : `${line.product.label} is already covered — reserved, on order or requested`);
        return StockRequest.create(
            { businessUnitId: job.businessUnitId, opportunityId: job.id, boqKey: line.key, equipmentId: line.productId, quantity, note: multiLine(body.note, 1000) || null, requestedById: actor?.id ?? null },
            { transaction }
        );
    });
    const full = await StockRequest.findByPk(created.id, { include: INCLUDE });
    await recordSystemEvent(job, `Stock requested from Inventory — ${q3(quantity)} ${stockUnitOf(full.product)} ${productLabel(full.product)}`, actor).catch(() => {});
    try {
        const holders = (await usersWithPermissionIn(job.businessUnitId, "inventory.create")).filter((u) => u.id !== actor?.id);
        if (holders.length)
            await notify({
                event: "inventory.stock_request",
                title: `Stock requested for ${job.number}: ${productLabel(full.product)}`,
                body: `${actor?.name ?? "Product Allocation"} needs ${q3(quantity)} ${stockUnitOf(full.product)} that no warehouse can cover. Open Procurement → To order to order it.`,
                userIds: holders.map((u) => u.id),
                businessUnitId: job.businessUnitId,
                opportunity: job,
                dedupeKey: `stock-request:${full.id}`,
                actor,
            });
    } catch (err) {
        logger.warn(`Stock request ${full.id}: inventory not notified — ${err.message}`);
    }
    return presentRequest(full);
};

/** An open request nobody has ordered yet can be withdrawn (by procurement, or whoever works the job). */
export const cancelRequest = async (opportunityId, requestId, actor) => {
    const request = await StockRequest.findOne({ where: { id: parseId(requestId, "request id"), opportunityId: parseId(opportunityId, "job id") }, include: INCLUDE });
    if (!request || !canAccessUnit(actor, request.businessUnitId)) throw httpError(404, "Request not found");
    if (request.status !== "open") throw httpError(409, `This request is ${request.status}`);
    if (Number(request.orderedQty) > 0) throw httpError(409, "Part of this request is on a purchase order already — it can only be cancelled in Inventory by removing that order");
    await request.update({ status: "cancelled", cancelledAt: new Date() });
    const job = await Opportunity.findByPk(request.opportunityId);
    await recordSystemEvent(job, `Stock request withdrawn — ${productLabel(request.product)}`, actor).catch(() => {});
    return presentRequest(request);
};

/** Open requests of a unit, oldest first, with what is still to order on each (the To order list). */
export const openRequestsForUnit = async (businessUnitId, { transaction = null } = {}) =>
    StockRequest.findAll({ where: { businessUnitId, status: "open", orderedQty: { [Op.lt]: db.sequelize.col("quantity") } }, include: INCLUDE, order: [["id", "ASC"]], transaction });
