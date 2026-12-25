import { listClientReferrals, listReferrers, listReferrersPage } from "../service/referrerService.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";

export const getAll = asyncHandler(async (req, res) => {
    const referrers = await listReferrers(req.query);

    successResponse(res, { data: referrers });
});

export const getClientReferrals = asyncHandler(async (req, res) => {
    successResponse(res, await listClientReferrals(req.query));
});

/** The Referrals page's network card: a page of referrers with what each has brought the unit. */
export const getNetwork = asyncHandler(async (req, res) => {
    successResponse(res, await listReferrersPage(req.query));
});
