import {
    getReferral,
    listClientReferrals,
    listReferrers,
    listReferrersPage,
    referralLinkInfo,
    setReferralStatus,
    submitReferralLink,
} from "../service/referrerService.js";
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

/** One referred person ("fb-12-0" or "link-5"): what the New Lead page fills in from. */
export const getClientReferral = asyncHandler(async (req, res) => {
    successResponse(res, { data: await getReferral(req.params.ref, req.user) });
});

/** { status: new | contacted | lead | not_interested } → the person, updated. */
export const updateClientReferralStatus = asyncHandler(async (req, res) => {
    successResponse(res, { data: await setReferralStatus(req.params.ref, req.body, req.user) });
});

// ---- The shared referral link, no sign-in ----

/** ?unit=SYD (the code on the link, optional) → { businessUnit, brand } */
export const getReferralLinkInfo = asyncHandler(async (req, res) => {
    successResponse(res, { data: await referralLinkInfo(req.query.unit) });
});

/** The link's form → { received } */
export const postReferralLink = asyncHandler(async (req, res) => {
    successResponse(res, { data: await submitReferralLink(req.body) }, 201);
});
