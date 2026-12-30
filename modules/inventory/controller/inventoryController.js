import { pipeline } from "node:stream/promises";
import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";
import { userHasPermission } from "../../role/service/roleService.js";
import * as products from "../service/productService.js";
import * as warehouses from "../service/warehouseService.js";
import * as stock from "../service/stockService.js";
import * as orders from "../service/purchaseOrderService.js";

const showCost = (req) => userHasPermission(req.user, "pricing.cost.read");

// ---- Summary, products, price list ----------------------------------------------------

export const summary = asyncHandler(async (req, res) => {
    successResponse(res, { data: await products.inventorySummary(req.query, req.user, { showCost: await showCost(req) }) });
});

export const listProducts = asyncHandler(async (req, res) => {
    const { data, ...rest } = await products.listProducts(req.query, req.user, { showCost: await showCost(req) });
    successResponse(res, { data, ...rest });
});

export const getProduct = asyncHandler(async (req, res) => {
    successResponse(res, { data: await products.getProduct(req.params.id, req.query, req.user, { showCost: await showCost(req) }) });
});

export const createProduct = asyncHandler(async (req, res) => {
    successResponse(res, { data: await products.createProduct(req.body, req.user, req.activity) }, 201);
});

export const updateProduct = asyncHandler(async (req, res) => {
    successResponse(res, { data: await products.updateProduct(req.params.id, req.body, req.user, req.activity) });
});

export const deleteProduct = asyncHandler(async (req, res) => {
    successResponse(res, { data: await products.deleteProduct(req.params.id, req.user, req.activity) });
});

export const priceList = asyncHandler(async (req, res) => {
    successResponse(res, { data: await products.priceList(req.query, req.user, { showCost: await showCost(req) }) });
});

// ---- Warehouses -------------------------------------------------------------------------

export const listWarehouses = asyncHandler(async (req, res) => {
    successResponse(res, { data: await warehouses.listWarehouses(req.query, req.user) });
});

export const createWarehouse = asyncHandler(async (req, res) => {
    successResponse(res, { data: await warehouses.createWarehouse(req.body, req.user) }, 201);
});

export const updateWarehouse = asyncHandler(async (req, res) => {
    successResponse(res, { data: await warehouses.updateWarehouse(req.params.id, req.body, req.user) });
});

// ---- Movements and serials -------------------------------------------------------------------

export const listMovements = asyncHandler(async (req, res) => {
    const { data, ...rest } = await stock.listMovements(req.query, req.user);
    successResponse(res, { data, ...rest });
});

const movement = (fn) => asyncHandler(async (req, res) => successResponse(res, { data: await fn(req.body, req.user, req.activity) }, 201));
export const receive = movement(stock.receiveStock);
export const issue = movement(stock.issueToJob);
export const returnStock = movement(stock.returnFromJob);
export const transfer = movement(stock.transferStock);
export const adjust = movement(stock.adjustStock);
export const writeOff = movement(stock.requestWriteOff);

export const decideWriteOff = asyncHandler(async (req, res) => {
    successResponse(res, { data: await stock.decideWriteOff(req.params.id, req.body, req.user, req.activity) });
});

export const listSerials = asyncHandler(async (req, res) => {
    successResponse(res, { data: await stock.listSerials(req.query, req.user) });
});

// ---- Jobs ------------------------------------------------------------------------------

export const listJobs = asyncHandler(async (req, res) => {
    successResponse(res, await stock.listJobsStock(req.query, req.user));
});

export const jobStock = asyncHandler(async (req, res) => {
    successResponse(res, { data: await stock.jobStock(req.params.opportunityId, req.user) });
});

export const reserveForJob = asyncHandler(async (req, res) => {
    successResponse(res, { data: await stock.reserveForJob(req.params.opportunityId, req.body, req.user, req.activity) });
});

export const releaseForJob = asyncHandler(async (req, res) => {
    successResponse(res, { data: await stock.releaseForJob(req.params.opportunityId, req.body, req.user) });
});

export const issueForJob = asyncHandler(async (req, res) => {
    successResponse(res, { data: await stock.issueReservations(req.params.opportunityId, req.body, req.user, req.activity) });
});

// ---- Purchase orders -------------------------------------------------------------------------

export const toOrder = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.toOrder(req.query, req.user) });
});

export const listOrders = asyncHandler(async (req, res) => {
    successResponse(res, await orders.listOrders(req.query, req.user));
});

export const getOrder = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.getOrder(req.params.id, req.user) });
});

export const createOrder = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.createOrder(req.body, req.user) }, 201);
});

export const updateOrder = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.updateOrder(req.params.id, req.body, req.user) });
});

export const deleteOrder = asyncHandler(async (req, res) => {
    await orders.deleteOrder(req.params.id, req.user);
    successResponse(res, { message: "Purchase order removed" });
});

export const approveOrder = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.approveOrder(req.params.id, req.user) });
});

export const sendOrder = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.sendOrder(req.params.id, req.body, req.user) });
});

// ---- The quote request and the supplier's quote ----

export const requestQuote = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.requestQuote(req.params.id, req.user) });
});

export const recordQuote = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.recordQuote(req.params.id, req.body, req.user) });
});

export const uploadQuoteFile = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.uploadQuoteFile(req.params.id, req.file, req.user) });
});

export const removeQuoteFile = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.removeQuoteFile(req.params.id, req.user) });
});

// The file itself: a PDF or photo opens in the browser, anything else downloads.
export const quoteFile = asyncHandler(async (req, res) => {
    const { name, mime, file } = await orders.getQuoteFile(req.params.id, req.user);
    const inline = /^(image\/|application\/pdf$)/.test(mime) && req.query.download !== "1";
    res.set({
        "Content-Type": mime,
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
        "Cache-Control": "private, max-age=300",
        ...(file.size !== undefined ? { "Content-Length": String(file.size) } : {}),
    });
    try {
        await pipeline(file.body, res);
    } catch (err) {
        if (err.code !== "ERR_STREAM_PREMATURE_CLOSE") throw err;
    }
});

// The supplier's link (no sign-in): the token is the whole authority.
export const publicOrder = asyncHandler(async (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    successResponse(res, { data: await orders.getPublicOrder(req.params.token) });
});

export const respondOrder = asyncHandler(async (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    successResponse(res, { data: await orders.respondToOrder(req.params.token, req.body) });
});

export const reopenOrder = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.reopenOrder(req.params.id, req.user, req.body) });
});

export const orderLink = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.orderLink(req.params.id, req.user) });
});

export const orderStatus = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.updateOrderStatus(req.params.id, req.body, req.user) });
});

export const receiveOrder = asyncHandler(async (req, res) => {
    successResponse(res, { data: await orders.receiveOrder(req.params.id, req.body, req.user, req.activity) });
});
