// Purchase orders raised from Inventory (source "inventory").
//
// What to order comes from stock requests: procurement asks Inventory for what
// the warehouses cannot give a job (stockRequestService), and the open
// requests, plus products under their reorder level, are Inventory → To order.
// An order goes to one supplier, can cover several jobs (each line allocated
// to the requests it answers) and restock, and is delivered to a warehouse or
// straight to one job's site.
//
//  draft (a quote request: products and quantities)
//        → quote_requested (the supplier is emailed for their prices; no link)
//        → quote_received (their unit prices typed in - quoteRules.js - with
//          quantities changed or products taken off if need be, and their quote
//          file kept if there is one)
//        → approved (inventory.approve, never by its creator — approvalPolicy)
//        → sent (the priced order, with the accept / reject link; each quoted
//          price becomes that supplier's price for the product) → confirmed → scheduled
//        → received, line by line, as goods arrive (partial deliveries fine):
//          into the warehouse and held for the jobs they were ordered for, or
//          — a site delivery — issued straight to that job. Fully received is
//          "delivered".
// A request is fulfilled once everything ordered for it has arrived.
// Every job the order covers gets the step in its history.
import { pagingOf } from "../../../utils/pagination.js";
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { multiLine, oneLine } from "../../../utils/text.js";
import { assertUnitAccess, canAccessUnit } from "../../../utils/unitScope.js";
import { usersWithPermissionIn } from "../../../utils/permissionHolders.js";
import { unitYear2 } from "../../../utils/unitTime.js";
import logger from "../../../utils/logger.js";
import crypto from "node:crypto";
import { notify } from "../../notification/service/notificationService.js";
import { SUPER_ROLE_CODE } from "../../role/service/roleService.js";
import { assertNotPurchaseOrderSelfApproval } from "../../opportunity/service/approvalPolicy.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { costPriceOf } from "../../equipment/service/equipmentService.js";
import { defaultWarehouse, httpError, loadWarehouse, positiveQty, productLabel, q3, cleanSerials, isServiceProduct, stockUnitOf } from "./shared.js";
import { OPEN_PO_STATUSES, UNSENT_PO_STATUSES, productLinesOf, remainingOf, unitStockTotals } from "./jobStockService.js";
import { quoteEffects, quoteInput, withGst } from "../quoteRules.js";
import storage from "../../../utils/storage.js";
import { MIME_BY_EXTENSION, extensionOf } from "../../opportunity/service/leadAttachmentService.js";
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
            // Every supplier's price for it, so the line can be re-assigned to another supplier.
            prices: (product.supplierPrices ?? []).map((p) => ({ supplierId: p.supplierId, unitCost: round2(p.unitCost) })),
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
    { model: Warehouse, as: "warehouse", attributes: ["id", "code", "name", "address", "suburb", "state", "postcode"] },
    { model: Opportunity, as: "deliveryJob", attributes: ["id", "number", "siteLine1", "siteSuburb"] },
    { model: Opportunity, as: "opportunity", attributes: ["id", "number"] },
    { model: User, as: "createdBy", attributes: ["id", "name"] },
    { model: User, as: "approvedBy", attributes: ["id", "name"] },
    { model: User, as: "quotedBy", attributes: ["id", "name"] },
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
              ? {
                    kind: "warehouse",
                    warehouse: {
                        id: po.warehouse.id,
                        code: po.warehouse.code,
                        name: po.warehouse.name,
                        address: [po.warehouse.address, [po.warehouse.suburb, po.warehouse.state, po.warehouse.postcode].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null,
                    },
                }
              : null,
        extras: Array.isArray(po.extras) ? po.extras.map((e) => ({ description: e.description, quantity: Number(e.quantity), unitCost: Number(e.unitCost) || 0 })) : [],
        supplierResponse: po.supplierResponse ? { decision: po.supplierResponse, at: po.supplierRespondedAt, name: po.supplierResponseName ?? null, note: po.supplierResponseNote ?? null } : null,
        lines: po.source === "inventory" ? lines.map((l) => ({ ...l, remaining: remainingOf(l), lineTotal: round2(Number(l.quantity) * Number(l.unitCost || 0)) })) : [],
        boqKeys: po.source === "job" && Array.isArray(po.lines) ? po.lines : [],
        jobs: po.source === "job" && po.opportunity
            ? [{ id: po.opportunity.id, number: po.opportunity.number }]
            : (po.jobs ?? []).map((j) => ({ id: j.opportunityId, number: j.opportunity?.number ?? null, customer: j.opportunity?.customerTradingName || j.opportunity?.customerLegalName || null })),
        total: Number(po.amount) || 0, // ex GST
        ...withGst(po.amount),
        priced: Boolean(po.quotedAt), // the prices are the supplier's quote
        quoteRequestedAt: po.quoteRequestedAt ?? null,
        quotedAt: po.quotedAt ?? null,
        quotedBy: po.quotedBy ? { id: po.quotedBy.id, name: po.quotedBy.name } : null,
        supplierQuoteRef: po.supplierQuoteRef ?? null,
        supplierQuote: po.supplierQuote ? { name: po.supplierQuote.name, size: po.supplierQuote.size ?? null, mime: po.supplierQuote.mime ?? null, uploadedAt: po.supplierQuote.uploadedAt ?? null, uploadedBy: po.supplierQuote.uploadedBy ?? null } : null,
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

/** ?businessUnitId= &status= &source= &supplierId= &search= &page= &pageSize= → one page of orders, newest first, with counts per status. */
export const listOrders = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const where = { businessUnitId };
    if (query.status === "awaiting_approval") Object.assign(where, { status: "quote_received", approvedAt: null, source: "inventory" });
    else if (query.status === "quotes") Object.assign(where, { status: { [Op.in]: UNSENT_PO_STATUSES }, source: "inventory" });
    else if (query.status === "open") where.status = { [Op.in]: OPEN_PO_STATUSES };
    else if (query.status) where.status = String(query.status);
    if (query.source) where.source = String(query.source);
    if (query.supplierId) where.supplierId = parseId(query.supplierId, "supplier id");
    const term = oneLine(query.search, 80);
    if (term) where[Op.or] = [{ ref: { [Op.iLike]: `%${term}%` } }, { supplier: { [Op.iLike]: `%${term}%` } }];
    const paging = pagingOf(query, { defaultSize: 25, maxSize: 200 });
    const { rows, count: total } = await PurchaseOrder.findAndCountAll({ where, include: ORDER_INCLUDE, order: [["createdAt", "DESC"], ["id", "DESC"]], limit: paging.limit, offset: paging.offset, distinct: true });
    const counts = await PurchaseOrder.findAll({ where: { businessUnitId }, attributes: ["status", [sequelize.fn("COUNT", sequelize.col("id")), "n"]], group: ["status"], raw: true });
    const awaiting = await PurchaseOrder.count({ where: { businessUnitId, source: "inventory", status: "quote_received", approvedAt: null } });
    const quotes = await PurchaseOrder.count({ where: { businessUnitId, source: "inventory", status: { [Op.in]: UNSENT_PO_STATUSES } } });
    return { data: rows.map(presentOrder), total, page: paging.page, pageSize: paging.pageSize, counts: { ...Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])), awaiting_approval: awaiting, quotes } };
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
/**
 * quote: the lines come from the order's own stored lines (recording a quote,
 * reopening) - a line keeps askedAllocations, and an allocation marked fit takes
 * what is still free of its request instead of being refused.
 */
const cleanLines = async (businessUnitId, supplierId, input, previous = [], transaction = null, { quote = false } = {}) => {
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
            const fit = quote && a?.fit === true;
            if (request.status !== "open" && !(earlier.get(requestId) > 0)) {
                if (fit) continue;
                throw httpError(400, `Line ${index + 1}: request ${requestId} is ${request.status}`);
            }
            if (amount > stillFree && !fit) throw httpError(400, `Line ${index + 1}: ${request.opportunity?.number ?? "the job"} still needs ${stillFree} ${stockUnitOf(product)} ordered on "${request.boqKey}", not ${amount}`);
            const take = fit ? q3(Math.min(amount, Math.max(0, stillFree))) : amount;
            if (take <= 0) continue;
            taken.set(requestId, q3((taken.get(requestId) ?? 0) + take));
            allocations.push({ requestId, opportunityId: request.opportunityId, jobNumber: request.opportunity?.number ?? null, boqKey: request.boqKey, quantity: take, receivedQty: 0 });
            allocated = q3(allocated + take);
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
            ...(quote && Array.isArray(raw.askedAllocations) && raw.askedAllocations.length
                ? { askedAllocations: raw.askedAllocations.map((a) => ({ requestId: Number(a.requestId), quantity: q3(a.quantity) })).filter((a) => a.requestId > 0 && a.quantity > 0) }
                : {}),
        });
    }
    return lines;
};

/**
 * Additional items - [{ description, quantity, unitCost }]: freight, consumables,
 * anything that is not a stocked product. Printed on the order and counted in its
 * total; never received into stock.
 */
const cleanExtras = (input) => {
    if (input === undefined || input === null) return [];
    if (!Array.isArray(input)) throw httpError(400, "extras must be a list of { description, quantity, unitCost }");
    if (input.length > 30) throw httpError(400, "At most 30 additional items on one order");
    return input.map((raw, index) => {
        const description = oneLine(raw?.description, 200);
        if (!description) throw httpError(400, `Additional item ${index + 1}: say what it is`);
        const quantity = positiveQty(raw?.quantity, `Additional item ${index + 1} quantity`);
        const unitCost = round2(raw?.unitCost === "" || raw?.unitCost === undefined || raw?.unitCost === null ? 0 : raw.unitCost);
        if (!Number.isFinite(unitCost) || unitCost < 0) throw httpError(400, `Additional item ${index + 1}: the cost must be an amount of 0 or more`);
        return { description, quantity, unitCost };
    });
};

/** The order total, ex GST: product lines plus additional items. */
const orderAmount = (lines, extras) =>
    round2(lines.reduce((s, l) => s + l.quantity * l.unitCost, 0) + (extras ?? []).reduce((s, e) => s + Number(e.quantity) * Number(e.unitCost || 0), 0));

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
        const extras = cleanExtras(body.extras);
        const amount = orderAmount(lines, extras);
        const created = await PurchaseOrder.create(
            {
                source: "inventory",
                businessUnitId,
                opportunityId: null,
                ref: await nextNumber(businessUnitId, transaction),
                supplierId: supplier.id,
                supplier: supplier.name,
                lines,
                extras,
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
    await jobsHistory(po.linkedJobs, `Quote request drafted in Procurement — ${po.ref} to ${supplier.name}`, actor);
    return getOrder(po.id, actor);
};

/** The people who approve orders in the unit (not `actor`) told that one waits for them. */
const askApprovers = async (po, actor) => {
    try {
        const approvers = (await usersWithPermissionIn(po.businessUnitId, "inventory.approve")).filter((u) => u.id !== actor?.id);
        if (approvers.length)
            await notify({
                event: "inventory.po.approval_needed",
                title: `Purchase order to approve: ${po.ref} — ${po.supplier}, ${money(po.amount)} ex GST`,
                body: `${actor?.name ?? "Someone"} entered ${po.supplier}'s quote on ${po.ref}. Open Procurement → Purchase orders to approve it before it is sent.`,
                userIds: approvers.map((u) => u.id),
                businessUnitId: po.businessUnitId,
                dedupeKey: `po-approval:${po.id}:${new Date(po.quotedAt ?? Date.now()).getTime()}`,
                actor,
            });
    } catch (err) {
        logger.warn(`PO ${po.ref}: approvers not notified — ${err.message}`);
    }
};

/** Drafts only: { supplierId?, lines?, extras?, warehouseId? | deliveryOpportunityId?, eta?, notes? }. A change takes the approval away. */
export const updateOrder = async (id, body = {}, actor) => {
    const before = await loadOrder(id, actor);
    if (before.source !== "inventory") throw httpError(409, "This order was raised on its job before Inventory — change it from the job's product allocation tab");
    if (before.status !== "draft") throw httpError(409, before.status === "quote_requested" || before.status === "quote_received" ? "The quote has been asked for - change quantities or take products off when you record the supplier's quote" : "Only a draft can be changed — this order has gone to the supplier");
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
        if (body.lines !== undefined) fields.lines = await cleanLines(po.businessUnitId, supplierId, body.lines, productLinesOf(po), transaction);
        if (body.extras !== undefined) fields.extras = cleanExtras(body.extras);
        if (fields.lines || fields.extras) fields.amount = orderAmount(fields.lines ?? productLinesOf(po), fields.extras ?? po.extras ?? []);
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
    if (po.source !== "inventory") throw httpError(409, "This order was raised on its job — remove it from the job's product allocation tab");
    if (!UNSENT_PO_STATUSES.includes(po.status)) throw httpError(409, "Only an order not yet sent as a purchase order can be removed — one that has gone to the supplier stays on record");
    const jobIds = (await PurchaseOrderJob.findAll({ where: { purchaseOrderId: po.id }, attributes: ["opportunityId"] })).map((j) => j.opportunityId);
    const quoteKey = po.supplierQuote?.key ?? null;
    await sequelize.transaction(async (transaction) => {
        await syncRequests(productLinesOf(po), [], transaction);
        await po.destroy({ transaction });
    });
    if (quoteKey) await removeStored(quoteKey, po.ref);
    await jobsHistory(jobIds, `${po.status === "draft" ? "Quote request" : "Purchase order"} removed in Procurement — ${po.ref}; what it held for the job is back on To order`, actor);
};

// ---- The workflow ------------------------------------------------------------------------

/** A draft approved — by someone holding inventory.approve who did not raise it (ADM excepted). */
export const approveOrder = async (id, actor) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "Only an order raised in Inventory is approved here");
    if (po.status === "draft" || po.status === "quote_requested") throw httpError(409, `Enter ${po.supplier}'s prices first (Record supplier quote), then approve ${po.ref}`);
    if (po.status !== "quote_received") throw httpError(409, `${po.ref} has already gone to the supplier`);
    if (po.approvedAt) throw httpError(409, `${po.ref} is already approved`);
    if (!isSuperAdmin(actor)) assertNotPurchaseOrderSelfApproval(actor, po);
    await po.update({ approvedAt: new Date(), approvedById: actor.id });
    const jobIds = (await PurchaseOrderJob.findAll({ where: { purchaseOrderId: po.id }, attributes: ["opportunityId"] })).map((j) => j.opportunityId);
    await jobsHistory(jobIds, `Purchase order approved — ${po.ref} by ${actor.name}`, actor);
    return getOrder(po.id, actor);
};

/**
 * The quote request emailed to the supplier (the screen opens the email): a draft
 * becomes quote_requested; asked again while it waits, nothing changes.
 */
export const requestQuote = async (id, actor) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "Only an order raised in Procurement asks for a quote");
    if (po.status === "quote_requested") return getOrder(po.id, actor);
    if (po.status !== "draft") throw httpError(409, po.status === "quote_received" ? `${po.supplier}'s quote is already recorded on ${po.ref}` : `${po.ref} has already gone to the supplier`);
    await po.update({ status: "quote_requested", quoteRequestedAt: new Date() });
    const jobIds = (await PurchaseOrderJob.findAll({ where: { purchaseOrderId: po.id }, attributes: ["opportunityId"] })).map((j) => j.opportunityId);
    await jobsHistory(jobIds, `Quote requested from ${po.supplier} — ${po.ref}`, actor);
    return getOrder(po.id, actor);
};

/**
 * The supplier's quote, typed in: { lines: [{ lineId, quantity, unitCost }], extras?, supplierQuoteRef? }.
 * Every product kept needs its unit price (ex GST); a line left out is taken off, and
 * what the jobs asked for that is no longer ordered goes back to To order. Before the
 * purchase order is sent, any number of times: each time it needs approval again.
 */
export const recordQuote = async (id, body = {}, actor) => {
    const before = await loadOrder(id, actor);
    if (before.source !== "inventory") throw httpError(409, "Only an order raised in Procurement takes a supplier's quote");
    if (!UNSENT_PO_STATUSES.includes(before.status)) throw httpError(409, `${before.ref} has already gone to the supplier as a purchase order`);
    const jobsBefore = (await PurchaseOrderJob.findAll({ where: { purchaseOrderId: before.id }, attributes: ["opportunityId"] })).map((j) => j.opportunityId);
    let effects;
    const po = await sequelize.transaction(async (transaction) => {
        const locked = await loadOrder(id, actor, { transaction, lock: true });
        if (!UNSENT_PO_STATUSES.includes(locked.status)) throw httpError(409, `${locked.ref} has already gone to the supplier as a purchase order`);
        const previous = productLinesOf(locked);
        const checked = quoteInput(previous, body.lines);
        if (checked.errors) throw httpError(400, checked.errors[0].message, checked.errors);
        const lines = await cleanLines(locked.businessUnitId, locked.supplierId, checked.input, previous, transaction, { quote: true });
        if (locked.deliveryOpportunityId && lines.some((l) => q3(l.allocations.reduce((s, a) => s + a.quantity, 0)) < l.quantity))
            throw httpError(400, "This order is delivered to a job's site, so it carries only that job's goods: a quantity can go down but not above what the job needs. To order extra for stock, deliver to a warehouse instead.");
        const extras = body.extras === undefined ? cleanExtras(locked.extras ?? []) : cleanExtras(body.extras);
        effects = quoteEffects(previous, lines);
        const ref = body.supplierQuoteRef === undefined ? locked.supplierQuoteRef : oneLine(body.supplierQuoteRef, 60) || null;
        await locked.update(
            {
                lines,
                extras,
                amount: orderAmount(lines, extras),
                status: "quote_received",
                quotedAt: new Date(),
                quotedById: actor?.id ?? null,
                quoteRequestedAt: locked.quoteRequestedAt ?? null,
                supplierQuoteRef: ref,
                approvedAt: null,
                approvedById: null,
            },
            { transaction }
        );
        await syncRequests(previous, lines, transaction);
        locked.linkedJobs = await linkJobs(locked, lines, transaction);
        return locked;
    });
    const changes = [
        ...effects.removed.map((r) => `${r.label} taken off`),
        ...effects.backToOrder.map((r) => `${q3(r.quantity)} ${r.label} back to To order`),
        ...effects.backForJobs.map((r) => `${q3(r.quantity)} ${r.label} ordered for the jobs again`),
        ...effects.extraStock.map((r) => `${q3(r.quantity)} extra ${r.label} for stock`),
    ];
    await jobsHistory([...new Set([...jobsBefore, ...po.linkedJobs])], `Supplier quote recorded — ${po.ref} from ${po.supplier}, ${money(po.amount)} ex GST${changes.length ? ` (${changes.join("; ")})` : ""}`, actor);
    await askApprovers(po, actor);
    return getOrder(po.id, actor);
};

// ---- The supplier's quote file --------------------------------------------------------

const QUOTE_EXTENSIONS = new Set(["pdf", "jpg", "jpeg", "png", "webp", "heic", "gif", "doc", "docx", "xls", "xlsx", "csv", "eml", "msg"]);
const safeName = (name) => (String(name || "quote").split(/[\\/]/).pop().replace(/[^\w.\-]+/g, "_").slice(0, 80) || "quote");
const removeStored = async (key, ref) => {
    try {
        await storage.remove(key);
    } catch (err) {
        logger.warn(`PO ${ref}: the old quote file ${key} could not be deleted - ${err.message}`);
    }
};

/** The supplier's quote file (PDF, photo, Office file or saved email) on the order, replacing any earlier one. Before the purchase order is sent. */
export const uploadQuoteFile = async (id, file, actor) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "Only an order raised in Procurement takes a supplier's quote");
    if (!UNSENT_PO_STATUSES.includes(po.status)) throw httpError(409, `${po.ref} has already gone to the supplier as a purchase order - its quote can't be changed now`);
    if (!file) throw httpError(400, 'Attach the quote in the "file" field');
    const extension = extensionOf(file.originalname);
    if (!QUOTE_EXTENSIONS.has(extension)) throw httpError(400, `${file.originalname}: upload the quote as a PDF, a photo, an Office file or a saved email`);
    const key = `purchase-orders/${po.ref.replace(/[^A-Za-z0-9_-]+/g, "_")}/${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${safeName(file.originalname)}`;
    const mime = MIME_BY_EXTENSION[extension] || "application/octet-stream";
    await storage.put(key, file.buffer, { contentType: mime, filename: file.originalname });
    const earlier = po.supplierQuote?.key ?? null;
    await po.update({ supplierQuote: { key, name: String(file.originalname).slice(0, 255), size: file.size, mime, uploadedAt: new Date().toISOString(), uploadedById: actor?.id ?? null, uploadedBy: actor?.name ?? null } });
    if (earlier && earlier !== key) await removeStored(earlier, po.ref);
    return getOrder(po.id, actor);
};

/** The quote file taken off the order (and out of storage), before the purchase order is sent. */
export const removeQuoteFile = async (id, actor) => {
    const po = await loadOrder(id, actor);
    if (!UNSENT_PO_STATUSES.includes(po.status)) throw httpError(409, `${po.ref} has already gone to the supplier as a purchase order - its quote stays on record`);
    if (!po.supplierQuote) throw httpError(404, "There is no quote file on this order");
    const key = po.supplierQuote.key;
    await po.update({ supplierQuote: null });
    if (key) await removeStored(key, po.ref);
    return getOrder(po.id, actor);
};

/** The quote file, opened for sending: { name, mime, file: { body, size } }. */
export const getQuoteFile = async (id, actor) => {
    const po = await loadOrder(id, actor);
    if (!po.supplierQuote?.key) throw httpError(404, "There is no quote file on this order");
    return { name: po.supplierQuote.name, mime: po.supplierQuote.mime || "application/octet-stream", file: await storage.open(po.supplierQuote.key) };
};

/** Each quoted price becomes this supplier's price for the product (kept in its price history), as the order goes out. */
const saveQuotedPrices = async (po, actor) => {
    for (const line of productLinesOf(po)) {
        const unitCost = round2(line.unitCost);
        if (!(unitCost > 0)) continue;
        const stamp = { unitCost, at: new Date().toISOString(), byId: actor?.id ?? null, byName: actor?.name ?? null, source: po.ref };
        const existing = await EquipmentSupplierPrice.findOne({ where: { equipmentId: line.productId, supplierId: po.supplierId } });
        if (existing) {
            if (round2(existing.unitCost) === unitCost) continue;
            await existing.update({ unitCost, updatedById: actor?.id ?? null, priceHistory: [stamp, ...(existing.priceHistory ?? [])].slice(0, 20) });
        } else {
            await EquipmentSupplierPrice.create({ equipmentId: line.productId, supplierId: po.supplierId, unitCost, updatedById: actor?.id ?? null, priceHistory: [stamp] });
            const product = await Equipment.findByPk(line.productId, { attributes: ["id", "preferredSupplierId"] });
            if (product && !product.preferredSupplierId) await product.update({ preferredSupplierId: po.supplierId });
        }
    }
};

/** The priced purchase order sent to the supplier: their quote recorded, approved, and not flagged for review. */
export const sendOrder = async (id, body = {}, actor) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "This order was raised on its job — send it from the job's product allocation tab");
    if (po.status === "draft" || po.status === "quote_requested") throw httpError(409, `Enter ${po.supplier}'s prices first (Record supplier quote) - ${po.ref} goes out as a purchase order once it is priced and approved`);
    if (po.status !== "quote_received") throw httpError(409, `${po.ref} has already gone to the supplier`);
    if (productLinesOf(po).some((l) => !(Number(l.unitCost) > 0))) throw httpError(409, `Every product on ${po.ref} needs the supplier's price - record their quote again`);
    if (!po.approvedAt) throw httpError(409, `${po.ref} needs approval before it is sent`);
    if (po.reviewFlag) throw httpError(409, `${po.ref} is flagged for review since a job's approvals were reopened — check it, then mark it reviewed`);
    const jobIds = (await PurchaseOrderJob.findAll({ where: { purchaseOrderId: po.id }, attributes: ["opportunityId"] })).map((j) => j.opportunityId);
    await po.update({ status: "sent", sentAt: body.sentAt ? new Date(body.sentAt) : new Date() });
    try {
        await saveQuotedPrices(po, actor);
    } catch (err) {
        logger.warn(`PO ${po.ref}: sent, but the quoted prices were not saved as the supplier's prices - ${err.message}`);
    }
    await jobsHistory(jobIds, `Purchase order sent — ${po.ref} to ${po.supplier}, ${money(po.amount)} ex GST`, actor);
    // linkToken: the supplier's link, for the email the sender is about to open.
    return { ...(await getOrder(po.id, actor)), linkToken: linkTokenFor(await ensureLinkSalt(po)) };
};

// ---- The supplier's link ---------------------------------------------------------------
// A short token - "<order id>.<signature>" - the signature a keyed hash of the
// order and its link_salt, so nothing secret is stored and the same link works
// every time the order is emailed. A new salt cancels the link.

const LINK_DAYS = 60;
const linkMac = (po) => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET env var is not set");
    return crypto.createHmac("sha256", process.env.JWT_SECRET).update(`po-link:${po.id}:${po.linkSalt}`).digest("base64url").slice(0, 32);
};
export const linkTokenFor = (po) => `${po.id}.${linkMac(po)}`;
const ensureLinkSalt = async (po) => {
    if (!po.linkSalt) await po.update({ linkSalt: crypto.randomBytes(12).toString("hex") });
    return po;
};
/** The order a link opens, or null for a bad, cancelled or expired one. */
const orderFromToken = async (token) => {
    const [idPart, mac] = String(token || "").split(".");
    const id = Number(idPart);
    if (!Number.isInteger(id) || id <= 0 || !mac) return null;
    const po = await PurchaseOrder.findByPk(id, { include: ORDER_INCLUDE });
    if (!po || !po.linkSalt || po.source !== "inventory" || UNSENT_PO_STATUSES.includes(po.status)) return null;
    const expected = Buffer.from(linkMac(po));
    const given = Buffer.from(mac);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    if (po.sentAt && Date.now() - new Date(po.sentAt).getTime() > LINK_DAYS * 86400000) return null;
    return po;
};

/** The supplier link for an order that has gone out - to email it again. */
export const orderLink = async (id, actor) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "This order was raised on its job - email it from the job's product allocation tab");
    if (UNSENT_PO_STATUSES.includes(po.status)) throw httpError(409, `${po.ref} has not been sent as a purchase order yet`);
    await ensureLinkSalt(po);
    return { ...(await getOrder(po.id, actor)), linkToken: linkTokenFor(po) };
};

const notFoundLink = () => httpError(404, "This purchase order link is not valid. Please ask us to send it again.");

/**
 * What the supplier's link opens: the order as the supplier needs it (and for
 * the page to draw its PDF) - no jobs, customers or approvals - and whether it
 * still waits for their answer. `state`: open | accepted | rejected | closed.
 */
export const getPublicOrder = async (token) => {
    const po = await orderFromToken(token);
    if (!po) throw notFoundLink();
    const order = presentOrder(po);
    const unit = await BusinessUnit.findByPk(po.businessUnitId);
    return {
        number: order.number,
        state: po.supplierResponse ?? (po.status === "sent" ? "open" : "closed"),
        sentAt: order.sentAt,
        createdAt: order.createdAt,
        eta: order.eta,
        notes: order.notes,
        supplier: { name: order.supplier.name, email: order.supplier.email ?? null, phone: order.supplier.phone ?? null },
        deliverTo: order.deliverTo,
        // The prices go to the supplier only when they are their own quote.
        priced: order.priced,
        supplierQuoteRef: order.priced ? order.supplierQuoteRef : null,
        lines: order.lines.map((l) => ({ label: l.label ?? null, name: l.name ?? null, sku: l.sku ?? null, quantity: l.quantity, unit: l.unit ?? null, ...(order.priced ? { unitCost: l.unitCost, lineTotal: l.lineTotal } : {}) })),
        extras: order.extras.map((x) => ({ description: x.description, quantity: x.quantity, ...(order.priced ? { unitCost: x.unitCost } : {}) })),
        ...(order.priced ? { total: order.total, gst: order.gst, totalIncGst: order.totalIncGst } : {}),
        response: order.supplierResponse,
        business: { code: unit?.code ?? null, name: unit?.name ?? null, legalName: unit?.legalName ?? null, brand: unit?.brand ?? null },
    };
};

/**
 * The supplier's answer from the link: { decision: accept | reject, name,
 * note?, deliveryDate? }. Once, while the order waits for it (status "sent").
 * Accepting confirms the order (and records their delivery date as the ETA);
 * rejecting needs a reason, releases the stock requests the order covered
 * (they go back to To order) and marks it rejected. The people who raised and
 * approved the order are told.
 */
export const respondToOrder = async (token, body = {}) => {
    const found = await orderFromToken(token);
    if (!found) throw notFoundLink();
    const decision = body.decision === "accept" ? "accepted" : body.decision === "reject" ? "rejected" : null;
    if (!decision) throw httpError(400, "decision must be accept or reject");
    const name = oneLine(body.name, 120);
    if (!name) throw httpError(400, "Enter your name", [{ field: "name", message: "Enter your name." }]);
    const note = multiLine(body.note, 2000) || null;
    if (decision === "rejected" && !note) throw httpError(400, "Say why you are rejecting the order", [{ field: "note", message: "Give a reason." }]);
    let deliveryDate = null;
    if (decision === "accepted" && body.deliveryDate) {
        deliveryDate = String(body.deliveryDate).slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate) || Number.isNaN(Date.parse(deliveryDate))) throw httpError(400, "Enter the delivery date as a valid date", [{ field: "deliveryDate", message: "Enter a valid date." }]);
    }

    let po;
    await sequelize.transaction(async (transaction) => {
        po = await PurchaseOrder.findByPk(found.id, { transaction, lock: transaction.LOCK.UPDATE });
        if (po.supplierResponse) throw httpError(409, `This order has already been ${po.supplierResponse}.`);
        if (po.status !== "sent") throw httpError(409, "This order is no longer waiting for an answer.");
        await po.update(
            {
                supplierResponse: decision,
                supplierRespondedAt: new Date(),
                supplierResponseName: name,
                supplierResponseNote: note,
                ...(decision === "accepted" ? { status: "confirmed", confirmedAt: new Date(), ...(deliveryDate ? { eta: deliveryDate } : {}) } : { status: "rejected" }),
            },
            { transaction }
        );
        if (decision === "rejected") await syncRequests(productLinesOf(po), [], transaction);
    });

    const jobIds = (await PurchaseOrderJob.findAll({ where: { purchaseOrderId: po.id }, attributes: ["opportunityId"] })).map((j) => j.opportunityId);
    await jobsHistory(jobIds, `Purchase order ${po.ref} ${decision} by ${po.supplier} (${name})${note ? ` - ${note}` : ""}`, null);
    try {
        await notify({
            event: "inventory.purchase_order.responded",
            title: `${po.ref} ${decision} by ${po.supplier}`,
            body: `${name} ${decision === "accepted" ? "accepted" : "rejected"} the order${deliveryDate ? `, delivery ${deliveryDate}` : ""}${note ? `: ${note}` : "."}${decision === "rejected" ? " Its job requests are back on To order." : ""}`,
            userIds: [po.createdById, po.approvedById].filter(Boolean),
            businessUnitId: po.businessUnitId,
        });
    } catch (err) {
        logger.warn(`PO ${po.ref}: the answer was saved but nobody could be told - ${err.message}`);
    }
    return getPublicOrder(token);
};

/**
 * A rejected order back to its quote, to change and send again: the answer is cleared and it needs approval once more.
 * { fresh: true } (re-raising it with another supplier) makes it a new quote request instead: the quoted prices, the
 * supplier's quote number and their quote file go.
 */
export const reopenOrder = async (id, actor, body = {}) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "Only an order raised in Inventory is reopened here");
    if (po.status !== "rejected") throw httpError(409, "Only a rejected order is reopened");
    const fresh = body?.fresh === true || !po.quotedAt;
    const oldQuoteKey = fresh ? po.supplierQuote?.key ?? null : null;
    await sequelize.transaction(async (transaction) => {
        const locked = await loadOrder(id, actor, { transaction, lock: true });
        // The stock requests it covered were released on rejection: take them again - refused if another order has taken them since.
        const input = productLinesOf(locked).map((l) => ({
            productId: l.productId,
            quantity: l.quantity,
            unitCost: l.unitCost,
            askedAllocations: l.askedAllocations,
            allocations: (l.allocations ?? []).map((a) => ({ requestId: a.requestId, quantity: a.quantity })),
        }));
        const lines = await cleanLines(locked.businessUnitId, locked.supplierId, input, [], transaction, { quote: true });
        await syncRequests([], lines, transaction);
        // Back to its recorded quote (prices kept) to change and send again; fresh, or never priced, back to a quote request.
        await locked.update(
            {
                lines,
                status: fresh ? "draft" : "quote_received",
                ...(fresh ? { quotedAt: null, quotedById: null, quoteRequestedAt: null, supplierQuoteRef: null, supplierQuote: null } : {}),
                approvedAt: null, approvedById: null, sentAt: null, confirmedAt: null, supplierResponse: null, supplierRespondedAt: null, supplierResponseName: null, supplierResponseNote: null, linkSalt: null },
            { transaction }
        );
    });
    if (oldQuoteKey) await removeStored(oldQuoteKey, po.ref);
    return getOrder(po.id, actor);
};

/** { status: confirmed | scheduled, scheduledFor?, eta?, reviewed? } — the supplier's confirmation and the delivery slot; reviewed clears a review flag. */
export const updateOrderStatus = async (id, body = {}, actor) => {
    const po = await loadOrder(id, actor);
    if (po.source !== "inventory") throw httpError(409, "This order was raised on its job — update it from the job's product allocation tab");
    const fields = {};
    if (body.reviewed === true && po.reviewFlag) fields.reviewFlag = null;
    if (body.eta !== undefined) fields.eta = body.eta ? String(body.eta).slice(0, 10) : null;
    if (body.scheduledFor !== undefined) fields.scheduledFor = body.scheduledFor ? String(body.scheduledFor).slice(0, 10) : null;
    if (body.status !== undefined && body.status !== po.status) {
        if (!["confirmed", "scheduled"].includes(body.status)) throw httpError(400, "status here is confirmed or scheduled — send, receive and approve have their own steps");
        if (UNSENT_PO_STATUSES.includes(po.status)) throw httpError(409, `${po.ref} has not been sent yet`);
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
    if (before.source !== "inventory") throw httpError(409, "This order was raised on its job — record its delivery on the job's product allocation tab");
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
