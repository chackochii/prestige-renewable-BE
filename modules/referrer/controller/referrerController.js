import { listClientReferrals, listReferrers } from "../service/referrerService.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";

export const getAll = asyncHandler(async (req, res) => {
    const referrers = await listReferrers(req.query);

    successResponse(res, { data: referrers });
});

export const getClientReferrals = asyncHandler(async (req, res) => {
    const referrals = await listClientReferrals(req.query);

    successResponse(res, { data: referrals });
});
