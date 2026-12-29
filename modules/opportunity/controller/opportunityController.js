import { pipeline } from "node:stream/promises";
import logger from "../../../utils/logger.js";
import { getReferral, setReferralStatus } from "../../referrer/service/referrerService.js";
import { readExternalQuote, applyExternalQuote } from "../service/externalQuoteService.js";
import { handOverToProposal } from "../service/estimationHandover.js";
import {
    listOpportunities,
    getOpportunity,
    createLead,
    updateLead,
    advanceStage,
    deleteLead,
} from "../service/opportunityService.js";
import { homeSummary } from "../service/homeSummaryService.js";
import { getCloseout, setCloseoutItem, finishJob } from "../service/closeoutService.js";
import { sendFeedbackForm, feedbackLink, recordFeedback, getPublicFeedback, submitPublicFeedback } from "../service/feedbackService.js";
import {
    listMeetings,
    addMeeting,
    removeMeeting,
    listDocuments,
    addDocuments,
    removeDocument,
    getDocumentFile,
    listAttachments,
    addAttachment,
    INLINE_MIME,
} from "../service/leadAttachmentService.js";
import {
    listHistory,
    addHistoryNote,
    assignSalesperson,
    assignEstimator,
    assignCoordinator,
    notifyBusinessOwner,
    notifySalesManager,
    notifyOperationsCoordinator,
    notifyEstimator,
} from "../service/leadWorkflowService.js";
import {
    submitRequirements,
    submitClientInfo,
    submitChecklist,
    collectInputs,
    acceptInputs,
    acknowledgeLeadChange,
} from "../service/estimationService.js";
import * as quotes from "../service/quoteService.js";
import { suggestQuote, applySuggestion } from "../service/quoteAiService.js";
import { readEnergyBill } from "../service/energyBillService.js";
import { recordActivity } from "../../activity/service/activityService.js";
import db from "../../../models/index.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse, errorResponse } from "../../../utils/apiResponse.js";

// Activity log for the record-level actions whose services do not log themselves.
const logAction = (req, opportunity, action, meta = null) =>
    recordActivity({
        actor: req.user, ctx: req.activity, businessUnitId: opportunity?.businessUnitId ?? req.opportunityUnitId ?? null,
        entityType: "lead", entityId: opportunity?.id ?? req.params.id, entityLabel: opportunity?.number ?? null, action, meta,
    });

// ---- Close (stage 9) ----
export const closeout = asyncHandler(async (req, res) => successResponse(res, { data: await getCloseout(req.params.id, req.user) }));
export const tickCloseout = asyncHandler(async (req, res) => successResponse(res, { data: await setCloseoutItem(req.params.id, req.body, req.user) }));
export const finish = asyncHandler(async (req, res) => successResponse(res, { data: await finishJob(req.params.id, req.user, req.activity) }));
export const sendFeedback = asyncHandler(async (req, res) => successResponse(res, { data: await sendFeedbackForm(req.params.id, req.body, req.user) }));
export const copyFeedbackLink = asyncHandler(async (req, res) => successResponse(res, { data: await feedbackLink(req.params.id, req.user) }));
// Recording it answers with the checklist as it now stands.
export const saveFeedback = asyncHandler(async (req, res) => {
    await recordFeedback(req.params.id, req.body, req.user);
    successResponse(res, { data: await getCloseout(req.params.id, req.user) });
});
export const publicFeedback = asyncHandler(async (req, res) => successResponse(res, { data: await getPublicFeedback(req.params.token) }));
export const publicFeedbackSubmit = asyncHandler(async (req, res) => successResponse(res, { data: await submitPublicFeedback(req.params.token, req.body) }));

export const summary = asyncHandler(async (req, res) => {
    successResponse(res, { data: await homeSummary(req.query, req.user) });
});

export const getAll = asyncHandler(async (req, res) => {
    const { rows, total, page, pageSize, totals } = await listOpportunities(req.query, req.user);

    successResponse(res, { data: rows, total, page, pageSize, ...(totals ? { totals } : {}) });
});

export const getOne = asyncHandler(async (req, res) => {
    const opportunity = await getOpportunity(req.params.id);

    successResponse(res, { data: opportunity });
});

// `fromReferral` ("fb-12-0" / "link-5", from the Referrals page's Create lead): the referred
// person is checked before the lead is made (same unit, one the caller works in), then marked
// "Became a lead" and linked to it. The lead stands even if that last step fails; the
// response then carries referralWarning.
export const create = asyncHandler(async (req, res) => {
    const fromReferral = req.body?.fromReferral ? String(req.body.fromReferral) : null;
    if (fromReferral) {
        const referral = await getReferral(fromReferral, req.user);
        if (String(referral.businessUnitId) !== String(req.body.businessUnitId))
            throw Object.assign(new Error("That referral belongs to another business unit"), { status: 400 });
    }
    const opportunity = await createLead(req.body, req.user, { ctx: req.activity });
    if (fromReferral) {
        try {
            await setReferralStatus(fromReferral, { status: "lead" }, req.user, { leadId: opportunity.id });
        } catch (err) {
            logger.warn(`Lead ${opportunity.number} was made from referral ${fromReferral}, but the referral could not be marked: ${err.message}`);
            opportunity.referralWarning = "The lead was saved, but the referral could not be marked as a lead. Set its status on the Referrals page.";
        }
    }

    successResponse(res, { data: opportunity }, 201);
});

export const update = asyncHandler(async (req, res) => {
    const opportunity = await updateLead(req.params.id, req.body, req.user, req.activity);

    successResponse(res, { data: opportunity });
});

export const advance = asyncHandler(async (req, res) => {
    // { conditionsReviewed } — sending a job on from approvals confirms the conditions were read.
    const from = await db.Opportunity.findByPk(req.params.id, { attributes: ["id", "stage"] });
    const opportunity = await advanceStage(req.params.id, req.user, { conditionsReviewed: req.body?.conditionsReviewed === true });
    await logAction(req, opportunity, "stage_advanced", { fromStage: from?.stage ?? null, toStage: opportunity.stage });

    successResponse(res, { data: opportunity });
});

/** Estimation sends its saved quote on to proposal — the stage-2 advance, with a note to sales. */
export const estimationHandover = asyncHandler(async (req, res) => {
    successResponse(res, { data: await handOverToProposal(req.params.id, req.body, req.user) });
});

export const remove = asyncHandler(async (req, res) => {
    const before = await db.Opportunity.findByPk(req.params.id, { attributes: ["id", "number", "businessUnitId"] });
    await deleteLead(req.params.id, req.user);
    await logAction(req, before, "deleted");

    successResponse(res, { message: "Lead deleted successfully" });
});

// ---- Job history ------------------------------------------------------------

export const getHistory = asyncHandler(async (req, res) => {
    const entries = await listHistory(req.params.id);

    successResponse(res, { data: entries });
});

export const createHistoryEntry = asyncHandler(async (req, res) => {
    const entry = await addHistoryNote(req.params.id, req.body, req.user);

    successResponse(res, { data: entry }, 201);
});

// ---- Meetings ---------------------------------------------------------------

export const getMeetings = asyncHandler(async (req, res) => {
    const meetings = await listMeetings(req.params.id);

    successResponse(res, { data: meetings });
});

export const createMeeting = asyncHandler(async (req, res) => {
    const meeting = await addMeeting(req.params.id, req.body, req.user);

    successResponse(res, { data: meeting }, 201);
});

export const deleteMeeting = asyncHandler(async (req, res) => {
    await removeMeeting(req.params.id, req.params.meetingId);

    successResponse(res, { message: "Meeting removed" });
});

// ---- Attachments (lead screens: photo | sketch | bill | document) -------------

export const getAttachments = asyncHandler(async (req, res) => {
    const attachments = await listAttachments(req.params.id, req.user);

    successResponse(res, { data: attachments });
});

export const createAttachment = asyncHandler(async (req, res) => {
    const attachment = await addAttachment(req.params.id, req.file, req.body?.category, req.user);

    successResponse(res, { data: attachment }, 201);
});

// ---- Documents (generic: type, stage, label) --------------------------------
// Mutations return the refreshed opportunity so the client has one source of
// truth for the record and its documents.

export const getDocuments = asyncHandler(async (req, res) => {
    const documents = await listDocuments(req.params.id);

    successResponse(res, { data: documents });
});

export const createDocuments = asyncHandler(async (req, res) => {
    await addDocuments(req.params.id, req.files || [], req.body, req.user);
    const opportunity = await getOpportunity(req.params.id);

    successResponse(res, { data: opportunity }, 201);
});

export const deleteDocument = asyncHandler(async (req, res) => {
    await removeDocument(req.params.id, req.params.docId);
    const opportunity = await getOpportunity(req.params.id);

    successResponse(res, { data: opportunity });
});

export const downloadDocument = asyncHandler(async (req, res) => {
    // A download-scoped token is bound to one document of one kind.
    const scoped = req.tokenPayload?.scope === "download";
    if (scoped && (Number(req.tokenPayload.doc) !== Number(req.params.docId) || (req.tokenPayload.kind ?? "document") !== "document"))
        return errorResponse(res, "This link is for a different document", 403);

    const { doc, file } = await getDocumentFile(req.params.id, req.params.docId);
    const mime = doc.mime || "application/octet-stream";
    const inline = INLINE_MIME.test(mime) && req.query.download !== "1";

    res.set({
        "Content-Type": mime,
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(doc.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
        "Cache-Control": "private, max-age=3600",
        ...(file.size !== undefined ? { "Content-Length": String(file.size) } : {}),
    });
    try {
        await pipeline(file.body, res);
    } catch (err) {
        // The browser dropping the connection early (a cancelled image load) is not a server error.
        if (err.code !== "ERR_STREAM_PREMATURE_CLOSE") throw err;
    }
});

// ---- Assignments & notifications --------------------------------------------
// Each returns the refreshed opportunity.

export const setSalesperson = asyncHandler(async (req, res) => {
    await assignSalesperson(req.params.id, req.body, req.user, req.activity);
    const opportunity = await getOpportunity(req.params.id);

    successResponse(res, { data: opportunity });
});

export const setEstimator = asyncHandler(async (req, res) => {
    await assignEstimator(req.params.id, req.body, req.user, req.activity);
    const opportunity = await getOpportunity(req.params.id);
    await logAction(req, opportunity, "estimator_assigned", { estimatorId: opportunity.estimatorId, estimator: opportunity.estimator?.name ?? null });

    successResponse(res, { data: opportunity });
});

export const setCoordinator = asyncHandler(async (req, res) => {
    await assignCoordinator(req.params.id, req.body, req.user, req.activity);
    const opportunity = await getOpportunity(req.params.id);
    await logAction(req, opportunity, "coordinator_assigned", { operationalCoordinatorId: opportunity.operationalCoordinatorId, coordinator: opportunity.operationalCoordinator?.name ?? null });

    successResponse(res, { data: opportunity });
});

export const notifyOwner = asyncHandler(async (req, res) => {
    const result = await notifyBusinessOwner(req.params.id, req.user);

    successResponse(res, { data: result });
});

export const notifySales = asyncHandler(async (req, res) => {
    const result = await notifySalesManager(req.params.id, req.user);

    successResponse(res, { data: result });
});

export const notifyOpsCoordinator = asyncHandler(async (req, res) => {
    const result = await notifyOperationsCoordinator(req.params.id, req.user);

    successResponse(res, { data: result });
});

// ---- Estimation workflow (stage 2) ------------------------------------------
// Each returns the refreshed opportunity (the workflow state lives on it).

export const estimationRequirements = asyncHandler(async (req, res) => {
    await submitRequirements(req.params.id, req.body, req.user);
    const opportunity = await getOpportunity(req.params.id);

    successResponse(res, { data: opportunity });
});

export const estimationClientInfo = asyncHandler(async (req, res) => {
    await submitClientInfo(req.params.id, req.body, req.user);
    const opportunity = await getOpportunity(req.params.id);

    successResponse(res, { data: opportunity });
});

export const estimationChecklist = asyncHandler(async (req, res) => {
    await submitChecklist(req.params.id, req.body, req.user);
    const opportunity = await getOpportunity(req.params.id);

    successResponse(res, { data: opportunity });
});

// ---- Quote ------------------------------------------------------------------

// ---- Generated quote versions -----------------------------------------------

export const getQuoteVersions = asyncHandler(async (req, res) => {
    successResponse(res, { data: await quotes.listVersions(req.params.id) });
});

/** Generates the quote: the next version, with the now-locked quote as `quote`. */
export const createQuoteVersion = asyncHandler(async (req, res) => {
    const version = await quotes.createVersion(req.params.id, req.body, req.user);

    successResponse(res, { data: version }, 201);
});

/** Saves an uploaded quote PDF as the next version, to be sent as it is. */
export const createUploadedQuoteVersion = asyncHandler(async (req, res) => {
    const version = await quotes.createUploadedVersion(req.params.id, req.body, req.user);

    successResponse(res, { data: version }, 201);
});

/** Starts a new quote from the generated one — a draft again, pre-filled. */
export const startQuoteDraft = asyncHandler(async (req, res) => {
    const quote = await quotes.startDraft(req.params.id, req.user);

    successResponse(res, { data: quote });
});

export const getQuote = asyncHandler(async (req, res) => {
    const quote = await quotes.getQuote(req.params.id);

    successResponse(res, { data: quote }); // null until created
});

export const createQuote = asyncHandler(async (req, res) => {
    const quote = await quotes.createQuote(req.params.id, req.user);

    successResponse(res, { data: quote }, 201);
});

export const updateQuote = asyncHandler(async (req, res) => {
    const quote = await quotes.updateQuote(req.params.id, req.body);

    successResponse(res, { data: quote });
});

export const addQuoteItem = asyncHandler(async (req, res) => {
    const item = await quotes.addItem(req.params.id, req.body);

    successResponse(res, { data: item }, 201);
});

export const updateQuoteItem = asyncHandler(async (req, res) => {
    const item = await quotes.updateItem(req.params.id, req.params.itemId, req.body);

    successResponse(res, { data: item });
});

export const deleteQuoteItem = asyncHandler(async (req, res) => {
    await quotes.removeItem(req.params.id, req.params.itemId);

    successResponse(res, { message: "Quote item removed" });
});

export const addQuoteCost = asyncHandler(async (req, res) => {
    const cost = await quotes.addCost(req.params.id, req.body);

    successResponse(res, { data: cost }, 201);
});

export const updateQuoteCost = asyncHandler(async (req, res) => {
    const cost = await quotes.updateCost(req.params.id, req.params.costId, req.body);

    successResponse(res, { data: cost });
});

export const deleteQuoteCost = asyncHandler(async (req, res) => {
    await quotes.removeCost(req.params.id, req.params.costId);

    successResponse(res, { message: "Quote cost removed" });
});

// ---- AI-assisted quote -------------------------------------------------------

/** A quote proposed by the language model from the job details — nothing is saved. */
export const suggestAiQuote = asyncHandler(async (req, res) => {
    const suggestion = await suggestQuote(req.params.id, req.body);

    successResponse(res, { data: suggestion });
});

/** Reads an electricity bill on the job for a quote from it — the figures only, nothing saved. */
export const readAiBill = asyncHandler(async (req, res) => {
    const reading = await readEnergyBill(req.params.id, req.body);

    successResponse(res, { data: reading });
});

/** An external quote PDF read into rows — nothing saved. */
export const readExternalQuoteFile = asyncHandler(async (req, res) => {
    successResponse(res, { data: await readExternalQuote(req.params.id, req.body) });
});

/** Puts the approved, product-matched rows of an external quote into the draft. */
export const applyExternalQuoteRows = asyncHandler(async (req, res) => {
    successResponse(res, { data: await applyExternalQuote(req.params.id, req.body, req.user) });
});

/** Puts the lines the estimator kept from a suggestion into the draft. */
export const applyAiQuote = asyncHandler(async (req, res) => {
    const quote = await applySuggestion(req.params.id, req.body, req.user);

    successResponse(res, { data: quote });
});

// ---- Lead checklist: the optional rows estimation inherits -------------------

export const estimationCollectedInputs = asyncHandler(async (req, res) => {
    await collectInputs(req.params.id, req.body, req.user);
    const opportunity = await getOpportunity(req.params.id);

    successResponse(res, { data: opportunity });
});

export const estimationAcceptInputs = asyncHandler(async (req, res) => {
    await acceptInputs(req.params.id, req.user);
    const opportunity = await getOpportunity(req.params.id);

    successResponse(res, { data: opportunity });
});

export const estimationAcknowledgeLeadChange = asyncHandler(async (req, res) => {
    await acknowledgeLeadChange(req.params.id, req.user);
    const opportunity = await getOpportunity(req.params.id);

    successResponse(res, { data: opportunity });
});

/** Sales telling the assigned estimator the lead pack changed under them. */
export const notifyEstimatorOfChange = asyncHandler(async (req, res) => {
    const result = await notifyEstimator(req.params.id, req.body, req.user);

    successResponse(res, { data: result });
});
