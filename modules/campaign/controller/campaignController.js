import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";
import {
    approveCampaign,
    campaignOptions,
    closeCampaign,
    deleteCampaign,
    getCampaign,
    listCampaigns,
    rejectCampaign,
    reopenCampaign,
    submitCampaign,
    updateCampaign,
} from "../service/campaignService.js";
import { syncGoogleAdsForUnit } from "../service/campaignSyncService.js";

export const list = asyncHandler(async (req, res) => {
    const { items, counts, totals } = await listCampaigns(req.query, req.user);
    successResponse(res, { data: items, counts, totals });
});

export const options = asyncHandler(async (req, res) => {
    successResponse(res, { data: await campaignOptions(req.query, req.user) });
});

export const getOne = asyncHandler(async (req, res) => {
    successResponse(res, { data: await getCampaign(req.params.id, req.user) });
});

export const update = asyncHandler(async (req, res) => {
    successResponse(res, { data: await updateCampaign(req.params.id, req.body, req.user) });
});

export const remove = asyncHandler(async (req, res) => {
    await deleteCampaign(req.params.id, req.user);
    successResponse(res, { message: "Campaign deleted" });
});

export const submit = asyncHandler(async (req, res) => {
    successResponse(res, { data: await submitCampaign(req.params.id, req.user) });
});

export const approve = asyncHandler(async (req, res) => {
    successResponse(res, { data: await approveCampaign(req.params.id, req.user) });
});

export const reject = asyncHandler(async (req, res) => {
    successResponse(res, { data: await rejectCampaign(req.params.id, req.body, req.user) });
});

export const close = asyncHandler(async (req, res) => {
    successResponse(res, { data: await closeCampaign(req.params.id, req.user) });
});

export const reopen = asyncHandler(async (req, res) => {
    successResponse(res, { data: await reopenCampaign(req.params.id, req.user) });
});

export const syncGoogleAds = asyncHandler(async (req, res) => {
    successResponse(res, { data: await syncGoogleAdsForUnit(req.body, req.user) });
});
