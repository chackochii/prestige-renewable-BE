import { getConstruction, saveConstruction, offerDates, lockSchedule, releaseSchedule } from "../service/constructionService.js";
import * as customerDates from "../service/customerDatesService.js";
import { pipeline } from "node:stream/promises";
import * as crewForms from "../service/crewFormService.js";
import { sendPreStart, preStartLink, getPublicPreStart, approvePreStartPart, getPublicPreStartFile } from "../service/preStartService.js";
import { shareCcew, ccewLink, getPublicClientDocument, getPublicClientDocumentFile } from "../service/docShareService.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";

export const getOne = asyncHandler(async (req, res) => successResponse(res, { data: await getConstruction(req.params.opportunityId, req.user) }));
export const save = asyncHandler(async (req, res) => successResponse(res, { data: await saveConstruction(req.params.opportunityId, req.body, req.user) }));
export const offer = asyncHandler(async (req, res) => successResponse(res, { data: await offerDates(req.params.opportunityId, req.body, req.user) }));
export const answer = asyncHandler(async (req, res) => successResponse(res, { data: await customerDates.recordDatesAnswer(req.params.opportunityId, req.body, req.user) }));
export const shareSlots = asyncHandler(async (req, res) => successResponse(res, { data: await customerDates.shareCustomerDates(req.params.opportunityId, req.body, req.user) }));
export const slotsLink = asyncHandler(async (req, res) => successResponse(res, { data: await customerDates.customerDatesLink(req.params.opportunityId, req.user) }));
export const publicDates = asyncHandler(async (req, res) => successResponse(res, { data: await customerDates.getPublicCustomerDates(req.params.token) }));
export const submitDates = asyncHandler(async (req, res) => successResponse(res, { data: await customerDates.submitPublicCustomerDates(req.params.token, req.body) }));
export const lock = asyncHandler(async (req, res) => successResponse(res, { data: await lockSchedule(req.params.opportunityId, req.user) }));
export const release = asyncHandler(async (req, res) => successResponse(res, { data: await releaseSchedule(req.params.opportunityId, req.user) }));

// ---- Pre-start pack ----
export const sendPack = asyncHandler(async (req, res) => successResponse(res, { data: await sendPreStart(req.params.opportunityId, req.body, req.user) }));
export const packLink = asyncHandler(async (req, res) => successResponse(res, { data: await preStartLink(req.params.opportunityId, req.user) }));

// ---- Documents shared with the client ----
export const sendCcew = asyncHandler(async (req, res) => successResponse(res, { data: await shareCcew(req.params.opportunityId, req.body, req.user) }));
export const ccewShareLink = asyncHandler(async (req, res) => successResponse(res, { data: await ccewLink(req.params.opportunityId, req.user) }));

// The crew's link (no sign-in; the token is the authority).
export const publicPack = asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    successResponse(res, { data: await getPublicPreStart(req.params.token) });
});
export const approvePack = asyncHandler(async (req, res) => successResponse(res, { data: await approvePreStartPart(req.params.token, req.body) }));
/** Sends an uploaded file to someone who came in by a link: PDFs and photos open in the browser. */
const sendPublicFile = async (res, { doc, file }) => {
    res.set({
        "Content-Type": /^(image\/|application\/pdf$)/.test(doc.mime || "") ? doc.mime : "application/octet-stream",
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
};

export const publicPackFile = asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    await sendPublicFile(res, await getPublicPreStartFile(req.params.token));
});

// The client's link to a shared document.
export const publicClientDocument = asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    successResponse(res, { data: await getPublicClientDocument(req.params.token) });
});
export const publicClientDocumentFile = asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    await sendPublicFile(res, await getPublicClientDocumentFile(req.params.token));
});

// ---- Crew forms (Install & commission, ...) ----
export const sendForm = asyncHandler(async (req, res) => successResponse(res, { data: await crewForms.sendCrewForm(req.params.opportunityId, req.params.tab, req.body, req.user) }));
export const formLink = asyncHandler(async (req, res) => successResponse(res, { data: await crewForms.crewFormLink(req.params.opportunityId, req.params.tab, req.user) }));

// The crew's page (no sign-in; the token is the authority).
export const publicForm = asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    successResponse(res, { data: await crewForms.getPublicCrewForm(req.params.token) });
});
export const saveForm = asyncHandler(async (req, res) => successResponse(res, { data: await crewForms.savePublicCrewForm(req.params.token, req.body) }));
export const submitForm = asyncHandler(async (req, res) => successResponse(res, { data: await crewForms.submitPublicCrewForm(req.params.token, req.body) }));
/** Runs before the upload parser: a link that is not valid, or a form already submitted, is refused without its body being read. */
export const requireFormUploads = asyncHandler(async (req, res, next) => {
    await crewForms.assertTakingCrewUploads(req.params.token);
    next();
});
export const uploadFormPhoto = asyncHandler(async (req, res) => successResponse(res, { data: await crewForms.uploadPublicCrewFile(req.params.token, req.file, req.body?.section, "photo") }, 201));
export const removeFormPhoto = asyncHandler(async (req, res) => successResponse(res, { data: await crewForms.removePublicCrewFile(req.params.token, req.params.photoId, "photo") }));
export const uploadFormBill = asyncHandler(async (req, res) => successResponse(res, { data: await crewForms.uploadPublicCrewFile(req.params.token, req.file, req.body?.section, "bill") }, 201));
export const removeFormBill = asyncHandler(async (req, res) => successResponse(res, { data: await crewForms.removePublicCrewFile(req.params.token, req.params.billId, "bill") }));
export const formPhoto = asyncHandler(async (req, res) => {
    const { doc, file } = await crewForms.getPublicCrewPhoto(req.params.token, req.params.photoId);
    res.set({
        "Content-Type": /^image\//.test(doc.mime || "") ? doc.mime : "application/octet-stream",
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(doc.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
        "Cache-Control": "private, max-age=3600",
        ...(file.size !== undefined ? { "Content-Length": String(file.size) } : {}),
    });
    try {
        await pipeline(file.body, res);
    } catch (err) {
        if (err.code !== "ERR_STREAM_PREMATURE_CLOSE") throw err;
    }
});
