// Inventory: products and the unit's stock, warehouses, stock movements and
// write-offs, serial numbers, job reservations, and the purchase orders raised
// from what the jobs need (modules/inventory). Guarded by inventory.*; ADM
// bypasses in code. Lists name their unit (403 outside the caller's); routes
// on one record answer 404 outside it.
//
// The price list is open to everyone signed in — the quote builder reads it,
// as it read the old catalog.
import { Router } from "express";
import * as inventory from "../modules/inventory/controller/inventoryController.js";
import tokenValidator from "../middleware/tokenValidator.js";
import requirePermission from "../middleware/requirePermission.js";
import { uploadSingleFile } from "../middleware/upload.js";
import { requireUnitAccess } from "../middleware/requireUnitAccess.js";

const router = Router();

router.use(tokenValidator);

const read = requirePermission("inventory.read");
const create = requirePermission("inventory.create");
const write = requirePermission("inventory.update");
const remove = requirePermission("inventory.delete");
const approve = requirePermission("inventory.approve");
const unitInQuery = requireUnitAccess((req) => req.query.businessUnitId);
const unitInBody = requireUnitAccess((req) => req.body?.businessUnitId);

router.get("/price-list", unitInQuery, inventory.priceList); // ?businessUnitId= → [{ key: "product:<id>", name, unit, category, brands: [{ name, unitPrice }], stock }]
router.get("/summary", read, unitInQuery, inventory.summary); // ?businessUnitId= → { products, lowStock, outOfStock, pendingWriteOffs, openOrders, awaitingApproval, stockValue? }

// Products (shared by every unit; stock is the unit's)
router.get("/products", read, unitInQuery, inventory.listProducts); // ?businessUnitId=&search=&categoryId=&lowStock=1&includeInactive=1&page=&pageSize=
router.post("/products", create, unitInBody, inventory.createProduct); // { businessUnitId, name, categoryId, brand?, model?, sku?, unit?, trackSerials?, unitsPerStockItem?, specifications?, pricing?*, openingStock?: [{ warehouseId, quantity, unitCost?, serials? }], stockSettings?: [{ warehouseId, reorderLevel?, binLocation? }] }
router.get("/products/:id", read, unitInQuery, inventory.getProduct); // ?businessUnitId= → + warehouses, holds, serials, movements
router.patch("/products/:id", write, unitInBody, inventory.updateProduct); // { businessUnitId, …fields, stockSettings? }
router.delete("/products/:id", remove, inventory.deleteProduct); // deleted, or deactivated when it has stock history

// Warehouses
router.get("/warehouses", read, unitInQuery, inventory.listWarehouses); // ?businessUnitId=&includeInactive=1
router.post("/warehouses", create, unitInBody, inventory.createWarehouse); // { businessUnitId, name, code?, kind?: warehouse|vehicle|site_store, address?, isDefault? }
router.patch("/warehouses/:id", write, inventory.updateWarehouse); // { name?, code?, kind?, address?, isDefault?, isActive? }

// Movements
router.get("/movements", read, unitInQuery, inventory.listMovements); // ?businessUnitId=&productId=&warehouseId=&opportunityId=&kind=&status=&page=&pageSize=
router.post("/movements/receive", write, inventory.receive); // { productId, warehouseId | businessUnitId, quantity, unitCost?, serials?, note? }
router.post("/movements/issue", write, inventory.issue); // { productId, warehouseId, opportunityId, quantity, serials?, note? }
router.post("/movements/return", write, inventory.returnStock); // { productId, warehouseId, opportunityId, quantity, serials?, note? }
router.post("/movements/transfer", write, inventory.transfer); // { productId, fromWarehouseId, toWarehouseId, quantity, serials?, note? }
router.post("/movements/adjust", write, inventory.adjust); // { productId, warehouseId, countedQty, reason?, note?, serials? }
router.post("/movements/write-off", write, inventory.writeOff); // { productId, warehouseId, quantity, reason, note?, serials? } → pending
router.post("/movements/:id/decision", approve, inventory.decideWriteOff); // { outcome: approved | rejected, reason? } — never your own request
router.get("/serials", read, unitInQuery, inventory.listSerials); // ?businessUnitId=&productId=&status=&opportunityId=&search=

// Jobs
router.get("/jobs", read, unitInQuery, inventory.listJobs); // ?businessUnitId= → jobs being supplied with their stock totals
router.get("/jobs/:opportunityId", read, inventory.jobStock); // → { lines, holds, serials, ready }
router.post("/jobs/:opportunityId/reserve", write, inventory.reserveForJob); // { boqKey?, warehouseId? }
router.post("/jobs/:opportunityId/release", write, inventory.releaseForJob); // { boqKey? }
router.post("/jobs/:opportunityId/issue", write, inventory.issueForJob); // { lines?: [{ reservationId, quantity?, serials? }] }

// Purchase orders
router.get("/to-order", read, unitInQuery, inventory.toOrder); // ?businessUnitId= → { suppliers: [{ supplier, lines }], totals }
router.get("/purchase-orders", read, unitInQuery, inventory.listOrders); // ?businessUnitId=&status=&source=&supplierId=&search=
router.post("/purchase-orders", create, unitInBody, inventory.createOrder); // { businessUnitId, supplierId, lines: [{ productId, quantity, unitCost?, allocations? }], warehouseId? | deliveryOpportunityId?, eta?, notes? }
router.get("/purchase-orders/:id", read, inventory.getOrder);
router.patch("/purchase-orders/:id", write, inventory.updateOrder); // drafts only; a change takes the approval away
router.delete("/purchase-orders/:id", remove, inventory.deleteOrder); // before it is sent as a purchase order (quote stages)
router.post("/purchase-orders/:id/approve", approve, inventory.approveOrder); // not by its creator
router.post("/purchase-orders/:id/request-quote", write, inventory.requestQuote); // a draft → quote_requested (the screen opens the email asking for prices)
router.post("/purchase-orders/:id/quote", write, inventory.recordQuote); // { lines: [{ lineId, quantity, unitCost }], extras?, supplierQuoteRef? } → quote_received, awaiting approval
router.post("/purchase-orders/:id/quote-file", write, uploadSingleFile, inventory.uploadQuoteFile); // multipart: file (the supplier's quote), before the PO is sent
router.get("/purchase-orders/:id/quote-file", read, inventory.quoteFile);
router.delete("/purchase-orders/:id/quote-file", write, inventory.removeQuoteFile);
router.post("/purchase-orders/:id/send", write, inventory.sendOrder); // the priced order: quote recorded + approved + every job cleared
router.post("/purchase-orders/:id/reopen", write, inventory.reopenOrder); // a rejected order back to a draft, to change and send again
router.post("/purchase-orders/:id/link", write, inventory.orderLink); // the supplier's link, to email a sent order again → the order + linkToken
router.post("/purchase-orders/:id/status", write, inventory.orderStatus); // { status: confirmed | scheduled, scheduledFor?, eta?, reviewed? }
router.post("/purchase-orders/:id/receive", write, inventory.receiveOrder); // { lines: [{ lineId, quantity, serials? }], receivedBy?, note? }

export default router;
