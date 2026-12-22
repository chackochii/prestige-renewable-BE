// Documents shared with the client from Construction → Warranty & handover.
// The first is the CCEW (Certificate of Compliance for Electrical Work): the
// office uploads it, then sends the client a link to it from their own Gmail,
// email app or WhatsApp (nothing is sent by the server). The link is a signed
// token (<job id>.<mac>) to that one file: sending to someone else, or a
// replaced file, cancels the old link, and it stops working 90 days after the
// last send.
import crypto from "node:crypto";
import db from "../../../models/index.js";
import { getDocumentFile } from "../../opportunity/service/leadAttachmentService.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { whatsappDigits } from "../../../utils/whatsapp.js";
import { EMPTY_RECORD, loadJobOpportunity, present, rowFor, saveRecord } from "./constructionService.js";

const { BusinessUnit, ConstructionJob, Document, Opportunity, sequelize } = db;

export const LINK_DAYS = 90;
export const CCEW_TITLE = "Certificate of Compliance for Electrical Work (CCEW)";
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });
const notFoundLink = () => httpError(404, "This document link is not valid any more. Please ask us to send it again.");

const mac = (opportunityId, salt) => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET env var is not set");
    return crypto.createHmac("sha256", process.env.JWT_SECRET).update(`client-doc:${opportunityId}:${salt}`).digest("base64url").slice(0, 32);
};
const tokenFor = (opportunityId, share) => `${opportunityId}.${mac(opportunityId, share.linkSalt)}`;

/** The uploaded CCEW of a job, or null: the task names it, and it must be a CCEW upload of this job. */
const ccewOf = async (opportunityId, task) => {
    const id = Number(task?.ccew?.id);
    if (!Number.isInteger(id) || id <= 0) return null;
    return Document.findOne({ where: { id, opportunityId, category: "ccew" } });
};

/** The checked address or number something is being sent to, as typed. */
export const recipientOf = (via, raw) => {
    const to = String(raw ?? "").trim().slice(0, 254);
    if (via === "email") {
        if (!EMAIL_RE.test(to)) throw httpError(400, "Enter the client's email address", [{ field: "to", message: "Enter a single valid email address." }]);
        return to;
    }
    if (!whatsappDigits(to)) throw httpError(400, "Enter the client's WhatsApp number with its country code, e.g. +61 412 345 678", [{ field: "to", message: "Start with + and the country code, or an Australian mobile starting 0." }]);
    return to;
};

/**
 * { via: email|whatsapp, to } → records that the CCEW is being shared, and
 * returns the job's construction record plus linkToken for the message.
 */
export const shareCcew = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const via = String(body.via ?? "");
    if (!["email", "whatsapp"].includes(via)) throw httpError(400, "via is email or whatsapp");
    const to = recipientOf(via, body.to);
    let share;
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        const task = record.tasks.share_docs ?? {};
        const doc = await ccewOf(opportunity.id, task);
        if (!doc) throw httpError(409, "Upload the CCEW before sharing it");
        const before = task.ccewShare;
        // The same file to the same person keeps their link working.
        const linkSalt = before?.linkSalt && before.fileId === doc.id && before.to.toLowerCase() === to.toLowerCase() ? before.linkSalt : crypto.randomBytes(12).toString("hex");
        const sent = { at: new Date().toISOString(), by: actor?.name ?? "", via, to };
        share = { sentAt: sent.at, sentBy: sent.by, sentById: actor?.id ?? null, via, to, fileId: doc.id, linkSalt, sends: [...(before?.sends ?? []), sent].slice(-10) };
        record.tasks.share_docs = { ...task, ccewShare: share };
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    await recordSystemEvent(opportunity, `CCEW shared with ${to} by ${via === "email" ? "email" : "WhatsApp"}`, actor).catch(() => {});
    return { ...(await present(row, opportunity)), linkToken: tokenFor(opportunity.id, share) };
};

/** The link already sent, to copy it again: the record plus linkToken. */
export const ccewLink = async (opportunityId, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const row = await ConstructionJob.findOne({ where: { opportunityId: opportunity.id } });
    const share = row?.record?.tasks?.share_docs?.ccewShare;
    if (!share?.linkSalt) throw httpError(409, "The CCEW has not been shared yet");
    return { ...(await present(row, opportunity)), linkToken: tokenFor(opportunity.id, share) };
};

// ---- The client's link (no sign-in; the token is the authority) ----------------------

/** The job, the share and the file a link opens. Throws for a bad, cancelled or expired one. */
const fromToken = async (token) => {
    const [idPart, given] = String(token || "").split(".");
    const id = Number(idPart);
    if (!Number.isInteger(id) || id <= 0 || !given) throw notFoundLink();
    const row = await ConstructionJob.findOne({ where: { opportunityId: id } });
    const task = row?.record?.tasks?.share_docs;
    const share = task?.ccewShare;
    if (!share?.linkSalt) throw notFoundLink();
    const expected = Buffer.from(mac(id, share.linkSalt));
    const got = Buffer.from(given);
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) throw notFoundLink();
    if (Date.now() - new Date(share.sentAt).getTime() > LINK_DAYS * 86400000) throw notFoundLink();
    // Removed or replaced since it was sent: the client is not shown a file nobody sent them.
    const doc = Number(task.ccew?.id) === share.fileId ? await ccewOf(id, task) : null;
    const opportunity = doc ? await Opportunity.findByPk(id) : null;
    if (!opportunity) throw notFoundLink();
    return { opportunity, share, doc };
};

/** What the client sees at their link. */
export const getPublicClientDocument = async (token) => {
    const { opportunity, share, doc } = await fromToken(token);
    const unit = await BusinessUnit.findByPk(opportunity.businessUnitId);
    return {
        number: opportunity.number,
        customer: opportunity.customerTradingName || opportunity.customerLegalName || "",
        site: [opportunity.siteLine1, [opportunity.siteSuburb, opportunity.siteState, opportunity.sitePostcode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
        document: { title: CCEW_TITLE, name: doc.name },
        sharedAt: share.sentAt,
        business: { name: unit?.name ?? null, legalName: unit?.legalName ?? null, brand: unit?.brand ?? null },
    };
};

export const getPublicClientDocumentFile = async (token) => {
    const { opportunity, doc } = await fromToken(token);
    return getDocumentFile(opportunity.id, doc.id);
};
