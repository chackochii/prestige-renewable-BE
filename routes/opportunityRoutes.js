import { Router } from "express";
import {
    getAll,
    summary,
    closeout,
    tickCloseout,
    finish,
    sendFeedback,
    copyFeedbackLink,
    saveFeedback,
    getOne,
    create,
    update,
    advance,
    remove,
    getHistory,
    createHistoryEntry,
    getMeetings,
    createMeeting,
    deleteMeeting,
    getAttachments,
    createAttachment,
    getDocuments,
    createDocuments,
    deleteDocument,
    downloadDocument,
    setSalesperson,
    setEstimator,
    setCoordinator,
    notifyOwner,
    notifySales,
    notifyOpsCoordinator,
    estimationRequirements,
    estimationClientInfo,
    estimationChecklist,
    estimationCollectedInputs,
    estimationAcceptInputs,
    estimationAcknowledgeLeadChange,
    estimationHandover,
    notifyEstimatorOfChange,
    getQuote,
    getQuoteVersions,
    createQuoteVersion,
    createUploadedQuoteVersion,
    startQuoteDraft,
    createQuote,
    updateQuote,
    addQuoteItem,
    updateQuoteItem,
    deleteQuoteItem,
    addQuoteCost,
    updateQuoteCost,
    deleteQuoteCost,
    suggestAiQuote,
    applyAiQuote,
    readAiBill,
    readExternalQuoteFile,
    applyExternalQuoteRows,
} from "../modules/opportunity/controller/opportunityController.js";
import * as collaboration from "../modules/collaboration/controller/collaborationController.js";
import * as proposals from "../modules/opportunity/controller/proposalController.js";
import * as approvals from "../modules/opportunity/controller/approvalsController.js";
import * as procurement from "../modules/opportunity/controller/procurementController.js";
import * as dataExport from "../modules/export/controller/exportController.js";
import * as leadManagement from "../modules/opportunity/controller/leadManagementController.js";
import * as energyProposals from "../modules/energyProposal/controller/energyProposalController.js";
import tokenValidator from "../middleware/tokenValidator.js";
import { tokenFromQuery } from "../middleware/tokenFromQuery.js";
import requirePermission, { requireAnyPermission } from "../middleware/requirePermission.js";
import { requireUnitAccess, requireOpportunityAccess } from "../middleware/requireUnitAccess.js";
import { ADVANCE_PERMISSIONS } from "../modules/opportunity/service/stageAccess.js";
import { uploadFiles, uploadSingleFile } from "../middleware/upload.js";

const router = Router();

// Guarded by the leads.* / estimation.* permissions from the RBAC catalog —
// who holds them is edited on the roles screen, not here.
const read = requirePermission("leads.read");
const write = requirePermission("leads.update");
const estimate = requirePermission("estimation.update"); // stage-2 work; independent of leads.update
// An uploaded quote PDF: estimators save it in estimation, sales upload one at the proposal stage to send it.
const quoteUpload = requireAnyPermission("estimation.update", "leads.update");
const readAny = requireAnyPermission("leads.read", "estimation.read");

// Every opportunity route needs a signed-in user; the file route also accepts
// a download-scoped token in the query string (see tokenFromQuery). It uses
// the same readAny guard as the attachment/document lists that hand out its
// URLs, so anyone who can see a link can also open it.
router.get(
    "/:id/documents/:docId/file",
    tokenFromQuery("download"),
    tokenValidator,
    requireOpportunityAccess,
    readAny,
    downloadDocument
);
router.use(tokenValidator);

// The proposals page: stage-3 jobs with their latest proposal. Mounted before
// the /:id scope below so "proposals" is never read as an opportunity id.
router.get("/proposals", read, requireUnitAccess((req) => req.query.businessUnitId), proposals.board); // ?businessUnitId=&search= → [{ opportunity, latestQuoteVersion, proposal, proposalCount }]
// The approvals page: stage-5 jobs with their required approvals (plus ones that moved on in the last 30 days).
router.get("/approvals", requirePermission("approvals.read"), requireUnitAccess((req) => req.query.businessUnitId), approvals.board); // ?businessUnitId=&search=&filter= → [job]; filter: in_progress|ready|rejected|overdue|on_hold|returned|review|sent
// The procurement page: stage-6 jobs, whole (plus ones that moved on in the last 30 days).
router.get("/procurement", requirePermission("procurement.read"), requireUnitAccess((req) => req.query.businessUnitId), procurement.board); // ?businessUnitId=&search= → [job]
// Excel export of the unit's jobs — the backup (admin.export: ADM, BO and SYS
// by default; the data leaves the system). Every stage is included; with no
// filter it is a full backup and resets the 7-day reminder.
router.get("/export", requirePermission("admin.export"), requireUnitAccess((req) => req.query.businessUnitId), dataExport.exportMany); // ?businessUnitId=&stage=&lifecycle=&from=&to= → .xlsx
router.get("/export/backups", requirePermission("admin.export"), dataExport.backups); // → { reminderDays, units: [{ id, name, jobCount, lastBackup, daysSince, due }] } — the caller's units

// Lead management. Both are mounted before the /:id scope below so "intake"
// and "duplicates" are never read as opportunity ids.
//  - intake: create a lead with the mandatory details (first name, last name,
//    address, phone, email) and assign it to a sales representative in one
//    call; duplicates by phone/email are refused (leadIntakeService).
//  - duplicates: check contact details against the unit's active leads.
router.post("/intake", requirePermission("leads.create"), requireUnitAccess((req) => req.body?.businessUnitId), leadManagement.intake); // { firstName, lastName, address, phone, email, salespersonId | unassignedReason, businessUnitId, …lead fields }
router.get("/duplicates", read, requireUnitAccess((req) => req.query.businessUnitId), leadManagement.duplicates); // ?businessUnitId=&phone=&email=&excludeId= → { data: [lead], duplicate }
// The Home page's figures, counted across every record.
router.get("/summary", read, requireUnitAccess((req) => req.query.businessUnitId), summary); // ?businessUnitId=&closedSince=&idleDays=

// Deny-by-default unit scoping (ADM excepted): a caller only reaches records
// in the business units they are assigned to. Every /:id/... route below is
// covered by this one mount — an out-of-scope record answers 404 before any
// permission check — and the two unit-addressed routes check the id they name.
router.use("/:id", requireOpportunityAccess);

router.get("/", read, requireUnitAccess((req) => req.query.businessUnitId), getAll); // ?businessUnitId=&stage=&minStage=&maxStage=&lifecycle=(one, or Active,Closed)&status=&hasBill=&hasQuote=&search=&referred=&billable=1&ids=1,2,3&sort=&totals=&page=&pageSize=
router.post("/", requirePermission("leads.create"), requireUnitAccess((req) => req.body?.businessUnitId), create); // lead payload + businessUnitId
router.get("/:id", readAny, getOne);

// Close (stage 9): the last checklist, then the job is finished.
router.get("/:id/closeout", requirePermission("warranty.read"), closeout); // → { stage, lifecycle, items: [{ key, label, kind, done, detail, fix?, tab?, at? }], ready }
router.put("/:id/closeout", requirePermission("warranty.update"), tickCloseout); // { key, done } — the items ticked by hand
router.post("/:id/finish", requirePermission("warranty.update"), finish); // every item done → lifecycle Closed
// The client's feedback form: send its link, or fill it in for them.
router.post("/:id/closeout/feedback/send", requirePermission("warranty.update"), sendFeedback); // { via, to } → { linkToken }
router.post("/:id/closeout/feedback/link", requirePermission("warranty.update"), copyFeedbackLink); // → { linkToken }
router.put("/:id/closeout/feedback", requirePermission("warranty.update"), saveFeedback); // the answers, or { declined, comments }
router.patch("/:id", write, update); // lead fields, all optional
// Advancing is gated per stage, not once for the whole pipeline: this only
// filters out people who own no stage at all, and advanceStage then demands the
// permission for the stage the record is actually leaving (see stageAccess.js).
router.post("/:id/advance", requireAnyPermission(...ADVANCE_PERMISSIONS), advance); // next enabled stage; gates apply
router.delete("/:id", requirePermission("leads.delete"), remove); // stage-1 records only
router.get("/:id/export", requirePermission("admin.export"), dataExport.exportOne); // → .xlsx of the whole job (every stage's records)

// Proposals emailed to the customer (stage 3). Sending, resending and recording
// an answer given by phone are sales work; the customer answers through the
// public link (routes/publicRoutes.js).
router.get("/:id/proposals", readAny, proposals.list); // → proposals, newest first
router.post("/:id/proposals", write, proposals.send); // { quoteVersionId, to?, subject?, message? } → { proposal, link }
router.post("/:id/proposals/:proposalId/resend", write, proposals.resend); // { to? } → { proposal, link }; the old link stops working
router.post("/:id/proposals/:proposalId/outcome", write, proposals.outcome); // { outcome: accepted|rejected|renegotiate, note?, customerName? } → { proposal, opportunity }

// Re-quotes: the customer asked for changes, so sales sends the job back to
// the estimator with the customer's message and their own comments. The job
// returns through estimation's hand-over (POST /:id/estimation/handover).
router.get("/:id/requotes", readAny, proposals.listRequotes); // → rounds, newest first
router.post("/:id/requotes", write, proposals.requestRequote); // { comments, estimatorId?, customerMessage?, customerName? } → { requote, opportunity } (now at stage 2)

// Approvals (stage 5). Which approvals the job needs is set early — by sales
// (leads.update), estimation (estimation.update) or the coordinator
// (approvals.update); each one is then lodged and decided by the coordinator.
router.get("/:id/approvals", requireAnyPermission("approvals.read", "leads.read", "estimation.read"), approvals.list); // → { items: [...], history, notifications, … }
router.put("/:id/required-approvals", requireAnyPermission("leads.update", "estimation.update", "approvals.update"), approvals.setRequired); // { keys: [...], custom?: [{ label }] } → the opportunity; ?view=approvals → the job's approvals
router.patch("/:id/approvals/:type", requirePermission("approvals.update"), approvals.update); // { status?, authority?, reference?, submittedAt?, decidedAt?, note?, documentName?, checklist? } → the job's approvals
// The way out and back (UAT exit logic, Oct 2026). Leaving is Send to
// Procurement — POST /:id/advance { conditionsReviewed }. Reopening is decided
// in the service (the unit's reopen roles, else approvals.approve), so the
// route only asks for a foot in approvals. Each answers with the job's approvals.
router.post("/:id/approvals/hold", requirePermission("approvals.update"), approvals.hold); // { reason }
router.post("/:id/approvals/resume", requirePermission("approvals.update"), approvals.resume);
router.post("/:id/approvals/review", requirePermission("approvals.update"), approvals.review); // { note? } — clears Approval Review Needed
router.post("/:id/approvals/reopen", requireAnyPermission("approvals.read", "approvals.update", "approvals.approve"), approvals.reopen); // { reason } — stage 6/7 → 5
router.post("/:id/approvals/:type/resolve", requirePermission("approvals.update"), approvals.resolve); // { option, reason, newKey?, newLabel?, lostReason?, changes? }
router.post("/:id/approvals/:type/addenda", requireAnyPermission("approvals.update", "procurement.update"), approvals.addAddendum); // { note?, files?: [{ id, filename, url }] }

// Procurement & delivery (stage 6). The Operations Coordinator (procurement.update)
// secures each job's materials: reserve stock from the warehouses (nearest the
// site first, split across several if need be), request what none can cover
// from Inventory, and record the Green Deal job. Purchase orders are raised in
// Inventory (/api/inventory). Every write returns the whole job.
const procure = requirePermission("procurement.update");
router.get("/:id/procurement", requireAnyPermission("procurement.read", "leads.read", "estimation.read", "approvals.read"), procurement.getOne);
router.put("/:id/procurement/boq", procure, procurement.boq); // { lines: [{ key, siteQty?, productId? }], add?: [{ item, brand?, unit?, kind?, siteQty, productId? }], remove?: [key] }
router.post("/:id/procurement/reserve", procure, procurement.reserve); // { boqKey, allocations: [{ warehouseId, quantity }] }
router.post("/:id/procurement/secure-all", procure, procurement.secureAll); // takes every line from the nearest warehouses with stock
router.post("/:id/procurement/request-all", procure, procurement.requestAll); // asks Inventory for what no warehouse covers, on every line
router.post("/:id/procurement/release", procure, procurement.release); // { boqKey?, reservationId? }
router.post("/:id/procurement/requests", procure, procurement.requestStock); // { boqKey, quantity, note? } → asks Inventory for what no warehouse can cover
router.delete("/:id/procurement/requests/:requestId", procure, procurement.withdrawRequest); // an open request nobody has ordered
router.put("/:id/procurement/green-deal", procure, procurement.greenDeal); // { jobId } — blank clears

// Job history: notes people add plus system events (assignments, notifications).
router.get("/:id/history", readAny, getHistory);
router.post("/:id/history", requireAnyPermission("leads.update", "estimation.update"), createHistoryEntry); // { note }

// Client meeting / site visit log (kept on the record).
router.get("/:id/meetings", readAny, getMeetings);
router.post("/:id/meetings", write, createMeeting); // { attendees, outcome?, nextStep?, at? } → the entry
router.delete("/:id/meetings/:meetingId", write, deleteMeeting);

// Attachments as the lead/estimation/approvals/procurement screens see them:
// one file per request with a category (photo | sketch | bill | document |
// client_document | approval | supplier_quote | purchase_order |
// delivery_receipt); each comes back with a URL the browser can open directly.
router.get("/:id/attachments", requireAnyPermission("leads.read", "estimation.read", "approvals.read", "procurement.read"), getAttachments);
router.post("/:id/attachments", requireAnyPermission("leads.update", "estimation.update", "approvals.update", "procurement.update", "procurement.approve", "construction.update"), uploadSingleFile, createAttachment); // multipart: file + category

// Generic documents (type, stage, label) for every pipeline stage.
router.get("/:id/documents", readAny, getDocuments);
router.post("/:id/documents", requireAnyPermission("leads.update", "estimation.update"), uploadFiles, createDocuments); // multipart: files[] + type, stage?, label?
router.delete("/:id/documents/:docId", requireAnyPermission("leads.update", "estimation.update"), deleteDocument);

// Role assignments — discrete, audited actions (each writes a history entry).
// A salesperson, estimator or coordinator who is already set cannot be changed
// except by the Business Owner (leads.reassign) — 409 "This lead has already
// been assigned to …" otherwise. Every change is kept in the assignment trail.
router.post("/:id/assign-salesperson", write, setSalesperson); // { salespersonId | null, reason? }
router.post("/:id/reassign-salesperson", requirePermission("leads.reassign"), leadManagement.reassign); // { salespersonId, reason } — the deliberate transfer
router.post("/:id/reassign", requirePermission("leads.reassign"), leadManagement.reassignPerson); // { role: salesperson|estimator|coordinator, userId, reason } — the Business Owner moves a job to someone else
router.get("/:id/assignments", requirePermission("leads.reassign"), leadManagement.assignments); // (Business Owner and ADM only, like the box on the job page that shows it) → { current, assignedAt, people: { salesperson|estimator|coordinator: { user, assignedAt } }, locked, history: [{ role, kind, from, to, by, reason, at }] }
router.post("/:id/assign-estimator", write, setEstimator); // { estimatorId }
// Shared by the lead pack and the estimation screen.
router.post("/:id/assign-coordinator", requireAnyPermission("leads.update", "estimation.update"), setCoordinator); // { operationalCoordinatorId }
// In-app notifications.
router.post("/:id/notify-owner", write, notifyOwner); // Business Owner(s): new lead
router.post("/:id/notify-estimator", write, notifyEstimatorOfChange); // { summary? } — lead pack changed after handover
router.post("/:id/notify-sales-manager", estimate, notifySales); // Sales manager + salesperson: estimation on hold
router.post("/:id/notify-operations-coordinator", estimate, notifyOpsCoordinator); // Ops coordinator: site visit needed

// Estimation workflow (stage 2) — each returns the refreshed opportunity.
router.post("/:id/estimation/requirements", estimate, estimationRequirements); // { received, checklistKeys?, reason? }
router.post("/:id/estimation/client-info", estimate, estimationClientInfo); // { needed }
router.post("/:id/estimation/checklist", estimate, estimationChecklist);
// The optional lead-checklist rows: estimation collects what sales left blank
// and confirms the pack is enough to price.
router.post("/:id/estimation/collected-inputs", estimate, estimationCollectedInputs); // { input }
router.post("/:id/estimation/accept-inputs", estimate, estimationAcceptInputs);
router.post("/:id/estimation/acknowledge-lead-change", estimate, estimationAcknowledgeLeadChange); // clears the "lead details changed" notice
router.post("/:id/estimation/handover", estimate, estimationHandover); // { quoteVersionId?, note? } → the opportunity, moved on to proposal

// Cross-department requests and assignments raised from a stage of this
// record. Everything afterwards (responding, deciding, progress, files) lives
// under /api/collaboration/requests/:id — see routes/collaborationRoutes.js.
// Raising one needs read on the record, not update: asking another team for
// something is not an edit, and the teams that most often need to ask hold
// read only. The service records who raised it and audits every step.
router.get("/:id/collaboration/requests", readAny, collaboration.getForOpportunity);
router.post("/:id/collaboration/requests", readAny, collaboration.create); // { kind, department, assigneeId, title, ... }

// Quote builder — one quote per opportunity, nested items and costs, plus the
// versions generated from it: each a frozen snapshot of the quote as issued.
// A quote is a draft (editable) until it is generated, then locked; a new
// quote (POST /quote/draft) opens a pre-filled draft again.
// Quote approval: a Senior Sales Representative approves every quote version
// before it goes to the customer (quoteApprovalService). Sales or estimation
// submits; quotes.approve holders decide. Sending is blocked until approval
// only where the unit requires it (metadata.quoteApprovalRequired or
// QUOTE_APPROVAL_REQUIRED=true).
router.get("/:id/quote-approvals", readAny, leadManagement.listQuoteApprovals); // → { required, items: [...] }
router.post("/:id/quote-approvals", requireAnyPermission("leads.update", "estimation.update"), leadManagement.submitQuoteApproval); // { quoteVersionId?, note? } — note required on a resubmission
router.post("/:id/quote-approvals/:approvalId/decision", requirePermission("quotes.approve"), leadManagement.decideQuoteApproval); // { outcome: approved|rejected, comments } — comments required to reject

// Commercial Solar + BESS (+ EV) proposals in the Prestige template
// (energyProposalService). The AI drafts the calculator's input from the job's
// bills to the admin's skill (Admin → AI skills); the calculator works out
// every figure; the PDF is built in the browser and can be filed on the job.
// Sales and estimation both prepare them.
const proposalWrite = requireAnyPermission("leads.update", "estimation.update");
router.get("/:id/energy-proposals/options", readAny, energyProposals.options); // → { skill, settings, aiConfigured, bills, jobInput }
router.post("/:id/energy-proposals/calculate", proposalWrite, energyProposals.calculate); // { input } → { input, result } — nothing saved
router.post("/:id/energy-proposals/ai-draft", proposalWrite, energyProposals.aiDraft); // { instructions?, documentIds?, proposalId? } → the proposal
router.get("/:id/energy-proposals", readAny, energyProposals.list);
router.post("/:id/energy-proposals", proposalWrite, energyProposals.create); // { input?, title? } — a blank draft from the job
router.get("/:id/energy-proposals/:proposalId", readAny, energyProposals.get); // { input, result, narrative, text, defaults, document, skill, ai, pdf }
router.patch("/:id/energy-proposals/:proposalId", proposalWrite, energyProposals.update); // { input?, narrative?, title?, number?, preparedOn?, validUntil? } — recalculated; drafts only
router.post("/:id/energy-proposals/:proposalId/narrative/ai", proposalWrite, energyProposals.rewrite); // { instructions? }
router.post("/:id/energy-proposals/:proposalId/finalise", proposalWrite, energyProposals.finalise);
router.post("/:id/energy-proposals/:proposalId/revise", proposalWrite, energyProposals.revise); // a new draft revision
router.post("/:id/energy-proposals/:proposalId/pdf", proposalWrite, uploadSingleFile, energyProposals.attachPdf); // multipart file — filed on the job's documents
router.delete("/:id/energy-proposals/:proposalId", proposalWrite, energyProposals.remove); // drafts only

router.get("/:id/quote/versions", readAny, getQuoteVersions);
router.post("/:id/quote/versions/upload", quoteUpload, createUploadedQuoteVersion); // { documentId, grandTotal, quoteNumber? } → the version — a quote PDF sent as it is
router.post("/:id/quote/versions", estimate, createQuoteVersion); // { snapshot, quoteNumber?, grandTotal? } → the version (+ `quote`, now generated); 409 once generated
router.post("/:id/quote/draft", estimate, startQuoteDraft); // → the quote, a draft again (409 unless generated)

router.get("/:id/quote", readAny, getQuote); // → quote or null
router.post("/:id/quote", estimate, createQuote); // → quote (idempotent)
router.patch("/:id/quote", estimate, updateQuote); // { project?, projectType?, projectTypeOther?, quoteDate?, taxTreatment?, gstRatePct? }
router.post("/:id/quote/items", estimate, addQuoteItem); // { itemKey, itemName, brand, unit, quantity, unitPrice, discountPct } → item
router.patch("/:id/quote/items/:itemId", estimate, updateQuoteItem); // → item
router.delete("/:id/quote/items/:itemId", estimate, deleteQuoteItem);
router.post("/:id/quote/costs", estimate, addQuoteCost); // { kind?, costType?, calcType, value, description } → cost
router.patch("/:id/quote/costs/:costId", estimate, updateQuoteCost); // → cost
router.delete("/:id/quote/costs/:costId", estimate, deleteQuoteCost);

// AI-assisted quote (quoteAiService): the model proposes lines from the
// catalog, the estimator reviews them, and what is kept goes into the draft.
// Needs GEMINI_API_KEY in the environment — 503 with the reason until then.
// A quote from an electricity bill: the bill is uploaded as an attachment
// (category "bill"), read here (energyBillService), checked by the estimator,
// and sent back with the suggest request as `bill`.
router.post("/:id/quote/ai/bill", estimate, readAiBill); // { documentId } → { document, reading, model } — nothing saved
router.post("/:id/quote/ai/suggest", estimate, suggestAiQuote); // { instructions?, bill? } → { project, projectType, summary, items, costs, assumptions, checks, dropped, model, energy? } — nothing saved
router.post("/:id/quote/external/read", quoteUpload, readExternalQuoteFile); // { documentId, lenient? } → { document, readable, grandTotal, meta, lines, totals, pricesIncludeGst, warnings } (lenient: an unreadable PDF is readable:false, not an error) — nothing saved (the PDF is uploaded first as an attachment, category "external_quote")
router.post("/:id/quote/external/apply", estimate, applyExternalQuoteRows); // { mode: replace | add, documentId?, supplier?, quoteNumber?, items: [{ itemKey, brand, quantity, unitPrice, discountPct? }] } → quote
router.post("/:id/quote/ai/apply", estimate, applyAiQuote); // { mode: replace | add, items: [{ itemKey, brand, quantity }], costs?, project?, projectType?, billDocumentId? } → quote

export default router;
