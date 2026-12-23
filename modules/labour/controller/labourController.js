import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";
import * as labour from "../service/labourService.js";

export const listCategories = asyncHandler(async (req, res) => successResponse(res, { data: await labour.listLabourCategories(req.query) }));

export const listItems = asyncHandler(async (req, res) => {
    const result = await labour.listLabourItems(req.query);
    successResponse(res, result);
});

export const createItem = asyncHandler(async (req, res) => successResponse(res, { data: await labour.createLabourItem(req.body, req.user, req.activity) }, 201));
export const updateItem = asyncHandler(async (req, res) => successResponse(res, { data: await labour.updateLabourItem(req.params.id, req.body, req.user, req.activity) }));
export const removeItem = asyncHandler(async (req, res) => successResponse(res, { data: await labour.removeLabourItem(req.params.id, req.user, req.activity) }));
