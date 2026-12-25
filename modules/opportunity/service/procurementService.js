// Procurement & delivery (stage 6) — the materials of a job, secured from stock.
//
// Each job gets a materials list (the BOQ) from its accepted quote. For every
// product line the coordinator:
//   1. sees which warehouses hold it, nearest the site first (by postcode —
//      jobStockService.rankWarehouses), and how many are free in each;
//   2. reserves the quantity from one warehouse, or splits it across several
//      (6 from one, 4 from another) — the stock is held for the job, and the
//      Inventory page shows it against the job;
//   3. for whatever no warehouse can cover, raises a stock request to
//      Inventory (stockRequestService), which orders it; the goods are held
//      for the job as they arrive.
// A quote reserves nothing — reservation starts here.
//
// The job leaves procurement once every stocked line is covered by issued or
// reserved stock (procurementBlocker). It leaves construction once every
// construction task is done (constructionBlocker); the Green Deal job id is optional.
//
// The old BOQ-vs-site checklists (CL-11 to CL-14), supplier quotes and
// price-variation approvals were removed in this rebuild; purchase orders are
// raised in Inventory. Orders raised on a job before are still shown on it.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { CONSTRUCTION_TASKS } from "../../construction/constructionTasks.js";
import { parseId } from "../../../utils/ids.js";
import { oneLine } from "../../../utils/text.js";
import { notify } from "../../notification/service/notificationService.js";
import { OPERATIONS_COORDINATOR_ROLE, recordSystemEvent } from "./leadWorkflowService.js";
import { customerLabel } from "./opportunityPeople.js";
import { isBareUpload, snapshotItems } from "../quoteSnapshot.js";
import { searchCondition } from "./opportunityService.js";
import { readableStages } from "./stageAccess.js";
import { acceptedProposalsFor, siteOf } from "./approvalsService.js";
import { newestFirst, pageOf, pagingOf } from "../../../utils/pagination.js";
import { allocationsForJob, availabilityByWarehouse, jobStockStatus, jobStockStatuses, purchaseOrdersForJobs, rankWarehouses } from "../../inventory/service/jobStockService.js";
import { productsForLines } from "../../inventory/service/shared.js";
import { requestsForJob, createRequest, cancelRequest } from "../../inventory/service/stockRequestService.js";
import { releaseForJob, reserveFromWarehouses, returnLineToStock } from "../../inventory/service/stockService.js";

const { Opportunity, ProcurementJob, Warehouse, User } = db;
const httpError = (status, message, errors = null) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });

export const PROCUREMENT_STAGE = 6;
export const CONSTRUCTION_STAGE = 7;
const MAX_LINES = 200;
const LINE_KINDS = ["material", "service"];
/** A quote line that is work rather than goods. */
const SERVICE_PATTERN = /install|labou?r|commission|electrical|crane|scaffold|service|freight|delivery|travel|permit|inspection|design|engineering/i;

const num = (value) => (value === null || value === undefined || value === "" ? null : Number(value));
const nonNegative = (value, field) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw httpError(400, `${field} must be a number of 0 or more`);
    return n;
};
const linesOf = (row) => (Array.isArray(row?.boq) ? row.boq : []);

// ---- The job and its materials list -----------------------------------------------------

const productIdOf = (item) => (/^product:(\d+)$/.test(String(item?.itemKey ?? "")) ? Number(String(item.itemKey).slice(8)) : null);

/** The ids of the products these quotes name that sit in a service category (quoted, not stocked). */
export const unstockedProductIds = async (snapshots) => {
    const ids = new Set();
    for (const snapshot of snapshots) {
        for (const item of snapshotItems(snapshot)) if (productIdOf(item)) ids.add(productIdOf(item));
    }
    if (!ids.size) return new Set();
    const rows = await db.Equipment.findAll({ where: { id: { [Op.in]: [...ids] } }, include: [{ model: db.EquipmentCategory, as: "category", attributes: ["kind"], where: { kind: { [Op.in]: ["service"] } }, required: true }], attributes: ["id"] });
    return new Set(rows.map((r) => r.id));
};

/** The accepted quote's items as materials-list lines: what was quoted is what the site needs until the coordinator says otherwise. */
export const linesFromSnapshot = (snapshot, unstocked = new Set()) => {
    const items = snapshotItems(snapshot);
    const seen = new Map();
    return items.slice(0, MAX_LINES).map((item, index) => {
        const base = (oneLine(item?.itemKey || item?.itemName, 60) || `line_${index + 1}`).replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || `line_${index + 1}`;
        const n = (seen.get(base) ?? 0) + 1;
        seen.set(base, n);
        const quantity = num(item?.quantity) ?? 1;
        const unitPrice = num(item?.unitPrice) ?? 0;
        const discount = num(item?.discountPct) ?? 0;
        return {
            key: n > 1 ? `${base}_${n}` : base,
            // Work, and products in a service category (quoted, never stocked), have no stock to secure.
            kind: SERVICE_PATTERN.test(`${item?.itemKey ?? ""} ${item?.itemName ?? ""}`) || unstocked.has(productIdOf(item)) ? "service" : "material",
            item: oneLine(item?.itemName, 160) || base,
            brand: oneLine(item?.brand, 120) || null,
            // The inventory product the quote line is ("product:<id>"); older lines are found by name.
            productId: productIdOf(item),
            unit: oneLine(item?.unit, 30) || "ea",
            proposalQty: quantity,
            siteQty: quantity,
            proposalUnitCost: Number((unitPrice * (1 - discount / 100)).toFixed(2)),
        };
    });
};

/**
 * The products on each job's draft quote: Map(opportunityId → quote lines). The
 * fallback for an accepted quote that was uploaded as a PDF without products
 * kept with it (saved before they were kept) — the draft is where the
 * estimator listed what the job needs.
 */
const draftItemsFor = async (opportunityIds) => {
    const quotes = await db.Quote.findAll({ where: { opportunityId: { [Op.in]: opportunityIds } }, attributes: ["id", "opportunityId"], order: [["id", "ASC"]] });
    const quoteOf = new Map();
    for (const quote of quotes) if (!quoteOf.has(quote.opportunityId)) quoteOf.set(quote.opportunityId, quote.id);
    const items = quoteOf.size
        ? await db.QuoteItem.findAll({ where: { quoteId: { [Op.in]: [...quoteOf.values()] } }, order: [["sortOrder", "ASC"], ["id", "ASC"]] })
        : [];
    const byOpportunity = new Map();
    for (const [opportunityId, quoteId] of quoteOf) byOpportunity.set(opportunityId, items.filter((item) => item.quoteId === quoteId).map((item) => item.get({ plain: true })));
    return byOpportunity;
};

/**
 * The accepted proposal of each job and the quote snapshot to build its materials
 * list from: the accepted version's, or — for an uploaded PDF that carries no
 * products — the job's draft quote products, so the list is never empty only
 * because the quote was a file.
 */
const quotedSnapshotsFor = async (opportunityIds) => {
    const accepted = await acceptedProposalsFor(opportunityIds);
    const bare = opportunityIds.filter((id) => isBareUpload(accepted.get(id)?.quoteVersion?.snapshot));
    const drafts = bare.length ? await draftItemsFor(bare) : new Map();
    const snapshots = new Map(
        opportunityIds.map((id) => {
            const snapshot = accepted.get(id)?.quoteVersion?.snapshot;
            return [id, drafts.get(id)?.length ? { ...snapshot, materials: drafts.get(id) } : snapshot];
        }),
    );
    return { accepted, snapshots };
};

const loadOpportunity = async (id) => {
    const opportunity = await Opportunity.findByPk(parseId(id, "opportunity id"));
    if (!opportunity) throw httpError(404, "Opportunity not found");
    return opportunity;
};

/** The job's row, created from the accepted quote when it does not exist yet. */
const ensureJob = async (opportunity, actor = null) => {
    const existing = await ProcurementJob.findOne({ where: { opportunityId: opportunity.id } });
    if (existing) return existing;
    const quoted = await quotedSnapshotsFor([opportunity.id]);
    const accepted = quoted.accepted.get(opportunity.id) ?? null;
    const snapshot = quoted.snapshots.get(opportunity.id);
    const row = await ProcurementJob.create({
        opportunityId: opportunity.id,
        boq: linesFromSnapshot(snapshot, await unstockedProductIds([snapshot])),
        enteredAt: opportunity.stage === PROCUREMENT_STAGE ? opportunity.slaStartedAt ?? new Date() : new Date(),
    });
    await recordSystemEvent(
        opportunity,
        `Entered Product Allocation — ${linesOf(row).length} line${linesOf(row).length === 1 ? "" : "s"} from ${
            accepted
                ? `the accepted ${accepted.quoteVersion?.quoteNumber || "quote"} v${accepted.quoteVersion?.version ?? ""}`.trim() +
                  (linesOf(row).length === 0 ? " — it lists no products (an uploaded PDF), add the lines by hand" : isBareUpload(accepted.quoteVersion?.snapshot) ? " — its PDF lists no products, so the draft quote's products were used" : "")
                : "no accepted quote — add the lines by hand"
        }`,
        actor
    );
    return row;
};

const loadJob = async (id, actor = null) => {
    const opportunity = await loadOpportunity(id);
    if (opportunity.stage < PROCUREMENT_STAGE) throw httpError(400, "This job has not reached product allocation yet");
    return { opportunity, row: await ensureJob(opportunity, actor) };
};

/** The job has just moved to procurement (called by moveToNextStage): its materials list is made and the coordinators told. */
export const enterProcurement = async (opportunity, actor = null) => {
    const row = await ensureJob(opportunity, actor);
    await notify({
        event: "procurement.started",
        title: `${opportunity.number}: product allocation — secure the materials`,
        body: `${customerLabel(opportunity)} — ${linesOf(row).length} line${linesOf(row).length === 1 ? "" : "s"} from the accepted quote. Reserve each from the nearest warehouse, or request what is missing from Inventory.`,
        roleCode: OPERATIONS_COORDINATOR_ROLE,
        userIds: [opportunity.operationalCoordinatorId],
        opportunity,
        actor,
        includeActor: true,
    });
    return row;
};

// ---- Presenting -------------------------------------------------------------------------------

const presentOrder = (po, opportunityId) => {
    const inventory = po.source === "inventory";
    const mine = inventory ? allocationsForJob(po, opportunityId) : [];
    return {
        id: po.id,
        number: po.ref,
        source: po.source ?? "job",
        supplier: po.supplier,
        status: po.status,
        total: num(po.amount),
        sentAt: po.sentAt,
        deliveryEta: po.eta,
        scheduledFor: po.scheduledFor,
        deliveredAt: po.deliveredAt,
        receivedBy: po.receivedBy,
        productLines: mine.map((a) => ({ boqKey: a.boqKey, label: a.line.label, unit: a.line.unit, quantity: Number(a.quantity), receivedQty: Number(a.receivedQty || 0) })),
    };
};

const stateOf = (line) => (line.needed > 0 && line.issued + line.reserved >= line.needed ? "covered" : line.requested > 0 || line.onOrder > 0 ? "requested" : "open");

/** One job whole: its lines with stock, the warehouses ranked by nearness to the site, requests and orders. */
const presentJob = async (opportunity, row, { people = new Map(), accepted = null } = {}) => {
    const boq = linesOf(row);
    const site = siteOf(opportunity);
    const products = await productsForLines(boq);
    const [orders, requests, warehouseRows] = await Promise.all([
        purchaseOrdersForJobs([opportunity.id]),
        requestsForJob(opportunity.id),
        Warehouse.findAll({ where: { businessUnitId: opportunity.businessUnitId, isActive: true }, order: [["isDefault", "DESC"], ["name", "ASC"]] }),
    ]);
    const stock = await jobStockStatus(opportunity, boq, { products, orders });
    const ranked = rankWarehouses(warehouseRows.map((w) => w.get({ plain: true })), { postcode: opportunity.sitePostcode, state: opportunity.siteState });
    const availability = await availabilityByWarehouse(opportunity.businessUnitId, [...new Set([...products.values()].map((p) => p.id))]);
    const byKey = new Map(stock.lines.map((l) => [l.key, l]));
    const warehouseName = new Map(ranked.map((w) => [w.id, w.name]));
    const holds = stock.reservations.filter((r) => r.status === "active");

    const lines = boq.map((line) => {
        const base = { key: line.key, kind: line.kind, item: line.item, brand: line.brand ?? null, unit: line.unit, proposalQty: num(line.proposalQty), siteQty: num(line.siteQty), productId: line.productId ?? null, added: num(line.proposalQty) === 0 };
        const s = byKey.get(line.key);
        if (!s) return { ...base, stocked: false };
        const free = new Map((availability.get(s.productId) ?? []).map((a) => [a.warehouseId, a]));
        return {
            ...base,
            stocked: true,
            productId: s.productId,
            product: s.product,
            needed: s.needed,
            issued: s.issued,
            reserved: s.reserved,
            requested: s.requested,
            onOrder: s.onOrder,
            toSecure: s.toOrder,
            state: stateOf(s),
            holds: holds
                .filter((h) => h.boqKey === line.key)
                .map((h) => ({ id: h.id, warehouseId: h.warehouseId, warehouse: warehouseName.get(h.warehouseId) ?? null, quantity: Number(h.quantity), issuedQty: Number(h.issuedQty), open: Math.round((Number(h.quantity) - Number(h.issuedQty)) * 1000) / 1000 })),
            availability: ranked.map((w) => ({ warehouseId: w.id, onHand: free.get(w.id)?.onHand ?? 0, reserved: free.get(w.id)?.reserved ?? 0, available: free.get(w.id)?.available ?? 0 })),
            requests: requests.filter((r) => r.boqKey === line.key && r.status === "open"),
        };
    });
    const stocked = lines.filter((l) => l.stocked);
    const summary = {
        lines: stocked.length,
        covered: stocked.filter((l) => l.state === "covered").length,
        requested: stocked.filter((l) => l.state === "requested").length,
        toSecure: stocked.filter((l) => l.toSecure > 0).length,
        ready: stocked.length > 0 && stocked.every((l) => l.state === "covered"),
    };
    return {
        id: opportunity.id,
        number: opportunity.number,
        businessUnitId: opportunity.businessUnitId,
        stage: opportunity.stage,
        lifecycle: opportunity.lifecycle,
        customer: customerLabel(opportunity),
        site,
        siteParts: { suburb: opportunity.siteSuburb ?? null, state: opportunity.siteState ?? null, postcode: opportunity.sitePostcode ?? null },
        salesperson: people.get(opportunity.salespersonId)?.name ?? null,
        coordinator: people.get(opportunity.operationalCoordinatorId)?.name ?? null,
        enteredAt: row.enteredAt,
        slaDueAt: opportunity.stage === PROCUREMENT_STAGE ? opportunity.slaDueAt : null,
        acceptedValue: num(accepted?.grandTotal) ?? num(opportunity.acceptedValue),
        boq: lines,
        warehouses: ranked.map((w) => ({ id: w.id, code: w.code, name: w.name, kind: w.kind, suburb: w.suburb ?? null, postcode: w.postcode ?? null, state: w.state ?? null, isDefault: w.isDefault, rank: w.rank, nearness: w.nearness })),
        requests,
        purchaseOrders: orders.map((po) => presentOrder(po, opportunity.id)),
        summary,
        greenDeal: row.greenDeal && row.greenDeal.created ? row.greenDeal : { created: false },
        openConstructionTasks: opportunity.stage === CONSTRUCTION_STAGE ? await openConstructionTasks(opportunity.id) : [],
    };
};

const peopleFor = async (opportunities) => {
    const ids = [...new Set(opportunities.flatMap((o) => [o.salespersonId, o.operationalCoordinatorId]).filter(Boolean))];
    const users = ids.length ? await User.findAll({ where: { id: { [Op.in]: ids } }, attributes: ["id", "name"] }) : [];
    return new Map(users.map((user) => [user.id, user]));
};

const presentOne = async (opportunity, row) => {
    const [people, accepted] = await Promise.all([peopleFor([opportunity]), acceptedProposalsFor([opportunity.id])]);
    return presentJob(opportunity, row, { people, accepted: accepted.get(opportunity.id) ?? null });
};

/** The job's procurement record, with everything the screens show. */
export const getProcurementJob = async (id, actor = null) => {
    const { opportunity, row } = await loadJob(id, actor);
    return presentOne(await Opportunity.findByPk(opportunity.id), row);
};

/**
 * The procurement page, a page at a time: every active job at the stage plus
 * the ones that moved on in the last 30 days, narrowed to the stages the person
 * may read, newest at the top. Each row carries a summary of how much of its
 * materials is secured. `counts` covers the whole board for the stat cards.
 *
 * Reading it writes nothing: a job at the stage whose record has not been made
 * yet is shown from its accepted quote, and gets one when it is opened.
 */
export const procurementBoard = async (query = {}, actor) => {
    const paging = pagingOf(query);
    const unitId = parseId(query.businessUnitId, "business unit id");
    const allowed = await readableStages(actor);
    const since = new Date(Date.now() - 30 * 86400000);
    const matching = searchCondition(query.search);
    // Every matching job, but only what ordering and counting them needs.
    const opportunities = await Opportunity.findAll({
        where: {
            businessUnitId: unitId,
            lifecycle: "Active",
            stage: { [Op.in]: allowed.length ? allowed : [0] },
            [Op.and]: [
                { [Op.or]: [{ stage: PROCUREMENT_STAGE }, { stage: { [Op.gt]: PROCUREMENT_STAGE }, slaStartedAt: { [Op.gte]: since } }] },
                ...(matching ? [matching] : []),
            ],
        },
        attributes: ["id", "stage", "slaStartedAt", "createdAt"],
    });
    const counts = { all: 0, inStage: 0, needStock: 0, openRequests: 0, greenDeal: 0 };
    const empty = (total) => ({ rows: [], total, page: paging.page, pageSize: paging.pageSize, counts });
    if (!opportunities.length) return empty(0);

    const records = await ProcurementJob.findAll({ where: { opportunityId: { [Op.in]: opportunities.map((o) => o.id) } }, attributes: ["opportunityId", "enteredAt", "greenDeal"] });
    const rows = new Map(records.map((row) => [row.opportunityId, row]));
    const enteredAt = (o) => (rows.has(o.id) ? rows.get(o.id).enteredAt : o.slaStartedAt);
    const listed = opportunities.filter((o) => rows.has(o.id) || o.stage === PROCUREMENT_STAGE).sort(newestFirst((o) => enteredAt(o) ?? o.slaStartedAt ?? o.createdAt));
    const onPage = pageOf(listed, paging);
    const inStage = listed.filter((o) => o.stage === PROCUREMENT_STAGE);

    // The materials lists of the jobs whose stock is counted or shown.
    const wanted = [...new Set([...inStage, ...onPage].map((o) => o.id))];
    const lists = await ProcurementJob.findAll({ where: { opportunityId: { [Op.in]: wanted.filter((id) => rows.has(id)) } }, attributes: ["opportunityId", "boq"] });
    const boqOf = new Map(lists.map((row) => [row.opportunityId, linesOf(row)]));
    const unrecorded = wanted.filter((id) => !rows.has(id));
    if (unrecorded.length) {
        const { snapshots } = await quotedSnapshotsFor(unrecorded);
        const unstocked = await unstockedProductIds([...snapshots.values()]);
        for (const id of unrecorded) boqOf.set(id, linesFromSnapshot(snapshots.get(id), unstocked));
    }
    const statuses = await jobStockStatuses(wanted.map((id) => ({ id, boq: boqOf.get(id) ?? [] })));
    const summaryOf = (id) => {
        const lines = statuses.get(id).lines;
        return { lines: lines.length, covered: lines.filter((l) => l.needed > 0 && l.issued + l.reserved >= l.needed).length, requested: lines.filter((l) => l.requested > 0 || l.onOrder > 0).length, toSecure: lines.filter((l) => l.toOrder > 0).length, ready: lines.length > 0 && lines.every((l) => l.issued + l.reserved >= l.needed) };
    };

    counts.all = listed.length;
    counts.inStage = inStage.length;
    counts.needStock = inStage.filter((o) => !summaryOf(o.id).ready).length;
    counts.greenDeal = listed.filter((o) => rows.get(o.id)?.greenDeal?.created).length;
    counts.openRequests = await db.StockRequest.count({ where: { opportunityId: { [Op.in]: listed.map((o) => o.id) }, status: "open" } });
    if (!onPage.length) return empty(listed.length);

    const ids = onPage.map((o) => o.id);
    const [full, accepted] = await Promise.all([Opportunity.findAll({ where: { id: { [Op.in]: ids } } }), acceptedProposalsFor(ids)]);
    const fullOf = new Map(full.map((o) => [o.id, o]));
    const people = await peopleFor(full);
    const out = onPage.map(({ id }) => {
        const opportunity = fullOf.get(id);
        return {
            id,
            number: opportunity.number,
            stage: opportunity.stage,
            customer: customerLabel(opportunity),
            site: siteOf(opportunity),
            salesperson: people.get(opportunity.salespersonId)?.name ?? null,
            coordinator: people.get(opportunity.operationalCoordinatorId)?.name ?? null,
            enteredAt: enteredAt(opportunity) ?? null,
            slaDueAt: opportunity.stage === PROCUREMENT_STAGE ? opportunity.slaDueAt : null,
            acceptedValue: num(accepted.get(id)?.grandTotal) ?? num(opportunity.acceptedValue),
            summary: summaryOf(id),
            greenDeal: Boolean(rows.get(id)?.greenDeal?.created),
        };
    });
    return { rows: out, total: listed.length, page: paging.page, pageSize: paging.pageSize, counts };
};

// ---- Working the materials ------------------------------------------------------------------------

/**
 * PUT /:id/procurement/boq — { lines: [{ key, siteQty?, productId? }],
 *   add?: [{ item, brand?, unit?, kind?, siteQty, productId? }], remove?: [key] }
 * The quantity the site needs (stock already held for a line stays held), the
 * inventory product a line is, lines found on site beyond the quote, and
 * removing such a line (the quote's own lines stay — zero their quantity).
 */
export const updateBoq = async (id, payload = {}, actor) => {
    const { opportunity, row } = await loadJob(id, actor);
    const lines = linesOf(row).map((line) => ({ ...line }));
    const apply = (line, change) => {
        if (change.siteQty !== undefined) line.siteQty = nonNegative(change.siteQty, "siteQty");
        if (change.productId !== undefined) line.productId = change.productId === null || change.productId === "" ? null : parseId(change.productId, "productId");
        return line;
    };
    for (const change of Array.isArray(payload.lines) ? payload.lines : []) {
        const line = lines.find((candidate) => candidate.key === change?.key);
        if (!line) throw httpError(400, `Unknown line: ${change?.key}`);
        apply(line, change);
    }
    const keys = new Set(lines.map((line) => line.key));
    for (const [index, entry] of (Array.isArray(payload.add) ? payload.add : []).entries()) {
        const item = oneLine(entry?.item, 160);
        if (!item) throw httpError(400, "Each added line needs an item name");
        let key = (item.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || `line_${lines.length + index + 1}`).slice(0, 56);
        for (let n = 2; keys.has(key); n += 1) key = `${key.slice(0, 52)}_${n}`;
        keys.add(key);
        lines.push(
            apply(
                { key, kind: LINE_KINDS.includes(entry.kind) ? entry.kind : SERVICE_PATTERN.test(item) ? "service" : "material", item, brand: oneLine(entry.brand, 120) || null, productId: null, unit: oneLine(entry.unit, 30) || "ea", proposalQty: 0, siteQty: 0, proposalUnitCost: 0 },
                { siteQty: entry.siteQty ?? 0, productId: entry.productId }
            )
        );
    }
    if (lines.length > MAX_LINES) throw httpError(400, `At most ${MAX_LINES} lines`);
    const removed = Array.isArray(payload.remove) ? payload.remove.map(String) : [];
    for (const key of removed) {
        const line = lines.find((l) => l.key === key);
        if (!line) throw httpError(400, `Unknown line: ${key}`);
        if (num(line.proposalQty) !== 0) throw httpError(400, `"${line.item}" is on the quote — set its quantity to 0 instead of removing it`);
        const held = await db.StockReservation.count({ where: { opportunityId: opportunity.id, boqKey: key, status: "active" } });
        if (held) throw httpError(409, `Release the stock held for "${line.item}" before removing it`);
    }
    const next = lines.filter((line) => !removed.includes(line.key));
    const productIds = [...new Set(next.map((l) => l.productId).filter(Boolean))];
    if (productIds.length && (await db.Equipment.count({ where: { id: { [Op.in]: productIds } } })) !== productIds.length) throw httpError(400, "A line names a product that does not exist");
    await row.update({ boq: next });
    await recordSystemEvent(opportunity, "Materials list updated", actor);
    return presentOne(opportunity, row);
};

/** POST /:id/procurement/reserve — { boqKey, allocations: [{ warehouseId, quantity }] }: stock held for the job, from one warehouse or several. */
export const reserveLine = async (id, payload = {}, actor, ctx) => {
    const { opportunity, row } = await loadJob(id, actor);
    await reserveFromWarehouses(opportunity.id, payload, actor, ctx);
    const picked = (Array.isArray(payload.allocations) ? payload.allocations : []).map((a) => `${a.quantity} from warehouse ${a.warehouseId}`).join(", ");
    await recordSystemEvent(opportunity, `Stock taken from the warehouse — ${linesOf(row).find((l) => l.key === payload.boqKey)?.item ?? payload.boqKey}: ${picked}`, actor);
    return presentOne(opportunity, row);
};

/** POST /:id/procurement/release — { boqKey }: puts the stock taken for a line back in its warehouse (any old holds are let go too). */
export const releaseLine = async (id, payload = {}, actor, ctx) => {
    const { opportunity, row } = await loadJob(id, actor);
    if (opportunity.stage > PROCUREMENT_STAGE) throw httpError(409, "This job has moved past product allocation — its stock is on site now");
    await releaseForJob(opportunity.id, payload, actor);
    const line = (await presentOne(opportunity, row)).boq?.find((l) => l.key === payload.boqKey);
    if (line?.issued > 0) await returnLineToStock(opportunity.id, payload, actor, ctx);
    await recordSystemEvent(opportunity, `Stock put back — ${linesOf(row).find((l) => l.key === payload.boqKey)?.item ?? payload.boqKey}`, actor);
    return presentOne(opportunity, row);
};

const round3 = (n) => Math.round(n * 1000) / 1000;

/**
 * POST /:id/procurement/secure-all — takes every stocked line's stock from the
 * nearest warehouses that have it, in one go. Lines that fail are skipped and
 * named in `batch.failed`; it only throws when nothing could be taken.
 */
export const secureAll = async (id, payload = {}, actor, ctx) => {
    const { opportunity, row } = await loadJob(id, actor);
    const view = await presentOne(opportunity, row);
    const done = [];
    const failed = [];
    for (const line of view.boq.filter((l) => l.stocked)) {
        let left = Math.max(0, round3(line.needed - line.issued - line.reserved));
        const allocations = [];
        for (const w of view.warehouses) {
            const take = Math.min(left, Math.max(0, line.availability.find((a) => a.warehouseId === w.id)?.available ?? 0));
            if (take > 0) allocations.push({ warehouseId: w.id, quantity: take });
            left = round3(left - take);
        }
        if (!allocations.length) continue;
        try {
            await reserveFromWarehouses(opportunity.id, { boqKey: line.key, allocations }, actor, ctx);
            done.push(line.product.label);
        } catch (err) {
            failed.push({ item: line.product.label, message: err.message });
        }
    }
    if (!done.length && failed.length) throw httpError(409, `${failed[0].item}: ${failed[0].message}`);
    if (done.length) await recordSystemEvent(opportunity, `Stock taken from the warehouses — ${done.join(", ")}`, actor);
    return { ...(await presentOne(opportunity, row)), batch: { done: done.length, failed } };
};

/** POST /:id/procurement/request-all — asks Inventory for what no warehouse can cover, on every line, in one go. */
export const requestAll = async (id, payload = {}, actor) => {
    const { opportunity, row } = await loadJob(id, actor);
    const view = await presentOne(opportunity, row);
    const done = [];
    const failed = [];
    for (const line of view.boq.filter((l) => l.stocked && l.toSecure > 0)) {
        const free = line.availability.reduce((sum, a) => sum + Math.max(0, a.available), 0);
        const quantity = round3(Math.min(line.toSecure, Math.max(0, line.needed - line.issued - line.reserved - free)));
        if (quantity <= 0) continue;
        try {
            await createRequest(opportunity.id, { boqKey: line.key, quantity }, actor);
            done.push(line.product.label);
        } catch (err) {
            failed.push({ item: line.product.label, message: err.message });
        }
    }
    if (!done.length && failed.length) throw httpError(409, `${failed[0].item}: ${failed[0].message}`);
    return { ...(await presentOne(opportunity, row)), batch: { done: done.length, failed } };
};

/** POST /:id/procurement/requests — { boqKey, quantity, note? }: what no warehouse can cover, asked of Inventory. */
export const requestLine = async (id, payload = {}, actor) => {
    const { opportunity, row } = await loadJob(id, actor);
    await createRequest(opportunity.id, payload, actor);
    return presentOne(opportunity, row);
};

/** DELETE /:id/procurement/requests/:requestId — withdraws a request nobody has ordered yet. */
export const withdrawRequest = async (id, requestId, actor) => {
    const { opportunity, row } = await loadJob(id, actor);
    await cancelRequest(opportunity.id, requestId, actor);
    return presentOne(opportunity, row);
};

/** PUT /:id/procurement/green-deal — { jobId } the job made in Green Deal (blank clears it); optional - construction does not wait for it. */
export const setGreenDeal = async (id, payload = {}, actor) => {
    const { opportunity, row } = await loadJob(id, actor);
    const jobId = oneLine(payload.jobId, 60);
    if (!jobId) {
        await row.update({ greenDeal: {} });
        await recordSystemEvent(opportunity, "Green Deal job cleared", actor);
    } else {
        await row.update({ greenDeal: { created: true, jobId, createdAt: new Date().toISOString(), byId: actor?.id ?? null, by: actor?.name ?? null } });
        await recordSystemEvent(opportunity, `Green Deal job created — ${jobId}`, actor);
    }
    return presentOne(opportunity, row);
};

// ---- The gates ---------------------------------------------------------------------------------------

/** Why the job cannot leave procurement, or null: every stocked line issued or reserved in full. */
export const procurementBlocker = async (opportunity) => {
    const row = await ProcurementJob.findOne({ where: { opportunityId: opportunity.id } });
    if (!row) return "Secure the job's materials before leaving product allocation";
    const status = await jobStockStatus(opportunity, linesOf(row));
    const short = status.lines.filter((l) => l.needed > 0 && l.issued + l.reserved < l.needed);
    if (!short.length) return null;
    return `Secure the materials before leaving procurement: ${short.slice(0, 4).map((l) => `${l.product.label} (${Math.round((l.needed - l.issued - l.reserved) * 1000) / 1000} ${l.product.unit} short)`).join(", ")}${short.length > 4 ? ` and ${short.length - 4} more` : ""}`;
};

/** The construction tasks of a job not yet marked done, by name, in the order the screen shows them. */
export const openConstructionTasks = async (opportunityId) => {
    const row = await db.ConstructionJob.findOne({ where: { opportunityId }, attributes: ["record"] });
    return CONSTRUCTION_TASKS.filter(([key]) => !row?.record?.tasks?.[key]?.done).map(([, label]) => label);
};

/**
 * Why the job cannot leave construction, or null: every construction task is done. The Green Deal
 * job id is optional - it can be recorded, but a job does not wait for it.
 */
export const constructionBlocker = async (opportunity) => {
    const open = await openConstructionTasks(opportunity.id);
    if (!open.length) return null;
    return `Finish the construction tasks before leaving construction: ${open.slice(0, 4).join(", ")}${open.length > 4 ? ` and ${open.length - 4} more` : ""}`;
};

// ---- Price-variation approvals (removed) -------------------------------------------------------------
// Collaboration's "approval" requests used to link to a job's price variation.
// There is none now: raising one is refused, and the rest are no-ops.
export const assertVariationApprovalRequestable = async () => {
    throw httpError(409, "Price-variation approvals are no longer part of product allocation");
};
export const linkVariationApprovalRequest = async () => {};
export const relinkVariationApprovalRequest = async () => {};
export const unlinkVariationApprovalRequest = async () => {};
export const recordVariationDecision = async () => {};
