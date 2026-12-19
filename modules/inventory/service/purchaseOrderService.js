// Purchase orders raised from Inventory (source "inventory").
//
// What to order comes from stock requests: procurement asks Inventory for what
// the warehouses cannot give a job (stockRequestService), and the open
// requests, plus products under their reorder level, are Inventory → To order.
// An order goes to one supplier, can cover several jobs (each line allocated
// to the requests it answers) and restock, and is delivered to a warehouse or
// straight to one job's site.
//
//  draft → approved (inventory.approve, never by its creator — approvalPolicy)
//        → sent → confirmed → scheduled
//        → received, line by line, as goods arrive (partial deliveries fine):
//          into the warehouse and held for the jobs they were ordered for, or
//          — a site delivery — issued straight to that job. Fully received is
//          "delivered".
// A request is fulfilled once everything ordered for it has arrived.
// Every job the order covers gets the step in its history.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { multiLine, oneLine } from "../../../utils/text.js";
import { assertUnitAccess, canAccessUnit } from "../../../utils/unitScope.js";
import { usersWithPermissionIn } from "../../../utils/permissionHolders.js";
import { unitYear2 } from "../../../utils/unitTime.js";
import logger from "../../../utils/logger.js";
import { notify } from "../../notification/service/notificationService.js";
import { SUPER_ROLE_CODE } from "../../role/service/roleService.js";
import { assertNotPurchaseOrderSelfApproval } from "../../opportunity/service/approvalPolicy.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { costPriceOf } from "../../equipment/service/equipmentService.js";
import { defaultWarehouse, httpError, loadWarehouse, positiveQty, productLabel, q3, cleanSerials, isServiceProduct, stockUnitOf } from "./shared.js";
import { OPEN_PO_STATUSES, productLinesOf, remainingOf, unitStockTotals } from "./jobStockService.js";
import { openRequestsForUnit } from "./stockRequestService.js";
import { internal as stock } from "./stockService.js";

const { PurchaseOrder, PurchaseOrderJob, Supplier, Equipment, EquipmentCategory, EquipmentSupplierPrice, Warehouse, Opportunity, BusinessUnit, StockRequest, User, sequelize } = db;

const isSuperAdmin = (user) => Array.isArray(user?.roles) && user.roles.includes(SUPER_ROLE_CODE);
const money = (n) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(Number(n) || 0);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const PRODUCT_INCLUDE = [
    { model: EquipmentCategory, as: "category", attributes: ["id", "name", "kind"] },
    { model: EquipmentSupplierPrice, as: "supplierPrices", include: [{ model: Supplier, as: "supplier", attributes: ["id", "name", "isActive"] }] },
];

// ---- What to order -------------------------------------------------------------------

/**
 * ?businessUnitId= → { suppliers: [{ supplier, lines }], totals }. A line per
 * product: the open stock requests for it (each job and BOQ line named, with
 * what is still to order on it), plus what is under its reorder level, and
 * the quantity to order. Grouped by the supplier the product is bought from
 * (preferred, else cheapest); products with no supplier price come under
 * supplier null.
 */
export const toOrder = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const requests = await openRequestsForUnit(businessUnitId);
    const perProduct = new Map(); // product id → { productId, requests: [], jobNeed }
    const jobIds = new Set();
    for (const r of requests) {
        const remaining = q3(Number(r.quantity) - Number(r.orderedQty));
        if (remaining <= 0) continue;
        const entry = perProduct.get(r.equipmentId) ?? { productId: r.equipmentId, requests: [], jobNeed: 0 };
        entry.requests.push({
            requestId: r.id,
            id: r.opportunityId,
            number: r.opportunity?.number ?? null,
            boqKey: r.boqKey,
            toOrder: remaining,
            note: r.note ?? null,
            requestedBy: r.requestedBy?.name ?? null,
            requestedAt: r.createdAt,
        });
        entry.jobNeed = q3(entry.jobNeed + remaining);
        jobIds.add(r.opportunityId);
        perProduct.set(r.equipmentId, entry);
    }
    // Restock: free stock under the reorder level, less restock already on order.
    const totals = await unitStockTotals(businessUnitId);
    const open = await PurchaseOrder.findAll({ where: { businessUnitId, source: "inventory", status: { [Op.in]: OPEN_PO_STATUSES } } });
    const restockOnOrder = new Map();
    for (const po of open)
        for (const line of productLinesOf(po)) {
            const allocated = (line.allocations ?? []).reduce((n, a) => n + (Number(a.quantity) || 0), 0);
            const free = Math.max(0, q3(Number(line.quantity) - allocated - Math.max(0, Number(line.receivedQty || 0) - allocated)));
            if (free > 0) restockOnOrder.set(line.productId, q3((restockOnOrder.get(line.productId) ?? 0) + free));
        }
    for (const [productId, t] of totals) {
        if (t.reorderLevel === null || t.available > t.reorderLevel) continue;
        const restock = Math.max(0, q3(t.reorderLevel - t.available - (restockOnOrder.get(productId) ?? 0)));
        if (restock <= 0) continue;
        const entry = perProduct.get(productId) ?? { productId, requests: [], jobNeed: 0 };
        entry.restock = restock;
        perProduct.set(productId, entry);
    }
    if (!perProduct.size) return { suppliers: [], totals: { products: 0, jobs: 0, requests: 0, estimatedCost: 0 } };

    const products = await Equipment.findAll({ where: { id: { [Op.in]: [...perProduct.keys()] } }, include: PRODUCT_INCLUDE });
    const groups = new Map();
    let estimatedCost = 0;
    for (const product of products) {
        if (isServiceProduct(product)) continue;
        const entry = perProduct.get(product.id);
        const t = totals.get(product.id) ?? { onHand: 0, reserved: 0, available: 0, reorderLevel: null };
        const restock = entry.restock ?? 0;
        const suggested = q3(entry.jobNeed + restock);
        const cost = costPriceOf(product);
        const unitCost = cost ? round2(cost.unitCost) : null;
        const supplier = cost?.supplier ? { id: cost.supplier.id, name: cost.supplier.name } : null;
        const key = supplier?.id ?? 0;
        if (!groups.has(key)) groups.set(key, { supplier, lines: [], estimatedCost: 0 });
        groups.get(key).lines.push({
            productId: product.id,
            product: { id: product.id, label: productLabel(product), unit: stockUnitOf(product), trackSerials: Boolean(product.trackSerials) },
            jobNeed: entry.jobNeed,
            requests: entry.requests,
            freeStock: t.available,
            restock,
            reorderLevel: t.reorderLevel,
            suggestedQty: suggested,
            unitCost,
        });
        if (unitCost !== null) {
            groups.get(key).estimatedCost = round2(groups.get(key).estimatedCost + unitCost * suggested);
            estimatedCost = round2(estimatedCost + unitCost * suggested);
        }
    }
    const suppliers = [...groups.values()].sort((a, b) => (a.supplier ? 0 : 1) - (b.supplier ? 0 : 1) || String(a.supplier?.name).localeCompare(String(b.supplier?.name)));
    for (const g of suppliers) g.lines.sort((a, b) => a.product.label.localeCompare(b.product.label));
    return { suppliers, totals: { products: products.length, jobs: jobIds.size, requests: requests.length, estimatedCost } };
};

// ---- Reading -------------------------------------------------------------------------

const ORDER_INCLUDE = [
    { model: Supplier, as: "supplierRecord", attributes: ["id", "code", "name", "email", "phone"] },
    { model: Warehouse, as: "warehouse", attributes: ["id", "code", "name"] },
    { model: Opportunity, as: "deliveryJob", attributes: ["id", "number", "siteLine1", "siteSuburb"] },
    { model: Opportunity, as: "opportunity", attributes: ["id", "number"] },
    { model: User, as: "createdBy", attributes: ["id", "name"] },
    { model: User, as: "approvedBy", attributes: ["id", "name"] },
    { model: PurchaseOrderJob, as: "jobs", include: [{ model: Opportunity, as: "opportunity", attributes: ["id", "number", "customerLegalName", "customerTradingName"] }] },
];

export const presentOrder = (po) => {
    const lines = productLinesOf(po);
    const ordered = lines.reduce((s, l) => s + Number(l.quantity || 0), 0);
    const received = lines.reduce((s, l) => s + Math.min(Number(l.quantity || 0), Number(l.receivedQty || 0)), 0);
    return {
        id: po.id,
        number: po.ref,
        source: po.source,
        businessUnitId: po.businessUnitId,
        status: po.status,
        approved: Boolean(po.approvedAt),
        approvedAt: po.approvedAt ?? null,
        approvedBy: po.approvedBy ? { id: po.approvedBy.id, name: po.approvedBy.name } : null,
        supplier: po.supplierRecord ? { id: po.supplierRecord.id, code: po.supplierRecord.code, name: po.supplierRecord.name, email: po.supplierRecord.email, phone: po.supplierRecord.phone } : { id: null, name: po.supplier },
        deliverTo: po.deliveryJob
            ? { kind: "site", job: { id: po.deliveryJob.id, number: po.deliveryJob.number }, address: [po.deliveryJob.siteLine1, po.deliveryJob.siteSuburb].filter(Boolean).join(", ") || null }
            : po.warehouse
              ? { kind: "warehouse", warehouse: { id: po.warehouse.id, code: po.warehouse.code, name: po.warehouse.name } }
              : null,
        lines: po.source === "inventory" ? lines.map((l) => ({ ...l, remaining: remainingOf(l), lineTotal: round2(Number(l.quantity) * Number(l.unitCost || 0)) })) : [],
        boqKeys: po.source === "job" && Array.isArray(po.lines) ? po.lines : [],
        jobs: po.source === "job" && po.opportunity
            ? [{ id: po.opportunity.id, number: po.opportunity.number }]
            : (po.jobs ?? []).map((j) => ({ id: j.opportunityId, number: j.opportunity?.number ?? null, customer: j.opportunity?.customerTradingName || j.opportunity?.customerLegalName || null })),
        total: Number(po.amount) || 0,
        receivedPct: ordered > 0 ? Math.round((received / ordered) * 100) : po.status === "delivered" ? 100 : 0,
        eta: po.eta ?? null,
        scheduledFor: po.scheduledFor ?? null,
        sentAt: po.sentAt ?? null,
        confirmedAt: po.confirmedAt ?? null,
        deliveredAt: po.deliveredAt ?? null,
        receivedBy: po.receivedBy ?? null,
        notes: po.notes ?? null,
        reviewFlag: po.reviewFlag ?? null,
        createdBy: po.createdBy ? { id: po.createdBy.id, name: po.createdBy.name } : null,
        createdAt: po.createdAt,
    };
};

const loadOrder = async (id, actor, { transaction = null, lock = false } = {}) => {
    const po = await PurchaseOrder.findByPk(parseId(id, "purchase order id"), { transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) });
    const unitId = po?.businessUnitId;
    if (!po || (actor && unitId && !canAccessUnit(actor, unitId))) throw httpError(404, "Purchase order not found");
    return po;
};

export const getOrder = async (id, actor) => {
    const po = await loadOrder(id, actor);
    return presentOrder(await PurchaseOrder.findByPk(po.id, { include: ORDER_INCLUDE }));
};

/** ?businessUnitId= &status= &source= &supplierId= &search= → orders, newest first, with counts per status. */
export const listOrders = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const where = { businessUnitId };
    if (query.status === "awaiting_approval") Object.assign(where, { status: "draft", approvedAt: null, source: "inventory" });
    else if (query.status === "open") where.status = { [Op.in]: OPEN_PO_STATUSES };
    else if (query.status) where.status = String(query.status);
    if (query.source) where.source = String(query.source);
    if (query.supplierId) where.supplierId = parseId(query.supplierId, "supplier id");
    const term = oneLine(query.search, 80);
    if (term) where[Op.or] = [{ ref: { [Op.iLike]: `%${term}%` } }, { supplier: { [Op.iLike]: `%${term}%` } }];
    const rows = await PurchaseOrder.findAll({ where, include: ORDER_INCLUDE, order: [["createdAt", "DESC"], ["id", "DESC"]], limit: 300 });
    const counts = await PurchaseOrder.findAll({ where: { businessUnitId }, attributes: ["status", [sequelize.fn("COUNT", sequelize.col("id")), "n"]], group: ["status"], raw: true });
    const awaiting = await PurchaseOrder.count({ where: { businessUnitId, source: "inventory", status: "draft", approvedAt: null } });
    return { data: rows.map(presentOrder), counts: { ...Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])), awaiting_approval: awaiting } };
};

// ---- Raising and editing ---------------------------------------------------------------

/** PO-26-0112: the unit's year, then a running number across every unit (as job orders were). */
const nextNumber = async (businessUnitId, transaction) => {
    const unit = await BusinessUnit.findByPk(businessUnitId, { attributes: ["id", "timezone"], transaction });
    let n = (await PurchaseOrder.count({ transaction })) + 1;
    for (;;) {
        const ref = `PO-${unitYear2(unit)}-${String(n).padStart(4, "0")}`;
        if (!(await PurchaseOrder.count({ where: { ref }, transaction }))) return ref;
        n += 1;
    }
};

/**
 * The order's lines, checked: [{ productId, quantity, unitCost?, allocations?: [{ requestId, quantity }] }].
 * An allocation names an open stock request for that product in this unit and
 * takes up to what is still unordered on it (a draft being edited gets its own
 * earlier allocations back); allocations never add up to more than the line.
 */
const cleanLines = async (businessUnitId, supplierId, input, previous = [], transaction = null) => {
    if (!Array.isArray(input) || !input.length) throw httpError(400, "An order needs at least one line", [{ field: "lines", message: "Add a product to order." }]);
    if (input.length > 100) throw httpError(400, "At most 100 lines on one order");
    const ids = [...new Set(input.map((l) => parseId(l?.productId, "productId")))];
    const products = await Equipment.findAll({ where: { id: { [Op.in]: ids } }, include: PRODUCT_INCLUDE, transaction });
    const byId = new Map(products.map((p) => [p.id, p]));
    const earlier = new Map(); // request id → what this order already holds of it
    for (const l of previous) for (const a of l.allocations ?? []) if (a.requestId) earlier.set(Number(a.requestId), q3((earlier.get(Number(a.requestId)) ?? 0) + Number(a.quantity)));
    const taken = new Map(); // request id → allocated across this order's lines so far
    const lines = [];
    for (const [index, raw] of input.entries()) {
        const product = byId.get(Number(raw.productId));
        if (!product) throw httpError(400, `Line ${index + 1}: unknown product`);
        if (isServiceProduct(product)) throw httpError(400, `Line ${index + 1}: "${product.name}" is a service, not something to order into stock`);
        if (!product.isActive) throw httpError(400, `Line ${index + 1}: "${productLabel(product)}" is inactive`);
        const quantity = positiveQty(raw.quantity, `Line ${index + 1} quantity`);
        if (product.trackSerials && !Number.isInteger(quantity)) throw httpError(400, `Line ${index + 1}: "${productLabel(product)}" is ordered in whole units`);
        const supplierPrice = (product.supplierPrices ?? []).find((p) => p.supplierId === supplierId);
        const unitCost = raw.unitCost === undefined || raw.unitCost === null || raw.unitCost === "" ? (supplierPrice ? round2(supplierPrice.unitCost) : 0) : round2(raw.unitCost);
        if (!Number.isFinite(unitCost) || unitCost < 0) throw httpError(400, `Line ${index + 1}: unitCost must be an amount of 0 or more`);
        const allocations = [];
        let allocated = 0;
        for (const a of Array.isArray(raw.allocations) ? raw.allocations : []) {
            const requestId = parseId(a?.requestId, "allocation requestId");
            const amount = positiveQty(a?.quantity, `Line ${index + 1} allocation quantity`);
            const request = await StockRequest.findByPk(requestId, { include: [{ model: Opportunity, as: "opportunity", attributes: ["id", "number"] }], transaction });
            if (!request || request.businessUnitId !== businessUnitId) throw httpError(400, `Line ${index + 1}: that stock request is not in this business unit`);
            if (request.equipmentId !== product.id) throw httpError(400, `Line ${index + 1}: request ${requestId} is for another product`);
            const stillFree = q3(Number(request.quantity) - Number(request.orderedQty) + (earlier.get(requestId) ?? 0) - (taken.get(requestId) ?? 0));
            if (request.status !== "open" && !(earlier.get(requestId) > 0)) throw httpError(400, `Line ${index + 1}: request ${requestId} is ${request.status}`);
            if (amount > stillFree) throw httpError(400, `Line ${index + 1}: ${request.opportunity?.number ?? "the job"} still needs ${stillFree} ${stockUnitOf(product)} ordered on "${request.boqKey}", not ${amount}`);
            taken.set(requestId, q3((taken.get(requestId) ?? 0) + amount));
            allocations.push({ requestId, opportunityId: request.opportunityId, jobNumber: request.opportunity?.number ?? null, boqKey: request.boqKey, quantity: amount, receivedQty: 0 });
            allocated = q3(allocated + amount);
        }
        if (allocated > quantity) throw httpError(400, `Line ${index + 1}: ${allocated} ${stockUnitOf(product)} allocated to requests but only ${quantity} ordered`);
        lines.push({
            lineId: index + 1,
            productId: product.id,
            name: product.name,
            label: productLabel(product),
            brand: product.brand ?? null,
            model: product.model ?? null,
            sku: (product.supplierPrices ?? []).find((p) => p.supplierId === supplierId)?.supplierSku ?? product.sku ?? null,
            unit: stockUnitOf(product),
            trackSerials: Boolean(product.trackSerials),
            quantity,
            unitCost,
            receivedQty: 0,
            allocations,
        });
    }
    return lines;
};

/** What an order holds of each stock request moves ordered_qty: called with the lines before and after a change. */
const syncRequests = async (before, after, transaction) => {
    const sum = (lines) => {
        const m = new Map();
        for (const l of lines) for (const a of l.allocations ?? []) if (a.requestId) m.set(Number(a.requestId), q3((m.get(Number(a.requestId)) ?? 0) + Number(a.quantity)));
        return m;
    };
    const was = sum(before);
    const now = sum(after);
    for (const id of new Set([...was.keys(), ...now.keys()])) {
        const delta = q3((now.get(id) ?? 0) - (was.get(id) ?? 0));
        if (delta) await StockRequest.increment({ orderedQty: delta }, { where: { id }, transaction });
    }
};

const linkJobs = async (po, lines, transaction) => {
    const ids = new Set(lines.flatMap((l) => (l.allocations ?? []).map((a) => Number(a.opportunityId))));
    if (po.deliveryOpportunityId) ids.add(Number(po.deliveryOpportunityId));
    await PurchaseOrderJob.destroy({ where: { purchaseOrderId: po.id }, transaction });
    if (ids.size) await PurchaseOrderJob.bulkCreate([...ids].map((opportunityId) => ({ purchaseOrderId: po.id, opportunityId })), { transaction });
    return [...ids];
};

const deliveryFields = async (body, businessUnitId, actor, transaction) => {
    if (body.deliverTo === "site" || body.deliveryOpportunityId) {
        const job = await Opportunity.findByPk(parseId(body.deliveryOpportunityId, "deliveryOpportunityId"), { attributes: ["id", "number", "businessUnitId"], transaction });
        if (!job || job.businessUnitId !== businessUnitId) throw httpError(400, "The delivery job is not in this business unit");
        return { warehouseId: null, deliveryOpportunityId: job.id };
    }
    const warehouse = body.warehouseId ? await loadWarehouse(body.warehouseId, actor, { transaction }) : await defaultWarehouse(businessUnitId, { transaction });
    if (warehouse.businessUnitId !== businessUnitId) throw httpError(400, "That warehouse is in another business unit");
    return { warehouseId: warehouse.id, deliveryOpportunityId: null };
};

const jobsHistory = async (jobIds, text, actor) => {
    if (!jobIds.length) return;
    const jobs = await Opportunity.findAll({ where: { id: { [Op.in]: jobIds } } });
    for (const job of jobs) await recordSystemEvent(job, text, actor).catch(() => {});
};

/**
 * { businessUnitId, supplierId, lines, warehouseId? | deliveryOpportunityId?, eta?, notes? }
 * → a draft order. A site delivery's lines must all be for that job.
 */
export const createOrder = async (body = {}, actor) => {
    const businessUnitId = parseId(body.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const supplier = await Supplier.findByPk(parseId(body.supplierId, "supplierId"));
    if (!supplier || !supplier.isActive) throw httpError(400, "Pick an active supplier", [{ field: "supplierId", message: "Pick the supplier." }]);
    const po = await sequelize.transaction(async (transaction) => {
        const lines = await cleanLines(businessUnitId, supplier.id, body.lines, [], transaction);
        const delivery = await deliveryFields(body, businessUnitId, actor, transaction);
        if (delivery.deliveryOpportunityId && lines.some((l) => (l.allocations ?? []).some((a) => a.opportunityId !== delivery.deliveryOpportunityId) || q3(l.allocations.reduce((s, a) => s + a.quantity, 0)) < l.quantity))
            throw httpError(400, "A delivery to a job's site carries only that job's goods — allocate every line fully to it, or deliver to a warehouse");
        const amount = round2(lines.reduce((s, l) => s + l.quantity * l.unitCost, 0));
        const created = await PurchaseOrder.create(
            {
                source: "inventory",
                businessUnitId,
                opportunityId: null,
                ref: await nextNumber(businessUnitId, transaction),
                supplierId: supplier.id,
                supplier: supplier.name,
                lines,
                amount,
                ...delivery,
                eta: body.eta ? String(body.eta).slice(0, 10) : null,
                notes: multiLine(body.notes, 4000) || null,
                status: "draft",
                createdById: actor?.id ?? null,
            },
            { transaction }
        );
        created.linkedJobs = await linkJobs(created, lines, transaction);
        await syncRequests([], lines, transaction);
        return created;
    });
    await jobsHistory(po.linkedJobs, `Purchase order drafted in Inventory — ${po.ref} to ${supplier.name}, ${money(po.amount)}`, actor);
    try {
        const approvers = (await usersWithPermissionIn(businessUnitId, "inventory.approve")).filter((u) => u.id !== actor?.id);
        if (approvers.length)
            await notify({
                event: "inventory.po.approval_needed",
                title: `Purchase order to approve: ${po.ref} — ${supplier.name}, ${money(po.amount)}`,
                body: `${actor?.name ?? "Someone"} raised ${po.ref}. Open Inventory → Purchase orders to approve it before it is sent.`,
                userIds: approvers.map((u) => u.id),
                businessUnitId,
                dedupeKey: `po-approval:${po.id}`,
                actor,
            });
    } catch (err) {
        logger.warn(`PO ${po.ref}: approvers not notified — ${err.message}`);
    }
    return getOrder(po.id, actor);
};

/** Drafts only: { supplierId?, lines?, warehouseId? | deliveryOpportunityId?, eta?, notes? }. A change takes the approval away. */
export const updateOrder = async (id, body = {}, actor) => {
    const before = await loadOrder(id, actor);
    if (before.source !== "inventory") throw httpError(409, "This order was raised on its job before Inventory — change it from the job's procurement tab");
    if (before.status !== "draft") throw httpError(409, "Only a draft can be changed — this order has gone to the supplier");
    await sequelize.transaction(async (transaction) => {
        const po = await loadOrder(id, actor, { transaction, lock: true });
        const fields = {};
        let supplierId = po.supplierId;
        if (body.supplierId !== undefined) {
            const supplier = await Supplier.findByPk(parseId(body.supplierId, "supplierId"), { transaction });
            if (!supplier || !supplier.isActive) throw httpError(400, "Pick an active supplier");
            supplierId = supplier.id;
            Object.assign(fields, { supplierId: supplier.id, supplier: supplier.name });
        }
        if (body.warehouseId !== undefined || body.deliveryOpportunityId !== undefined || body.deliverTo !== undefined) Object.assign(fields, await deliveryFields(body, po.businessUnitId, actor, transaction));
        if (body.lines !== undefined) {
            fields.lines = await cleanLines(po.businessUnitId, supplierId, body.lines, productLinesOf(po), transaction);
            fields.amount = round2(fields.lines.reduce((s, l) => s + l.quantity * l.unitCost, 0));
        }
        if (body.eta !== undefined) fields.eta = body.eta ? String(body.eta).slice(0, 10) : null;
        if (body.notes !== undefined) fields.notes = multiLine(body.notes, 4000) || null;
        if (!Object.keys(fields).length) throw httpError(400, "Nothing to change");
        Object.assign(fields, { approvedAt: null, approvedById: null });
        const previousLines = productLinesOf(po);
        await po.update(fields, { transaction });
        await linkJobs(po, fields.lines ?? productLinesOf(po), transaction);
        if (fields.lines) await syncRequests(previousLines, fields.lines, transaction);
    });
    return getOrder(before.id, actor);
};

export const deleteOrder = async (id, actor) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "This order was raised on its job — remove it from the job's procurement tab");
    if (po.status !== "draft") throw httpError(409, "Only a draft can be removed — an order that has gone to the supplier stays on record");
    const jobIds = (await PurchaseOrderJob.findAll({ where: { purchaseOrderId: po.id }, attributes: ["opportunityId"] })).map((j) => j.opportunityId);
    await sequelize.transaction(async (transaction) => {
        await syncRequests(productLinesOf(po), [], transaction);
        await po.destroy({ transaction });
    });
    await jobsHistory(jobIds, `Purchase order removed in Inventory — ${po.ref} (draft)`, actor);
};

// ---- The workflow ------------------------------------------------------------------------

/** A draft approved — by someone holding inventory.approve who did not raise it (ADM excepted). */
export const approveOrder = async (id, actor) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "Only an order raised in Inventory is approved here");
    if (po.status !== "draft") throw httpError(409, "Only a draft is approved");
    if (po.approvedAt) throw httpError(409, `${po.ref} is already approved`);
    if (!isSuperAdmin(actor)) assertNotPurchaseOrderSelfApproval(actor, po);
    await po.update({ approvedAt: new Date(), approvedById: actor.id });
    const jobIds = (await PurchaseOrderJob.findAll({ where: { purchaseOrderId: po.id }, attributes: ["opportunityId"] })).map((j) => j.opportunityId);
    await jobsHistory(jobIds, `Purchase order approved — ${po.ref} by ${actor.name}`, actor);
    return getOrder(po.id, actor);
};

/** The order sent to the supplier: approved, and not flagged for review. */
export const sendOrder = async (id, body = {}, actor) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "This order was raised on its job — send it from the job's procurement tab");
    if (po.status !== "draft") throw httpError(409, `${po.ref} has already gone to the supplier`);
    if (!po.approvedAt) throw httpError(409, `${po.ref} needs approval before it is sent`);
    if (po.reviewFlag) throw httpError(409, `${po.ref} is flagged for review since a job's approvals were reopened — check it, then mark it reviewed`);
    const jobIds = (await PurchaseOrderJob.findAll({ where: { purchaseOrderId: po.id }, attributes: ["opportunityId"] })).map((j) => j.opportunityId);
    await po.update({ status: "sent", sentAt: body.sentAt ? new Date(body.sentAt) : new Date() });
    await jobsHistory(jobIds, `Purchase order sent — ${po.ref} to ${po.supplier}, ${money(po.amount)}`, actor);
    return getOrder(po.id, actor);
};

/** { status: confirmed | scheduled, scheduledFor?, eta?, reviewed? } — the supplier's confirmation and the delivery slot; reviewed clears a review flag. */
export const updateOrderStatus = async (id, body = {}, actor) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "This order was raised on its job — update it from the job's procurement tab");
    const fields = {};
    if (body.reviewed === true && po.reviewFlag) fields.reviewFlag = null;
    if (body.eta !== undefined) fields.eta = body.eta ? String(body.eta).slice(0, 10) : null;
    if (body.scheduledFor !== undefined) fields.scheduledFor = body.scheduledFor ? String(body.scheduledFor).slice(0, 10) : null;
    if (body.status !== undefined && body.status !== po.status) {
        if (!["confirmed", "scheduled"].includes(body.status)) throw httpError(400, "status here is confirmed or scheduled — send, receive and approve have their own steps");
        if (po.status === "draft") throw httpError(409, `${po.ref} has not been sent yet`);
        if (po.status === "delivered") throw httpError(409, `${po.ref} is already received`);
        if (body.status === "scheduled" && !(fields.scheduledFor ?? po.scheduledFor)) throw httpError(400, "Give the delivery date (scheduledFor) to schedule the order");
        if (body.status === "confirmed") fields.confirmedAt = po.confirmedAt ?? new Date();
        fields.status = body.status;
    }
    if (!Object.keys(fields).length) throw httpError(400, "Nothing to change");
    await po.update(fields);
    if (fields.status) {
        const jobIds = (await PurchaseOrderJob.findAll({ where: { purchaseOrderId: po.id }, attributes: ["opportunityId"] })).map((j) => j.opportunityId);
        await jobsHistory(jobIds, fields.status === "scheduled" ? `Delivery scheduled — ${po.ref} for ${fields.scheduledFor ?? po.scheduledFor}` : `Purchase order confirmed by ${po.supplier} — ${po.ref}`, actor);
    }
    return getOrder(po.id, actor);
};

/**
 * Goods arriving: { lines: [{ lineId, quantity, serials? }], receivedBy?, note? }.
 * Into the order's warehouse, held for the jobs they were ordered for (in the
 * order of the allocations); restock stays free. A site delivery is received
 * and issued to its job in one step. Fully received → delivered.
 */
export const receiveOrder = async (id, body = {}, actor, ctx) => {
    const before = await loadOrder(id, actor);
    if (before.source !== "inventory") throw httpError(409, "This order was raised on its job — record its delivery on the job's procurement tab");
    if (!["sent", "confirmed", "scheduled"].includes(before.status)) throw httpError(409, before.status === "draft" ? `${before.ref} has not been sent yet` : `${before.ref} is already received in full`);
    if (!Array.isArray(body.lines) || !body.lines.length) throw httpError(400, "Say what arrived (lines: [{ lineId, quantity }])");
    const receivedNow = [];
    const jobsTold = new Set();
    await sequelize.transaction(async (transaction) => {
        const po = await loadOrder(id, actor, { transaction, lock: true });
        const lines = productLinesOf(po).map((l) => ({ ...l, allocations: (l.allocations ?? []).map((a) => ({ ...a })) }));
        const site = po.deliveryOpportunityId ? await Opportunity.findByPk(po.deliveryOpportunityId, { attributes: ["id", "number", "businessUnitId"], transaction }) : null;
        const warehouse = po.warehouseId ? await loadWarehouse(po.warehouseId, null, { transaction, mustBeActive: false }) : await defaultWarehouse(po.businessUnitId, { transaction });
        const note = multiLine(body.note, 2000) || null;
        for (const entry of body.lines) {
            const line = lines.find((l) => Number(l.lineId) === Number(entry.lineId));
            if (!line) throw httpError(400, `${po.ref} has no line ${entry.lineId}`);
            const quantity = positiveQty(entry.quantity, `Line ${line.lineId} quantity`);
            if (quantity > remainingOf(line)) throw httpError(400, `Line ${line.lineId} (${line.label}): ${remainingOf(line)} still to come, not ${quantity}`);
            const product = await Equipment.findByPk(line.productId, { include: [{ model: EquipmentCategory, as: "category", attributes: ["id", "name", "kind"] }], transaction });
            const serials = stock.serialsFor(product, quantity, cleanSerials(entry.serials), "receive");
            await stock.addSerials({ product, warehouse, serials, purchaseOrderId: po.id, transaction });
            await stock.post({ product, warehouse, kind: "receipt", quantity, unitCost: line.unitCost, purchaseOrderId: po.id, serials, note, actor, transaction });
            // Hold (or, for a site delivery, issue) for the jobs it was ordered for.
            let left = quantity;
            for (const alloc of line.allocations) {
                if (left <= 0) break;
                const take = Math.min(remainingOf(alloc), left);
                if (take <= 0) continue;
                alloc.receivedQty = q3(Number(alloc.receivedQty || 0) + take);
                left = q3(left - take);
                jobsTold.add(Number(alloc.opportunityId));
                if (alloc.requestId) {
                    await StockRequest.increment({ receivedQty: take }, { where: { id: alloc.requestId }, transaction });
                    const request = await StockRequest.findByPk(alloc.requestId, { transaction });
                    if (request && request.status === "open" && Number(request.receivedQty) >= Number(request.quantity) - 1e-9) await request.update({ status: "fulfilled" }, { transaction });
                }
                // Straight to the job it was ordered for: a site delivery or a request, nothing is held back.
                const target = site?.id ?? alloc.opportunityId;
                const takeSerials = serials.splice(0, Number.isInteger(take) && product.trackSerials ? take : 0);
                const rows = await stock.takeSerials({ product, warehouse, serials: takeSerials, transaction });
                for (const row of rows) await row.update({ status: "issued", warehouseId: null, opportunityId: target, issuedAt: new Date() }, { transaction });
                await stock.post({ product, warehouse, kind: "issue", quantity: -take, opportunityId: target, purchaseOrderId: po.id, serials: takeSerials, note: site ? `Delivered to site on ${po.ref}` : `Arrived on ${po.ref}, issued to the job`, actor, transaction });
            }
            line.receivedQty = q3(Number(line.receivedQty || 0) + quantity);
            receivedNow.push(`${quantity} ${line.unit} ${line.label}`);
        }
        const complete = lines.every((l) => remainingOf(l) <= 0);
        await po.update(
            {
                lines,
                ...(complete ? { status: "delivered", deliveredAt: new Date() } : {}),
                receivedBy: oneLine(body.receivedBy, 120) || po.receivedBy || actor?.name || null,
            },
            { transaction }
        );
    });
    const po = await loadOrder(id, actor);
    await jobsHistory(
        [...jobsTold],
        `${po.status === "delivered" ? "Delivery received in full" : "Part delivery received"} — ${po.ref} from ${po.supplier}: ${receivedNow.join(", ")}${po.deliveryOpportunityId ? " (delivered to site, issued to the job)" : " (issued to the job)"}`,
        actor
    );
    if (jobsTold.size) {
        const jobs = await Opportunity.findAll({ where: { id: { [Op.in]: [...jobsTold] } }, attributes: ["id", "number", "businessUnitId", "operationalCoordinatorId"] });
        for (const job of jobs)
            await notify({
                event: "inventory.purchase_order.received",
                title: `${job.number}: materials arrived on ${po.ref}`,
                body: `${receivedNow.join(", ")} from ${po.supplier}${po.status === "delivered" ? " — the order is complete" : ""}.`,
                userIds: [job.operationalCoordinatorId].filter(Boolean),
                businessUnitId: job.businessUnitId,
                opportunity: job,
                actor,
            }).catch(() => {});
    }
    return getOrder(po.id, actor);
};
