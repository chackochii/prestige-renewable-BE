// Unauthenticated endpoint for the website enquiry form. No tokenValidator
// on purpose — keep this file to what the public form needs and nothing else.
// Defences, in order: body-size cap, per-IP rate limit, then strict field
// validation in publicLeadService.
//
// There is deliberately no public route that lists business units: visitors
// never choose one, so the unit names are not exposed to anonymous callers.
// (/leads/brand says which of the two logos a link's page shows, for the unit
// that link already names — not the unit's name, and never a list.)
import { Router } from "express";
import { createFromPublicForm, getPublicFormBrand } from "../modules/opportunity/controller/publicLeadController.js";
import * as siteVisit from "../modules/collaboration/controller/publicSiteVisitController.js";
import * as inventory from "../modules/inventory/controller/inventoryController.js";
import * as construction from "../modules/construction/controller/constructionController.js";
import * as proposal from "../modules/opportunity/controller/proposalController.js";
import * as invoice from "../modules/finance/controller/customerPaymentController.js";
import * as opportunity from "../modules/opportunity/controller/opportunityController.js";
import { getReferralLinkInfo, postReferralLink } from "../modules/referrer/controller/referrerController.js";
import rateLimit from "../middleware/rateLimit.js";
import { uploadSingleFile } from "../middleware/upload.js";
import { errorResponse } from "../utils/apiResponse.js";

const router = Router();

// The form payload is a few hundred bytes; anything larger is not a person.
// (express.json has already parsed the body at app level, so this checks the
// declared size rather than re-parsing.)
const MAX_BODY_BYTES = 8 * 1024;
const bodySizeGuard = (req, res, next) => {
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > MAX_BODY_BYTES) return errorResponse(res, "Request is too large.", 413);
    if (req.body && (typeof req.body !== "object" || Array.isArray(req.body)))
        return errorResponse(res, "Send a JSON object.", 400);
    return next();
};

router.post(
    "/leads",
    bodySizeGuard,
    rateLimit({ name: "public-lead", windowMs: 15 * 60 * 1000, max: 10 }),
    createFromPublicForm
); // { name, email, phone, siteLine1?, siteSuburb?, siteState?, sitePostcode?, message?, businessUnit? } → { number, businessUnit }

// Which logo the enquiry page shows for its link: the brand of the unit the
// lead would land in, resolved as a submission is. Read once per page load.
router.get("/leads/brand", rateLimit({ name: "public-lead-brand", windowMs: 15 * 60 * 1000, max: 60 }), getPublicFormBrand); // ?unit=PRS → { businessUnit, brand }

// ---- Shared referral link ---------------------------------------------------
// One link for the business (/refer?unit=SYD): someone names the people they
// would like to refer, and each lands in the Referrals page's list as "new".
// No token: anyone with the link may send, so the body cap, a tight rate limit
// and the honeypot keep junk down. Refused while the unit's Referrals page is off.
router.get("/referrals/link", rateLimit({ name: "public-referral-link", windowMs: 15 * 60 * 1000, max: 60 }), getReferralLinkInfo); // ?unit=SYD → { businessUnit, brand }
router.post("/referrals", bodySizeGuard, rateLimit({ name: "public-referral", windowMs: 15 * 60 * 1000, max: 5 }), postReferralLink); // { referrerName, referrerPhone, referrerEmail?, referrerIsCustomer?, people: [{ name, phone?, email?, note? }], consent, businessUnit?, website? } → { received }

// ---- Site-visit form --------------------------------------------------------
// The link a coordinator hands to whoever attends a visit. The token in the
// path is the caller's whole authority: one form, nothing else, and never
// the customer or the job (see siteVisitShape.presentPublicTask).
//
// Writes are limited per token rather than per address — a crew on one site
// shares a mobile gateway, while a leaked link is bounded on its own.
const perToken = (req) => `site-visit:${req.params.token}`;
const siteVisitRead = rateLimit({ name: "site-visit-read", windowMs: 15 * 60 * 1000, max: 300 });
const siteVisitUpload = rateLimit({ name: "site-visit-upload", windowMs: 15 * 60 * 1000, max: 120, key: perToken, message: "Too many uploads on this form — wait a few minutes." });
const siteVisitSubmit = rateLimit({ name: "site-visit-submit", windowMs: 15 * 60 * 1000, max: 10, key: perToken });

router.get("/site-visits/:token", siteVisitRead, siteVisit.getTask); // → { status, title, siteAddress, requestedFields, requestedDocuments, photos, … }
router.post("/site-visits/:token", siteVisitSubmit, siteVisit.submitTask); // { name, email?, phone?, fields } → the task, now submitted
// Nothing is parsed until the link is known to take files: the limit runs
// first, then the token is checked (a made-up or spent link is refused
// without its body being read), and only then does multer read the upload,
// held to one 10 MB file and a few short fields (middleware/upload.js).
router.post("/site-visits/:token/photos", siteVisitUpload, siteVisit.requireUploadableForm, uploadSingleFile, siteVisit.uploadPhoto); // multipart: file + documentKey → { id, filename, url, documentKey }
router.get("/site-visits/:token/photos/:photoId", siteVisitRead, siteVisit.downloadPhoto);

// ---- Proposal link ----------------------------------------------------------
// The link in the customer's proposal email. The token is the whole authority:
// one proposal, and only what the customer needs to read and answer it. Answers
// are limited per token — a customer answers once; the limit only bounds
// someone hammering a leaked link.
const proposalRead = rateLimit({ name: "proposal-read", windowMs: 15 * 60 * 1000, max: 300 });
const proposalRespond = rateLimit({ name: "proposal-respond", windowMs: 15 * 60 * 1000, max: 10, key: (req) => `proposal:${req.params.token}` });

router.get("/proposals/:token", proposalRead, proposal.getPublic); // → { state, number, business, contact, grandTotal, quoteVersion: { snapshot }, response, … }
router.get("/proposals/:token/file", proposalRead, proposal.filePublic); // the uploaded quote PDF, when the proposal's quote is one
router.post("/proposals/:token/respond", bodySizeGuard, proposalRespond, proposal.respondPublic); // { decision: accept|reject|renegotiate, name, note?, agree? } → the same, answered

// ---- Purchase order link ----------------------------------------------------
// The link in the email to a supplier: a signed token for one sent order, and
// only its read-only copy.
const poRespond = rateLimit({ name: "po-respond", windowMs: 15 * 60 * 1000, max: 10, key: (req) => `po:${req.params.token}` });
router.get("/purchase-orders/:token", proposalRead, inventory.publicOrder); // → { number, supplier, deliverTo, lines, eta, notes, total, business, … }

router.post("/purchase-orders/:token/respond", bodySizeGuard, poRespond, inventory.respondOrder); // { decision: accept|reject, name, note?, deliveryDate? } → the order as the supplier sees it, answered

// ---- Crew pre-start link ----------------------------------------------------
// The WhatsApp link to the crew: a signed token for one sent pre-start pack.
// The crew read it and approve each part (once); the limit only bounds someone
// hammering a leaked link.
const crewApprove = rateLimit({ name: "crew-prestart", windowMs: 15 * 60 * 1000, max: 20, key: (req) => `prestart:${req.params.token}` });
router.get("/crew-pre-start/:token", proposalRead, construction.publicPack); // → { number, customer, site, system, installWindow, parts, approvals, state, … }
router.get("/crew-pre-start/:token/swms", proposalRead, construction.publicPackFile); // the signed SWMS the office uploaded
router.post("/crew-pre-start/:token/approve", bodySizeGuard, crewApprove, construction.approvePack); // { part: job_details|boq_signoff|tools|swms, name } → the pack, with the approval added

// ---- Documents shared with a client -----------------------------------------
// The link in the message the office sent (Construction → Share documents):
// one signed token, one file.
router.get("/client-documents/:token", proposalRead, construction.publicClientDocument); // → { number, customer, site, document: { title, name }, sharedAt, business }
router.get("/client-documents/:token/file", proposalRead, construction.publicClientDocumentFile);

// The client's feedback form, sent from the Close stage.
const feedbackSubmit = rateLimit({ name: "feedback-submit", windowMs: 15 * 60 * 1000, max: 10, key: (req) => `feedback:${req.params.token}` });
router.get("/feedback/:token", proposalRead, opportunity.publicFeedback); // → { number, firstName, site, open, business }
router.post("/feedback/:token", feedbackSubmit, opportunity.publicFeedbackSubmit); // { rating, recommend, workmanship?, communication?, comments?, issues?, allowTestimonial? }

// ---- Crew form link (Install & commission, Extra materials, Warranty & handover) ----
// The WhatsApp / email link to the crew: a signed token for one sent form. The
// crew fill it in and upload photos from their phones (the limits are per link,
// since a crew on one site shares a mobile gateway) and submit it once.
const crewFormKey = (req) => `crew-form:${req.params.token}`;
const crewFormSave = rateLimit({ name: "crew-form-save", windowMs: 15 * 60 * 1000, max: 300, key: crewFormKey });
const crewFormUpload = rateLimit({ name: "crew-form-upload", windowMs: 15 * 60 * 1000, max: 150, key: crewFormKey, message: "Too many uploads on this form - wait a few minutes." });
const crewFormSubmit = rateLimit({ name: "crew-form-submit", windowMs: 15 * 60 * 1000, max: 10, key: crewFormKey });
router.get("/crew-form/:token", proposalRead, construction.publicForm); // → { number, title, state, site, sections: [{ key, label, dates?, items?, photos, problems }], … }
router.patch("/crew-form/:token", bodySizeGuard, crewFormSave, construction.saveForm); // { sections: { [key]: { startedOn?, finishedOn?, notes?, checked? } } } → { saved, problems }
router.post("/crew-form/:token/photos", crewFormUpload, construction.requireFormUploads, uploadSingleFile, construction.uploadFormPhoto); // multipart: file + section → { file, files }
router.delete("/crew-form/:token/photos/:photoId", crewFormSave, construction.removeFormPhoto); // → { files } of its section
router.get("/crew-form/:token/photos/:photoId", proposalRead, construction.formPhoto);
router.post("/crew-form/:token/bills", crewFormUpload, construction.requireFormUploads, uploadSingleFile, construction.uploadFormBill); // multipart: file + section → { file, files } (extra-materials bills: PDF or photo)
router.delete("/crew-form/:token/bills/:billId", crewFormSave, construction.removeFormBill); // → { files } of its section
router.post("/crew-form/:token/submit", bodySizeGuard, crewFormSubmit, construction.submitForm); // { name } → the form, submitted

// The customer's install dates (Construction → Crew & dates): the dates the
// office offers. The customer can only accept them, or reject them with a reason.
// A signed token for one job; one answer per offer.
const datesSubmit = rateLimit({ name: "customer-dates", windowMs: 15 * 60 * 1000, max: 20, key: (req) => `customer-dates:${req.params.token}` });
router.get("/customer-dates/:token", proposalRead, construction.publicDates); // → { number, firstName, site, business, state: none|offered|accepted|rejected|booked|closed, offer: { id, days }, answer, booked }
router.post("/customer-dates/:token", bodySizeGuard, datesSubmit, construction.submitDates); // { offerId, answer: accept|reject, name, reason? (needed to reject) } → the same, answered

// The customer's invoice, from the link in the email that carried it: they
// accept it and upload their payment receipt for the office to check.
const invoiceKey = (req) => `invoice:${req.params.token}`;
const invoiceRead = rateLimit({ name: "invoice-read", windowMs: 15 * 60 * 1000, max: 300 });
const invoiceRespond = rateLimit({ name: "invoice-respond", windowMs: 15 * 60 * 1000, max: 10, key: invoiceKey });
const invoiceUpload = rateLimit({ name: "invoice-receipt", windowMs: 15 * 60 * 1000, max: 20, key: invoiceKey, message: "Too many uploads on this invoice - wait a few minutes." });
router.get("/invoice/:token", invoiceRead, invoice.publicInvoice); // → { number, lines, amountInc, balance, paymentDetails, acceptance, submission, … }
router.post("/invoice/:token/accept", bodySizeGuard, invoiceRespond, invoice.acceptInvoice); // { name } → the invoice
router.post("/invoice/:token/receipt", invoiceUpload, invoice.requireReceiptUpload, uploadSingleFile, invoice.submitReceipt); // multipart: file + amount, paidAt, method, reference → the invoice

export default router;
