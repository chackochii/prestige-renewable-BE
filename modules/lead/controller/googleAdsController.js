import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";
import {
    callbackRedirect,
    chooseAccount,
    completeAuthorization,
    googleAdsStatus,
    listAccounts,
    signOut,
    startAuthorization,
} from "../service/googleAdsAuthService.js";

export const status = asyncHandler(async (req, res) => {
    successResponse(res, { data: await googleAdsStatus(req.query, req.user) });
});

export const authorize = asyncHandler(async (req, res) => {
    successResponse(res, { data: await startAuthorization(req.body, req.user) });
});

/** Google sends the browser here; it goes straight back to the frontend. */
export const callback = (req, res) => {
    res.redirect(302, callbackRedirect(req.query));
};

export const complete = asyncHandler(async (req, res) => {
    successResponse(res, { data: await completeAuthorization(req.body, req.user) });
});

export const accounts = asyncHandler(async (req, res) => {
    successResponse(res, { data: await listAccounts(req.params.id, req.user) });
});

export const account = asyncHandler(async (req, res) => {
    successResponse(res, { data: await chooseAccount(req.params.id, req.body, req.user) });
});

export const disconnect = asyncHandler(async (req, res) => {
    successResponse(res, { data: await signOut(req.params.id, req.user) });
});
