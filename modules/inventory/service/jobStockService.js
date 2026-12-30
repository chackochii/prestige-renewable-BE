// Jobs and stock: what each job's BOQ needs and how much of it is issued,
// reserved, on order or still to order — read by procurement (the BOQ's stock
// column and the job's orders), by Inventory → Jobs and → To order, and by the
// purchase orders. Reads only: it imports no service that could import it
// back (procurementService imports this).
//
// Quantities here are stock items: a BOQ line in quote units (13.5 kWh) is
// turned into whole items with the product's unitsPerStockItem.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { q3, productLabel, productsForLines, stockUnitOf, toStockUnits } from "./shared.js";

const { PurchaseOrder, PurchaseOrderJob, StockReservation, StockMovement, StockLevel, StockRequest, Warehouse, Opportunity, ProcurementJob } = db;

/** Stages whose BOQ is still being supplied: procurement & delivery, construction. */
export const SUPPLY_STAGES = [6, 7];
/** An order that may still bring goods: anything not fully received. */
export const OPEN_PO_STATUSES = ["draft", "quote_requested", "quote_received", "sent", "confirmed", "scheduled"];
// Not yet sent to the supplier as a purchase order: the quote request stages.
export const UNSENT_PO_STATUSES = ["draft", "quote_requested", "quote_received"];

const qtyOf = (value) => Number(value) || 0;

/** An Inventory order's product lines (a job order's lines are BOQ keys, not objects). */
export const productLinesOf = (po) => (po?.source === "inventory" && Array.isArray(po.lines) ? po.lines.filter((line) => line && typeof line === "object") : []);

export const remainingOf = (entry) => Math.max(0, q3(qtyOf(entry.quantity) - qtyOf(entry.receivedQty)));

/** The allocations of an Inventory order to one job, each with its line. */
export const allocationsForJob = (po, opportunityId) =>
    productLinesOf(po).flatMap((line) =>
        (Array.isArray(line.allocations) ? line.allocations : []).filter((a) => Number(a.opportunityId) === Number(opportunityId)).map((a) => ({ ...a, line }))
    );

/**
 * Every order that covers any of these jobs — orders raised on the job
 * before Inventory, and Inventory orders linked through purchase_order_jobs.
 * Each row comes back with coveredJobIds (not stored) so callers can group by job.
 */
export const purchaseOrdersForJobs = async (opportunityIds, { transaction = null, where = {} } = {}) => {
    const ids = [...new Set((opportunityIds ?? []).map(Number).filter(Boolean))];
    if (!ids.length) return [];
    const wanted = new Set(ids);
    const links = await PurchaseOrderJob.findAll({ where: { opportunityId: { [Op.in]: ids } }, attributes: ["purchaseOrderId", "opportunityId"], transaction });
    const linked = new Map();
    for (const link of links) {
        if (!linked.has(link.purchaseOrderId)) linked.set(link.purchaseOrderId, new Set());
        linked.get(link.purchaseOrderId).add(link.opportunityId);
    }
    const or = [{ opportunityId: { [Op.in]: ids } }];
    if (linked.size) or.push({ id: { [Op.in]: [...linked.keys()] } });
    const orders = await PurchaseOrder.findAll({ where: { ...where, [Op.or]: or }, order: [["id", "ASC"]], transaction });
    for (const po of orders) {
        const covered = po.opportunityId ? [po.opportunityId] : [...(linked.get(po.id) ?? [])];
        po.coveredJobIds = covered.filter((id) => wanted.has(Number(id)));
    }
    return orders;
};

/** jobStockStatus's arithmetic, over rows already loaded for this one job. */
const statusFrom = (opportunityId, boqLines, { products, reservations, movements, orders, requests }) => {
    const issuedPool = new Map(); // product id → issued net (issues are negative movements)
    for (const m of movements) issuedPool.set(m.equipmentId, q3((issuedPool.get(m.equipmentId) ?? 0) - qtyOf(m.quantity)));
    const reservedByKey = new Map();
    for (const r of reservations) if (r.status === "active") reservedByKey.set(r.boqKey, q3((reservedByKey.get(r.boqKey) ?? 0) + qtyOf(r.quantity) - qtyOf(r.issuedQty)));
    const onOrderByKey = new Map();
    for (const po of orders) {
        if (!OPEN_PO_STATUSES.includes(po.status)) continue;
        for (const alloc of allocationsForJob(po, opportunityId)) onOrderByKey.set(alloc.boqKey, q3((onOrderByKey.get(alloc.boqKey) ?? 0) + remainingOf(alloc)));
    }

    // Asked of Inventory and not yet on an order.
    const requestedByKey = new Map();
    for (const r of requests) requestedByKey.set(r.boqKey, q3((requestedByKey.get(r.boqKey) ?? 0) + Math.max(0, qtyOf(r.quantity) - qtyOf(r.orderedQty))));

    const lines = [];
    for (const line of boqLines) {
        const product = products.get(line.key);
        if (!product) continue;
        const needed = toStockUnits(qtyOf(line.siteQty), product);
        const pool = issuedPool.get(product.id) ?? 0;
        const issued = Math.max(0, Math.min(needed, pool));
        issuedPool.set(product.id, q3(pool - issued));
        const reserved = reservedByKey.get(line.key) ?? 0;
        const onOrder = onOrderByKey.get(line.key) ?? 0;
        const requested = requestedByKey.get(line.key) ?? 0;
        // Still to secure: not issued, not held, not on an order, not asked of Inventory yet.
        const toOrder = Math.max(0, q3(needed - issued - reserved - onOrder - requested));
        const covered = issued + reserved + onOrder + requested;
        const status =
            needed <= 0 ? "none" : issued >= needed ? "issued" : issued + reserved >= needed ? "reserved" : toOrder === 0 ? (onOrder > 0 && requested === 0 ? "on_order" : "requested") : covered > 0 ? "partly" : "to_order";
        lines.push({
            key: line.key,
            productId: product.id,
            product: { id: product.id, name: product.name, label: productLabel(product), unit: stockUnitOf(product), quoteUnit: product.unit, trackSerials: Boolean(product.trackSerials), unitsPerStockItem: Number(product.unitsPerStockItem) || 1 },
            siteQty: qtyOf(line.siteQty),
            needed,
            issued,
            reserved,
            onOrder,
            requested,
            toOrder,
            status,
        });
    }
    return {
        lines,
        ready: lines.length > 0 && lines.every((l) => l.issued + l.reserved >= l.needed),
        reservations,
        orders,
    };
};

/**
 * One job's stock picture, line by line, for the material lines of its BOQ
 * that are products: { lines: [{ key, product, needed, issued, reserved,
 * onOrder, toOrder, status }], ready, reservations, orders }. Issued stock
 * counts against the job's lines of that product in BOQ order.
 */
export const jobStockStatus = async (opportunity, boqLines = [], { transaction = null, products: known = null, orders: knownOrders = null } = {}) => {
    const products = known ?? (await productsForLines(boqLines, { transaction }));
    const productIds = [...new Set([...products.values()].map((p) => p.id))];
    const [reservations, movements, orders, requests] = await Promise.all([
        StockReservation.findAll({ where: { opportunityId: opportunity.id, status: { [Op.ne]: "released" } }, transaction }),
        productIds.length
            ? StockMovement.findAll({
                  where: { opportunityId: opportunity.id, equipmentId: { [Op.in]: productIds }, kind: { [Op.in]: ["issue", "return"] }, status: "posted" },
                  attributes: ["equipmentId", "quantity"],
                  transaction,
              })
            : [],
        knownOrders ?? purchaseOrdersForJobs([opportunity.id], { transaction }),
        StockRequest.findAll({ where: { opportunityId: opportunity.id, status: "open" }, transaction }),
    ]);
    return statusFrom(opportunity.id, boqLines, { products, reservations, movements, orders, requests });
};

/** Rows grouped by the job they belong to → Map(job id → [row]). */
const byJob = (rows) => {
    const out = new Map();
    for (const row of rows) {
        if (!out.has(row.opportunityId)) out.set(row.opportunityId, []);
        out.get(row.opportunityId).push(row);
    }
    return out;
};

/**
 * jobStockStatus for many jobs at once, in the same handful of queries however
 * many there are: jobs [{ id, boq }] → Map(job id → status).
 */
export const jobStockStatuses = async (jobs = [], { transaction = null } = {}) => {
    const out = new Map();
    if (!jobs.length) return out;
    const ids = jobs.map((job) => job.id);
    // Line keys repeat from job to job, so the products are matched under job-and-key.
    const keyFor = (jobId, key) => `${jobId}\n${key}`;
    const found = await productsForLines(
        jobs.flatMap((job) => (job.boq ?? []).map((line) => line && { ...line, key: keyFor(job.id, line.key) })),
        { transaction }
    );
    const productIds = [...new Set([...found.values()].map((p) => p.id))];
    const [reservations, movements, orders, requests] = await Promise.all([
        StockReservation.findAll({ where: { opportunityId: { [Op.in]: ids }, status: { [Op.ne]: "released" } }, transaction }),
        productIds.length
            ? StockMovement.findAll({
                  where: { opportunityId: { [Op.in]: ids }, equipmentId: { [Op.in]: productIds }, kind: { [Op.in]: ["issue", "return"] }, status: "posted" },
                  attributes: ["opportunityId", "equipmentId", "quantity"],
                  transaction,
              })
            : [],
        purchaseOrdersForJobs(ids, { transaction }),
        StockRequest.findAll({ where: { opportunityId: { [Op.in]: ids }, status: "open" }, transaction }),
    ]);
    const reservationsOf = byJob(reservations);
    const movementsOf = byJob(movements);
    const requestsOf = byJob(requests);
    const ordersOf = byJob(orders.flatMap((po) => po.coveredJobIds.map((opportunityId) => ({ opportunityId: Number(opportunityId), po }))));
    for (const job of jobs) {
        const boq = job.boq ?? [];
        const products = new Map();
        for (const line of boq) {
            const product = line && found.get(keyFor(job.id, line.key));
            if (product) products.set(line.key, product);
        }
        out.set(
            job.id,
            statusFrom(job.id, boq, {
                products,
                reservations: reservationsOf.get(job.id) ?? [],
                movements: movementsOf.get(job.id) ?? [],
                orders: (ordersOf.get(job.id) ?? []).map((entry) => entry.po),
                requests: requestsOf.get(job.id) ?? [],
            })
        );
    }
    return out;
};

/** Free stock (on hand less reserved) per product across a unit's active warehouses → Map(product id → { onHand, reserved, available, reorderLevel }). */
export const unitStockTotals = async (businessUnitId, productIds = null, { transaction = null, warehouseId = null } = {}) => {
    const levels = await StockLevel.findAll({
        where: { ...(productIds ? { equipmentId: { [Op.in]: productIds } } : {}), ...(warehouseId ? { warehouseId } : {}) },
        include: [{ model: Warehouse, as: "warehouse", attributes: ["id", "businessUnitId", "isActive"], where: { businessUnitId, isActive: true }, required: true }],
        transaction,
    });
    const totals = new Map();
    for (const level of levels) {
        const t = totals.get(level.equipmentId) ?? { onHand: 0, reserved: 0, available: 0, reorderLevel: null };
        t.onHand = q3(t.onHand + qtyOf(level.onHand));
        t.reserved = q3(t.reserved + qtyOf(level.reserved));
        t.available = q3(t.onHand - t.reserved);
        if (level.reorderLevel !== null && level.reorderLevel !== undefined) t.reorderLevel = q3((t.reorderLevel ?? 0) + qtyOf(level.reorderLevel));
        totals.set(level.equipmentId, t);
    }
    return totals;
};

const supplyWhere = (businessUnitId) => ({ businessUnitId, stage: { [Op.in]: SUPPLY_STAGES }, lifecycle: "Active" });
const BRIEF_FIELDS = ["id", "number", "stage", "businessUnitId", "customerLegalName", "customerTradingName", "siteSuburb", "operationalCoordinatorId"];

/** The unit's jobs still being supplied, with their procurement records: [{ opportunity, row }]. */
export const supplyJobs = async (businessUnitId, { transaction = null } = {}) => {
    const jobs = await Opportunity.findAll({
        where: supplyWhere(businessUnitId),
        attributes: BRIEF_FIELDS,
        order: [["id", "ASC"]],
        transaction,
    });
    if (!jobs.length) return [];
    const rows = await ProcurementJob.findAll({ where: { opportunityId: { [Op.in]: jobs.map((j) => j.id) } }, transaction });
    const rowOf = new Map(rows.map((r) => [r.opportunityId, r]));
    return jobs.filter((j) => rowOf.has(j.id)).map((opportunity) => ({ opportunity, row: rowOf.get(opportunity.id) }));
};

/** The same jobs, one page of them: { rows: [ProcurementJob with .opportunity], count }. */
export const supplyJobsPage = (businessUnitId, { offset, limit }) =>
    ProcurementJob.findAndCountAll({
        attributes: ["id", "opportunityId", "boq"],
        include: [{ model: Opportunity, as: "opportunity", required: true, attributes: BRIEF_FIELDS, where: supplyWhere(businessUnitId) }],
        order: [["opportunityId", "ASC"]],
        offset,
        limit,
    });

/** The same jobs, all of them, named only — for pickers that need no stock figures. */
export const supplyJobBriefs = async (businessUnitId) => {
    const rows = await ProcurementJob.findAll({
        attributes: ["opportunityId"],
        include: [{ model: Opportunity, as: "opportunity", required: true, attributes: BRIEF_FIELDS, where: supplyWhere(businessUnitId) }],
        order: [["opportunityId", "ASC"]],
    });
    return rows.map((row) => jobBrief(row.opportunity));
};

export const jobBrief = (opportunity) => ({
    id: opportunity.id,
    number: opportunity.number,
    stage: opportunity.stage,
    customer: opportunity.customerTradingName || opportunity.customerLegalName || null,
    suburb: opportunity.siteSuburb ?? null,
});

/**
 * Free stock per product in each of a unit's active warehouses →
 * Map(product id → [{ warehouseId, onHand, reserved, available }]). Warehouses
 * that hold none of it are left out of its list.
 */
export const availabilityByWarehouse = async (businessUnitId, productIds, { transaction = null } = {}) => {
    const ids = [...new Set((productIds ?? []).map(Number).filter(Boolean))];
    const out = new Map(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    const levels = await StockLevel.findAll({
        where: { equipmentId: { [Op.in]: ids } },
        include: [{ model: Warehouse, as: "warehouse", attributes: ["id"], where: { businessUnitId, isActive: true }, required: true }],
        transaction,
    });
    for (const level of levels) {
        const onHand = qtyOf(level.onHand);
        const reserved = qtyOf(level.reserved);
        if (onHand <= 0 && reserved <= 0) continue;
        out.get(level.equipmentId).push({ warehouseId: level.warehouseId, onHand, reserved, available: q3(onHand - reserved) });
    }
    return out;
};

/**
 * The unit's active warehouses ranked by how near they are to a job's site,
 * by postcode: the same postcode first, then the same state, then whichever
 * postcode number is closest (Australian postcodes run roughly north-south
 * and east-west by region, so the numbers are a fair stand-in for distance).
 * A warehouse without a postcode comes last. → [{ …warehouse, rank, nearness }]
 */
export const rankWarehouses = (warehouses, site = {}) => {
    const postcode = String(site.postcode ?? "").trim();
    const state = String(site.state ?? "").trim().toUpperCase();
    const code = /^\d{4}$/.test(postcode) ? Number(postcode) : null;
    const scored = warehouses.map((w) => {
        const wp = String(w.postcode ?? "").trim();
        const wcode = /^\d{4}$/.test(wp) ? Number(wp) : null;
        let tier = 3;
        let nearness = "No postcode on file";
        if (code !== null && wcode !== null && wp === postcode) {
            tier = 0;
            nearness = "Same postcode";
        } else if (state && w.state && String(w.state).toUpperCase() === state) {
            tier = 1;
            nearness = code !== null && wcode !== null ? `Same state · postcode ${Math.abs(code - wcode)} away` : "Same state";
        } else if (code !== null && wcode !== null) {
            tier = 2;
            nearness = `Other state · postcode ${Math.abs(code - wcode)} away`;
        }
        return { w, tier, gap: code !== null && wcode !== null ? Math.abs(code - wcode) : Number.MAX_SAFE_INTEGER, nearness };
    });
    scored.sort((a, b) => a.tier - b.tier || a.gap - b.gap || (b.w.isDefault ? 1 : 0) - (a.w.isDefault ? 1 : 0) || String(a.w.name).localeCompare(String(b.w.name)));
    return scored.map(({ w, nearness }, index) => ({ ...w, rank: index + 1, nearness }));
};
