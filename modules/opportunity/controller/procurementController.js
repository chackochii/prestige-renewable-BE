// Procurement & delivery (stage 6): the board, one job's materials, reserving
// stock from warehouses, requesting what is missing from Inventory, and the
// Green Deal job. Permissions are on the routes.

import * as procurement from "../service/procurementService.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";

// ?businessUnitId=&search=&page=&pageSize= → { data, total, page, pageSize, counts }
export const board = asyncHandler(async (req, res) => {
    const { rows, total, page, pageSize, counts } = await procurement.procurementBoard(req.query, req.user);
    successResponse(res, { data: rows, total, page, pageSize, counts });
});

export const getOne = asyncHandler(async (req, res) => {
    successResponse(res, { data: await procurement.getProcurementJob(req.params.id, req.user) });
});

export const boq = asyncHandler(async (req, res) => {
    successResponse(res, { data: await procurement.updateBoq(req.params.id, req.body, req.user) });
});

export const reserve = asyncHandler(async (req, res) => {
    successResponse(res, { data: await procurement.reserveLine(req.params.id, req.body, req.user, req.activity) });
});

export const secureAll = asyncHandler(async (req, res) => {
    successResponse(res, { data: await procurement.secureAll(req.params.id, req.body, req.user, req.activity) });
});

export const requestAll = asyncHandler(async (req, res) => {
    successResponse(res, { data: await procurement.requestAll(req.params.id, req.body, req.user) });
});

export const release = asyncHandler(async (req, res) => {
    successResponse(res, { data: await procurement.releaseLine(req.params.id, req.body, req.user, req.activity) });
});

export const requestStock = asyncHandler(async (req, res) => {
    successResponse(res, { data: await procurement.requestLine(req.params.id, req.body, req.user) }, 201);
});

export const withdrawRequest = asyncHandler(async (req, res) => {
    successResponse(res, { data: await procurement.withdrawRequest(req.params.id, req.params.requestId, req.user) });
});

export const greenDeal = asyncHandler(async (req, res) => {
    successResponse(res, { data: await procurement.setGreenDeal(req.params.id, req.body, req.user) });
});
