// The customer's invoice form. The office makes a signed link for an invoice and
// emails it; the customer opens it without signing in, accepts the invoice and
// uploads their payment receipt. The office then approves the receipt (the
// payment is recorded) or rejects it with a reason, and the customer can send
// another. The receipt is kept with the job's documents.
import crypto from "node:crypto";
import db from "../../../models/index.js";
import { recordActivity } from "../../activity/service/activityService.js";
import { notify } from "../../notification/service/notificationService.js";
import { addAttachment, extensionOf, removeDocument } from "../../opportunity/service/leadAttachmentService.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { assignedUserIds, customerLabel } from "../../opportunity/service/opportunityPeople.js";
import { RECEIPT_METHODS } from "../model/customerPayment.js";
import { httpError, isBlank, optionalText, optionalLongText, money, oneOf, today, round2 } from "../../equipment/service/shared.js";
import { invoiceLabel } from "../invoiceNumber.js";
import { calendarDate } from "./invoiceRules.js";
import { addReceipt, getPayment, loadPayment, receivedOf, statusOf } from "./customerPaymentService.js";

const { CustomerPayment, Opportunity, BusinessUnit, sequelize } = db;

const LINK_DAYS = 90;
const RECEIPT_EXTENSIONS = new Set(["pdf", "jpg", "jpeg", "png", "webp"]);
const fmt = (value) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(Number(value) || 0);
const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const notFoundLink = () => httpError(404, "This invoice link is not valid. Please ask us to send it again.");

const mac = (id, salt) => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET env var is not set");
    return crypto.createHmac("sha256", process.env.JWT_SECRET).update(`invoice-link:${id}:${salt}`).digest("base64url").slice(0, 32);
};

/** Where the customer's link points: FRONTEND_URL when set, else the app the sender is using. */
const urlFor = (token, linkBase) => {
    const base = String(process.env.FRONTEND_URL || linkBase || "").split(",")[0].trim().replace(/\/+$/, "");
    if (!/^https?:\/\/[^\s/]+/i.test(base)) throw httpError(500, "FRONTEND_URL is not set, so the invoice link cannot be built");
    return `${base}/customer-invoice/${token}`;
};

const INCLUDE = [
    { model: Opportunity, as: "opportunity" },
    { model: BusinessUnit, as: "businessUnit" },
];

/** The invoice a link opens, or null for a bad or expired one. */
const fromToken = async (token) => {
    const [idPart, given] = String(token || "").split(".");
    const id = Number(idPart);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647 || !given) return null;
    const row = await CustomerPayment.findByPk(id, { include: INCLUDE });
    if (!row?.linkSalt || !row.linkMadeAt) return null;
    const expected = Buffer.from(mac(row.id, row.linkSalt));
    const got = Buffer.from(given);
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
    if (Date.now() - new Date(row.linkMadeAt).getTime() > LINK_DAYS * 86400000) return null;
    return row;
};
const found = async (token) => {
    const row = await fromToken(token);
    if (!row) throw notFoundLink();
    return row;
};

/** { paymentDetails? } → { token, url }. Making the link again keeps it working and renews its 90 days. */
export const createInvoiceLink = async (id, payload = {}, actor, linkBase) => {
    const row = await loadPayment(id, actor);
    if (row.status === "cancelled") throw httpError(409, "This invoice is cancelled");
    const updates = { linkSalt: row.linkSalt || crypto.randomBytes(16).toString("hex"), linkMadeAt: new Date() };
    if (payload.paymentDetails !== undefined) updates.paymentDetails = optionalLongText(payload.paymentDetails, "paymentDetails", 500);
    await CustomerPayment.update(updates, { where: { id: row.id } });
    const token = `${row.id}.${mac(row.id, updates.linkSalt)}`;
    return { token, url: urlFor(token, linkBase) };
};

// The extras on an invoice are lines of its notes: "+ 250.00 | Extra cable run". The rest of the notes is ours.
const extrasOf = (notes) =>
    String(notes || "")
        .split("\n")
        .map((line) => line.match(/^\+ (\d+(?:\.\d{1,2})?) \| (.+)$/))
        .filter(Boolean)
        .map((m) => ({ amount: Number(m[1]), description: m[2] }));

/** What the customer sees: the invoice and where their receipt stands. Nothing internal. */
const presentPublic = (row) => {
    const { opportunity, businessUnit: unit } = row;
    const received = receivedOf(row);
    const extras = extrasOf(row.notes);
    const amountInc = round2(row.amountInc);
    const submission = row.submission;
    return {
        number: invoiceLabel(row, opportunity.number),
        date: row.createdAt,
        dueAt: row.dueAt ?? null,
        jobNumber: opportunity.number,
        description: row.description,
        lines: [{ description: row.description, amount: round2(amountInc - extras.reduce((sum, e) => sum + e.amount, 0)) }, ...extras],
        amountInc,
        gstAmount: round2(row.gstAmount),
        gstRatePct: Number(row.gstRatePct),
        received,
        balance: row.status === "cancelled" ? 0 : round2(amountInc - received),
        status: statusOf(row),
        paymentDetails: row.paymentDetails ?? "",
        customer: {
            name: customerLabel(opportunity),
            email: opportunity.customerEmail ?? "",
            phone: opportunity.customerPhone ?? "",
            address: [opportunity.siteLine1, [opportunity.siteSuburb, opportunity.siteState, opportunity.sitePostcode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
        },
        business: { name: unit.name, legalName: unit.legalName ?? null, brand: unit.brand, code: unit.code },
        acceptance: row.acceptance ? { name: row.acceptance.name, at: row.acceptance.at } : null,
        submission: submission ? { amount: submission.amount, at: submission.at, status: submission.status, reason: submission.reason ?? null } : null,
    };
};

export const getPublicInvoice = async (token) => presentPublic(await found(token));

/** Everyone who should hear from the customer: the job's people and whoever raised the invoice. */
const tellOffice = async (row, event, title, body, dedupeKey) => {
    const { opportunity } = row;
    await recordSystemEvent(opportunity, title, null).catch(() => {});
    await notify({
        event,
        title: `${opportunity.number}: ${title}`,
        body,
        userIds: [...new Set([...assignedUserIds(opportunity), row.createdById].filter(Boolean))],
        businessUnitId: row.businessUnitId,
        opportunity,
        dedupeKey,
    }).catch(() => {});
};

/** Runs fn(current) on the invoice's locked row, so two requests at once cannot both pass a check. */
const locked = (row, fn) =>
    sequelize.transaction(async (transaction) => {
        const current = await CustomerPayment.findByPk(row.id, { transaction, lock: transaction.LOCK.UPDATE });
        const updates = fn(current);
        if (updates) await current.update(updates, { transaction });
    });

const assertOpen = (row) => {
    if (row.status === "cancelled") throw httpError(409, "This invoice has been cancelled");
    if (round2(Number(row.amountInc) - receivedOf(row)) <= 0) throw httpError(409, "Nothing more is owing on this invoice. Thank you.");
};
const assertCanSend = (row) => {
    assertOpen(row);
    if (!row.acceptance) throw httpError(409, "Please accept the invoice first");
    if (row.submission?.status === "waiting") throw httpError(409, "We already have your receipt and are checking it");
};

/** { name } → the invoice, accepted. */
export const acceptPublicInvoice = async (token, payload = {}) => {
    const row = await found(token);
    const name = clean(payload.name, 120);
    if (!name) throw httpError(400, "Enter your name to accept the invoice");
    if (name.length < 2 || !/\p{L}/u.test(name)) throw httpError(400, "Enter your full name to accept the invoice");
    let accepted = false;
    await locked(row, (current) => {
        assertOpen(current);
        if (current.acceptance) return null;
        accepted = true;
        return { acceptance: { name, at: new Date().toISOString() } };
    });
    if (accepted) {
        const number = invoiceLabel(row, row.opportunity.number);
        await tellOffice(row, "customer_payment.accepted", `${name} accepted invoice ${number}`, `${customerLabel(row.opportunity)} accepted ${number} (${fmt(row.amountInc)}).`, `invoice-accepted:${row.id}:${round2(row.amountInc)}`);
    }
    return getPublicInvoice(token);
};

/** Runs before an upload is read: a link that cannot take a receipt is refused without its body being parsed. */
export const assertTakingReceipt = async (token) => assertCanSend(await found(token));

/** multipart: file + { amount, paidAt, method?, reference? } → the invoice, with the receipt waiting to be checked. */
export const submitPublicReceipt = async (token, file, payload = {}) => {
    const row = await found(token);
    assertCanSend(row);
    if (!file) throw httpError(400, "Attach your payment receipt");
    const mime = String(file.mimetype || "");
    if (!RECEIPT_EXTENSIONS.has(extensionOf(file.originalname)) || (mime && !/^(image\/|application\/pdf$|application\/octet-stream$)/.test(mime)))
        throw httpError(400, "Attach a PDF or a photo (JPG, PNG or WEBP)");
    const amount = money(payload.amount, "amount", { min: 0.01 });
    const balance = round2(Number(row.amountInc) - receivedOf(row));
    if (amount > balance + 0.005) throw httpError(400, `Only ${fmt(balance)} is owing on this invoice`);
    const paidAt = calendarDate(payload.paidAt, "date paid", { allowNull: false });
    if (paidAt > today(row.businessUnit)) throw httpError(400, "The date paid cannot be in the future");
    const method = isBlank(payload.method) ? "bank_transfer" : oneOf(payload.method, RECEIPT_METHODS, "method");
    const reference = optionalText(payload.reference, "reference", 120);

    const saved = await addAttachment(row.opportunityId, file, "payment_receipt", null);
    const submission = { id: crypto.randomUUID(), amount, paidAt, method, reference, documentId: saved.id, fileName: String(file.originalname).slice(0, 255), at: new Date().toISOString(), status: "waiting" };
    try {
        await locked(row, (current) => {
            assertCanSend(current);
            return { submission };
        });
    } catch (err) {
        await removeDocument(row.opportunityId, saved.id).catch(() => {}); // nothing points at it
        throw err;
    }
    const number = invoiceLabel(row, row.opportunity.number);
    await tellOffice(row, "customer_payment.receipt_submitted", `receipt for ${number} to check`, `${customerLabel(row.opportunity)} says they paid ${fmt(amount)} against ${number}. Check it, then approve or reject.`, `invoice-receipt:${submission.id}`);
    return getPublicInvoice(token);
};

/**
 * The office's check of a waiting receipt. { decision: "approve", amount, receivedAt?, method?, reference? }
 * records the payment; { decision: "reject", reason } asks the customer for another.
 */
export const reviewReceipt = async (id, payload = {}, actor, ctx) => {
    const row = await loadPayment(id, actor);
    const waiting = row.submission;
    if (waiting?.status !== "waiting") throw httpError(409, "There is no receipt waiting to be checked on this invoice");
    const decision = oneOf(payload.decision, ["approve", "reject"], "decision");

    if (decision === "approve") {
        const body = { amount: payload.amount, receivedAt: payload.receivedAt, method: payload.method, reference: payload.reference, note: clean(`Receipt checked: ${waiting.fileName}`, 500) };
        return addReceipt(row.id, body, actor, ctx, { submissionId: waiting.id });
    }

    const reason = clean(payload.reason, 500);
    if (!reason) throw httpError(400, "Say why, so the customer knows what to send instead");
    await locked(row, (current) => {
        if (current.submission?.id !== waiting.id || current.submission.status !== "waiting") throw httpError(409, "That receipt has already been checked");
        return { submission: { ...current.submission, status: "rejected", reason, reviewedBy: actor?.name ?? null, reviewedById: actor?.id ?? null, reviewedAt: new Date().toISOString() } };
    });
    await recordActivity({
        actor, ctx, businessUnitId: row.businessUnitId, entityType: "customer_payment", entityId: row.id,
        entityLabel: `${row.opportunity?.number ?? ""} ${row.description}`.trim(), action: "receipt_rejected", meta: { amount: waiting.amount, reason },
    });
    return getPayment(row.id, actor);
};
