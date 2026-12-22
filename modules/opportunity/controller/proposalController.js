// Proposals: sales sending them (signed in) and the customer answering one
// through the link in their email (no sign-in — the token is the authority;
// proposalService decides what it opens).

import { pipeline } from "node:stream/promises";
import * as proposals from "../service/proposalService.js";
import * as requotes from "../service/requoteService.js";
import { getOpportunity } from "../service/opportunityService.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";

/**
 * The app the sender is using, as the fallback base for the customer's link
 * when FRONTEND_URL is not set. Only an http(s) origin is taken.
 */
const linkBase = (req) => {
    const origin = req.get("origin") || "";
    return /^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin) ? origin : null;
};

// ---- Staff ----

// ?businessUnitId=&search=&bucket=&page=&pageSize= → { data, total, page, pageSize, counts }
export const board = asyncHandler(async (req, res) => {
    const { rows, total, page, pageSize, counts } = await proposals.proposalBoard(req.query, req.user);
    successResponse(res, { data: rows, total, page, pageSize, counts });
});

export const list = asyncHandler(async (req, res) => {
    successResponse(res, { data: await proposals.listProposals(req.params.id) });
});

export const send = asyncHandler(async (req, res) => {
    const data = await proposals.sendProposal(req.params.id, req.body, req.user, { linkBase: linkBase(req) });
    successResponse(res, { data }, 201);
});

export const resend = asyncHandler(async (req, res) => {
    const data = await proposals.resendProposal(req.params.id, req.params.proposalId, req.body, req.user, { linkBase: linkBase(req) });
    successResponse(res, { data });
});

export const outcome = asyncHandler(async (req, res) => {
    successResponse(res, { data: await proposals.recordOutcome(req.params.id, req.params.proposalId, req.body, req.user) });
});

// ---- Re-quotes: the customer wants changes, so the job goes back to the estimator ----

export const listRequotes = asyncHandler(async (req, res) => {
    successResponse(res, { data: await requotes.listRequotes(req.params.id) });
});

/** The job has moved back to estimation, so the refreshed record comes with the round. */
export const requestRequote = asyncHandler(async (req, res) => {
    const requote = await requotes.requestRequote(req.params.id, req.body, req.user);
    successResponse(res, { data: { requote, opportunity: await getOpportunity(req.params.id) } }, 201);
});

// ---- Public ----

// The page carries the customer's proposal; nothing in between should keep it.
const noStore = (res) => res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });

export const getPublic = asyncHandler(async (req, res) => {
    noStore(res);
    successResponse(res, { data: await proposals.getPublicProposal(req.params.token) });
});

// The uploaded quote PDF behind a proposal link, streamed inline.
export const filePublic = asyncHandler(async (req, res) => {
    noStore(res);
    const { doc, file } = await proposals.getPublicProposalFile(req.params.token);
    res.set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(doc.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
        ...(file.size !== undefined ? { "Content-Length": String(file.size) } : {}),
    });
    try {
        await pipeline(file.body, res);
    } catch (err) {
        if (err.code !== "ERR_STREAM_PREMATURE_CLOSE") throw err;
    }
});

export const respondPublic = asyncHandler(async (req, res) => {
    noStore(res);
    successResponse(res, { data: await proposals.respondToProposal(req.params.token, req.body, { ip: req.ip }) });
});
