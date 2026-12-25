import * as payments from "../service/customerPaymentService.js";
import * as links from "../service/invoiceLinkService.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";

export const getAll = asyncHandler(async (req, res) => {
    successResponse(res, await payments.listPayments(req.query, req.user));
});

export const summary = asyncHandler(async (req, res) => {
    successResponse(res, await payments.paymentSummary(req.query, req.user));
});

export const getOne = asyncHandler(async (req, res) => {
    successResponse(res, { data: await payments.getPayment(req.params.id, req.user) });
});

export const create = asyncHandler(async (req, res) => {
    successResponse(res, { data: await payments.createPayment(req.body, req.user, req.activity) }, 201);
});

export const update = asyncHandler(async (req, res) => {
    successResponse(res, { data: await payments.updatePayment(req.params.id, req.body, req.user, req.activity) });
});

export const addReceipt = asyncHandler(async (req, res) => {
    successResponse(res, { data: await payments.addReceipt(req.params.id, req.body, req.user, req.activity) }, 201);
});

/** The app the sender is using, the fallback base for the customer's link when FRONTEND_URL is not set. */
const linkBase = (req) => {
    const origin = req.get("origin") || "";
    return /^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin) ? origin : null;
};

export const createLink = asyncHandler(async (req, res) => {
    successResponse(res, { data: await links.createInvoiceLink(req.params.id, req.body, req.user, linkBase(req)) });
});

export const reviewReceipt = asyncHandler(async (req, res) => {
    successResponse(res, { data: await links.reviewReceipt(req.params.id, req.body, req.user, req.activity) });
});

// ---- The customer's invoice form (no sign-in: the link's token is the authority) ----

export const publicInvoice = asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    successResponse(res, { data: await links.getPublicInvoice(req.params.token) });
});

export const acceptInvoice = asyncHandler(async (req, res) => {
    successResponse(res, { data: await links.acceptPublicInvoice(req.params.token, req.body) });
});

/** Runs before the upload parser: a link that cannot take a receipt is refused without its body being read. */
export const requireReceiptUpload = asyncHandler(async (req, res, next) => {
    await links.assertTakingReceipt(req.params.token);
    next();
});

export const submitReceipt = asyncHandler(async (req, res) => {
    successResponse(res, { data: await links.submitPublicReceipt(req.params.token, req.file, req.body) }, 201);
});

export const removeReceipt = asyncHandler(async (req, res) => {
    successResponse(res, { data: await payments.removeReceipt(req.params.id, req.params.receiptId, req.user, req.activity) });
});

export const remove = asyncHandler(async (req, res) => {
    await payments.deletePayment(req.params.id, req.user, req.activity);

    successResponse(res, { message: "Customer payment deleted" });
});
