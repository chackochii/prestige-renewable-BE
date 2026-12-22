import * as plans from "../service/invoicePlanService.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";

export const getPlan = asyncHandler(async (req, res) => {
    successResponse(res, { data: await plans.getPlan(req.params.opportunityId, req.user) });
});

export const savePlan = asyncHandler(async (req, res) => {
    successResponse(res, { data: await plans.savePlan(req.params.opportunityId, req.body, req.user) });
});
