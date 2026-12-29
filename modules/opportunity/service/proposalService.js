// Stage 3: the proposal goes to the customer and comes back answered.
//
//   staff  — sales picks a saved quote version and gets the customer's link
//            (sendProposal); the app opens the rep's Gmail with the email
//            ready and the PDF downloaded to attach — nothing is emailed from
//            the server. A newer send withdraws anything still open, so only
//            one link can be answered at a time. If the customer answers by
//            phone instead, sales records it (recordOutcome).
//   public — the link opens the proposal: the PDF is rebuilt in the browser
//            from the quote version's snapshot, exactly as it was sent. The
//            customer accepts (the job moves on to the next stage — Approvals),
//            asks to renegotiate (sales sends the job back to the estimator
//            for a re-quote — requoteService — and then sends the revised
//            version), or declines. Each answer notifies the people on the job
//            and lands in the job's history.
//
// The link's token is handed back once, in the send response, and only its
// SHA-256 is stored. Resending a proposal issues a new token, so a lost email
// is fixed by sending again, not by reading the old link back.

import crypto from "node:crypto";
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { multiLine, oneLine } from "../../../utils/text.js";
import { notify } from "../../notification/service/notificationService.js";
import { recordSystemEvent } from "./leadWorkflowService.js";
import { assignedUserIds, customerLabel } from "./opportunityPeople.js";
import { getOpportunity, listOpportunities, moveToNextStage, searchCondition } from "./opportunityService.js";
import { REQUOTE_INCLUDE, presentRequote } from "./requoteService.js";
import { exGstTotalOf } from "./quoteService.js";
import { getDocumentFile } from "./leadAttachmentService.js";
import { readableStages } from "./stageAccess.js";
import { LIVE_STATUSES, OPEN_STATUSES } from "../model/proposal.js";
import { newestFirst, pageOf, pagingOf } from "../../../utils/pagination.js";
import { assertQuoteApprovedForSending } from "./quoteApprovalService.js";
import { ensureProjectFor } from "../../delivery/service/projectService.js";

const { Opportunity, Proposal, QuoteVersion, RequoteRequest, BusinessUnit, User, sequelize } = db;

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** How long a link can be answered — the same 30 days the quote is valid for. */
export const LINK_DAYS = 30;
/** A second send of the same version to the same address by the same person within this is a repeat, not a new proposal. */
const REPEAT_SEND_WINDOW_MS = 60 * 1000;
const PROPOSAL_STAGE = 3;

// ---- Small helpers ----------------------------------------------------------

const newToken = () => crypto.randomBytes(24).toString("base64url");
const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");
const isWellFormedToken = (token) => typeof token === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(token);

const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
const isEmail = (value) => typeof value === "string" && value.length <= 254 && EMAIL_RE.test(value);

const money = (value) =>
    value === null || value === undefined
        ? ""
        : new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(Number(value));

const customerFirstName = (opportunity) =>
    opportunity.customerFirstName || opportunity.customerTradingName || opportunity.customerLegalName || "there";

/** Everyone who should hear about the customer's answer: the job's people and whoever sent it. */
const recipientsFor = (opportunity, proposal) => [...new Set([...assignedUserIds(opportunity), proposal.sentById].filter(Boolean))];

const isExpired = (proposal, now = new Date()) => Boolean(proposal.expiresAt) && new Date(proposal.expiresAt) < now;

/** Where the customer's link points. FRONTEND_URL when set, else the app the sender is using. */
const linkFor = (token, linkBase) => {
    const base = String(process.env.FRONTEND_URL || linkBase || "").replace(/\/$/, "");
    if (!/^https?:\/\/[^\s/]+/i.test(base)) throw httpError(500, "FRONTEND_URL is not set, so the proposal link cannot be built");
    return `${base}/proposal/${token}`;
};

// ---- Presenting ---------------------------------------------------------------

const userBrief = (user) => (user ? { id: user.id, name: user.name } : null);

const staffInclude = () => [
    { model: QuoteVersion, as: "quoteVersion", attributes: ["id", "version", "quoteNumber", "grandTotal", "createdAt"] },
    { model: User, as: "sentBy", attributes: ["id", "name"] },
    { model: User, as: "recordedBy", attributes: ["id", "name"] },
];

/** A proposal as staff see it. Never the token: that exists only in the link handed back on sending. */
export const presentProposal = (row) => ({
    id: row.id,
    opportunityId: row.opportunityId,
    number: row.number,
    version: row.version,
    status: row.status,
    expired: OPEN_STATUSES.includes(row.status) && isExpired(row),
    grandTotal: row.grandTotal === null ? null : Number(row.grandTotal),
    quoteVersion: row.quoteVersion
        ? { id: row.quoteVersion.id, version: row.quoteVersion.version, quoteNumber: row.quoteVersion.quoteNumber }
        : null,
    sentTo: row.sentTo,
    sentBy: userBrief(row.sentBy),
    sentAt: row.issuedAt,
    expiresAt: row.expiresAt,
    emailSubject: row.emailSubject,
    emailMessage: row.emailMessage,
    viewedAt: row.viewedAt,
    viewCount: row.viewCount,
    response: row.response,
    respondedAt: row.respondedAt,
    responseName: row.responseName,
    responseNote: row.responseNote,
    responseChannel: row.responseChannel,
    recordedBy: userBrief(row.recordedBy),
    createdAt: row.createdAt,
});

const loadOpportunity = async (id) => {
    const opportunity = await Opportunity.findByPk(parseId(id, "opportunity id"));
    if (!opportunity) throw httpError(404, "Opportunity not found");
    return opportunity;
};

const loadStaffProposal = async (opportunity, proposalId) => {
    const proposal = await Proposal.findOne({
        where: { id: parseId(proposalId, "proposal id"), opportunityId: opportunity.id },
        include: staffInclude(),
    });
    if (!proposal) throw httpError(404, "Proposal not found");
    return proposal;
};

// ---- Staff ----------------------------------------------------------------------

/** Every proposal sent on the job, newest first. */
export const listProposals = async (id) => {
    const opportunity = await loadOpportunity(id);
    const rows = await Proposal.findAll({
        where: { opportunityId: opportunity.id },
        include: staffInclude(),
        order: [["version", "DESC"]],
    });
    return rows.map(presentProposal);
};

/**
 * { quoteVersionId, to?, subject?, message? } → { proposal, link }
 * `to` defaults to the customer's email on the record. The link is returned
 * once: the app puts it in the email it opens in the rep's Gmail. Nothing is
 * sent from here — the subject and message are kept as a record of what the
 * rep was given to send.
 */
export const sendProposal = async (id, payload = {}, actor, { linkBase } = {}) => {
    const opportunity = await loadOpportunity(id);
    if (opportunity.lifecycle !== "Active") throw httpError(400, "Only active records can be sent a proposal");
    if (opportunity.stage !== PROPOSAL_STAGE) throw httpError(400, "Proposals are sent from the proposal stage");

    const quoteVersion = await QuoteVersion.findOne({
        where: { id: parseId(payload.quoteVersionId, "quoteVersionId"), opportunityId: opportunity.id },
    });
    if (!quoteVersion) throw httpError(400, "Pick a saved quote version for this job");
    // Senior Sales sign-off, where the unit requires it (quoteApprovalService).
    await assertQuoteApprovedForSending(opportunity, quoteVersion);

    const to = oneLine(payload.to ?? opportunity.customerEmail, 254).toLowerCase();
    if (!to) throw httpError(400, "The customer has no email address — enter one to send to");
    if (!isEmail(to)) throw httpError(400, "Enter a single valid email address");

    const unit = await BusinessUnit.findByPk(opportunity.businessUnitId);
    const quoteNumber = quoteVersion.quoteNumber || opportunity.number;
    const subject = oneLine(payload.subject, 200) || `Your proposal ${quoteNumber} from ${unit?.name || "Prestige"}`;
    const message = multiLine(payload.message, 5000) || null;

    const token = newToken();
    // Built before anything is saved: if the link cannot be made, nothing is
    // created, so a retry is a fresh send rather than a "repeat" of a proposal
    // whose link the sender never got.
    const link = linkFor(token, linkBase);
    const now = new Date();
    const proposal = await sequelize.transaction(async (transaction) => {
        // Sends to one job queue up on its row: without the lock, two at once
        // each withdraw what they can see (not each other) and both links stay
        // live, or both take the same version number and one fails.
        const current = await Opportunity.findByPk(opportunity.id, { transaction, lock: transaction.LOCK.UPDATE });
        if (current.lifecycle !== "Active" || current.stage !== PROPOSAL_STAGE)
            throw httpError(409, "This job has moved on from the proposal stage — refresh to see where it is");
        // The same send made a moment ago (a double click, a retried request)
        // is not a new proposal. Making one would withdraw the link in the
        // email that has just opened, so the customer would get a dead link.
        const repeat = await Proposal.findOne({
            where: {
                opportunityId: opportunity.id,
                status: "issued",
                quoteVersionId: quoteVersion.id,
                sentTo: to,
                sentById: actor?.id ?? null,
                issuedAt: { [Op.gte]: new Date(now.getTime() - REPEAT_SEND_WINDOW_MS) },
            },
            transaction,
        });
        if (repeat)
            throw httpError(
                409,
                `Proposal ${repeat.number} was prepared for ${to} a moment ago — use the email that opened for it, or resend it if that email was closed`
            );
        // One answerable link at a time: anything still open is replaced.
        await Proposal.update(
            { status: "withdrawn" },
            { where: { opportunityId: opportunity.id, status: { [Op.in]: LIVE_STATUSES } }, transaction }
        );
        const highest = await Proposal.max("version", { where: { opportunityId: opportunity.id }, transaction });
        const version = (Number.isFinite(highest) ? highest : 0) + 1;
        return Proposal.create(
            {
                opportunityId: opportunity.id,
                number: `${opportunity.leadNumber || opportunity.number}-P${version}`, // the lead number keeps one proposal family
                version,
                status: "issued",
                quoteVersionId: quoteVersion.id,
                grandTotal: quoteVersion.grandTotal,
                priceEx: quoteVersion.grandTotal,
                tokenHash: hashToken(token),
                issuedAt: now,
                expiresAt: new Date(now.getTime() + LINK_DAYS * 86400000),
                sentTo: to,
                sentById: actor?.id ?? null,
                emailSubject: subject,
                emailMessage: message,
            },
            { transaction }
        );
    });

    await recordSystemEvent(
        opportunity,
        `Proposal ${proposal.number} (quote ${quoteNumber} v${quoteVersion.version}, ${money(proposal.grandTotal)}) prepared for ${to} and opened in the sender's email.`,
        actor
    );

    const fresh = await Proposal.findByPk(proposal.id, { include: staffInclude() });
    return { proposal: presentProposal(fresh), link };
};

/**
 * A fresh link for a still-open proposal — the email was never sent, the
 * customer lost it, or it went to the wrong address ({ to? }). The old link
 * stops working and the 30 days start again.
 */
export const resendProposal = async (id, proposalId, payload = {}, actor, { linkBase } = {}) => {
    const opportunity = await loadOpportunity(id);
    const proposal = await loadStaffProposal(opportunity, proposalId);
    if (!OPEN_STATUSES.includes(proposal.status)) throw httpError(409, "Only a proposal still waiting on the customer can be resent");

    const to = payload.to === undefined ? proposal.sentTo : oneLine(payload.to, 254).toLowerCase();
    if (!isEmail(to)) throw httpError(400, "Enter a single valid email address");

    const token = newToken();
    const now = new Date();
    await proposal.update({ tokenHash: hashToken(token), sentTo: to, issuedAt: now, expiresAt: new Date(now.getTime() + LINK_DAYS * 86400000) });
    const link = linkFor(token, linkBase);
    await recordSystemEvent(opportunity, `Proposal ${proposal.number} resent with a new link to ${to}.`, actor);

    const fresh = await Proposal.findByPk(proposal.id, { include: staffInclude() });
    return { proposal: presentProposal(fresh), link };
};

const DECISIONS = { accept: "accepted", accepted: "accepted", reject: "rejected", rejected: "rejected", renegotiate: "renegotiate" };

/**
 * The customer's answer, applied the same way whether it came through the
 * link or by phone: the proposal's status, the history, the notifications,
 * and — on a yes — the move to the next stage.
 */
const applyResponse = async (opportunity, proposal, { decision, name, note, channel, ip = null, actor = null }) => {
    const now = new Date();
    const status = decision === "accepted" ? "accepted" : decision === "rejected" ? "rejected" : "negotiation";
    await proposal.update({
        status,
        response: decision,
        respondedAt: now,
        responseName: name || null,
        responseNote: note || null,
        responseIp: ip,
        responseChannel: channel,
        recordedById: actor?.id ?? null,
        ...(decision === "accepted" ? { acceptedAt: now } : {}),
        ...(decision === "rejected" ? { rejectionReason: note || null } : {}),
    });

    // A yes fixes what the job is worth: the accepted version's total without
    // GST (the pipeline, the Quotes totals, referrer commission and the
    // billing split all count acceptedValue, and nothing used to write it).
    if (decision === "accepted") {
        const version = proposal.quoteVersionId ? await QuoteVersion.findByPk(proposal.quoteVersionId, { attributes: ["id", "grandTotal", "snapshot"] }) : null;
        const accepted = exGstTotalOf(version ?? { grandTotal: proposal.grandTotal });
        // Invoices are cut from the price with GST, the pipeline counts it without.
        const incGst = Number(version?.grandTotal ?? proposal.grandTotal);
        // And the quote's GST rate goes with it: the GST each invoice starts with (0 for a no-GST quote).
        const quote = version?.snapshot?.quote;
        const gstRate = quote ? (quote.taxTreatment === "no_gst" ? 0 : Number(quote.gstRatePct ?? 10)) : null;
        if (accepted !== null)
            await opportunity.update({
                acceptedValue: accepted,
                ...(Number.isFinite(incGst) ? { acceptedValueIncGst: Math.round(incGst * 100) / 100 } : {}),
                ...(Number.isFinite(gstRate) ? { acceptedGstRatePct: gstRate } : {}),
            });
        // A signed job is a project from here on (Project Status), and the record takes its job number
        // now - before the notice below and before the move to Approvals - so nothing after the
        // acceptance carries the lead number. Never refuses the acceptance: a failure is logged and
        // the project can be opened by hand.
        await ensureProjectFor(opportunity, actor, { signedAt: now });
    }

    const who = channel === "customer" ? `${name || "The customer"} (online)` : `${actor?.name || "Sales"}, on the customer's behalf${name ? ` (${name})` : ""}`;
    const said = note ? ` — "${note}"` : "";
    const lines = {
        accepted: [`Proposal ${proposal.number} accepted by ${who}.`, "proposal.accepted", `${opportunity.number}: proposal accepted`],
        renegotiate: [`Proposal ${proposal.number}: ${who} asked to renegotiate${said}.`, "proposal.renegotiate", `${opportunity.number}: customer wants changes`],
        rejected: [`Proposal ${proposal.number} declined by ${who}${said}.`, "proposal.rejected", `${opportunity.number}: proposal declined`],
    };
    const [historyNote, event, title] = lines[decision];
    await recordSystemEvent(opportunity, historyNote, actor);
    await notify({
        event,
        title,
        body:
            decision === "accepted"
                ? `${customerLabel(opportunity)} accepted ${proposal.number} (${money(proposal.grandTotal)}). The job moves on to Approvals.`
                : decision === "renegotiate"
                  ? `${customerLabel(opportunity)} wants changes to ${proposal.number}${said}. Review what they asked for and send the job to the estimator for a re-quote.`
                  : `${customerLabel(opportunity)} declined ${proposal.number}${said}. Send it for a re-quote, send a revised proposal, or mark the job lost.`,
        userIds: recipientsFor(opportunity, proposal),
        opportunity,
        actor,
    });

    // A yes moves the job on — if it is still sitting at the proposal stage.
    if (decision === "accepted" && opportunity.lifecycle === "Active" && opportunity.stage === PROPOSAL_STAGE)
        await moveToNextStage(opportunity, actor, { byline: channel === "customer" ? "accepted online by the customer" : null });
};

/** { outcome: accepted | rejected | renegotiate, note?, customerName? } — an answer given by phone or in person. */
export const recordOutcome = async (id, proposalId, payload = {}, actor) => {
    const opportunity = await loadOpportunity(id);
    const proposal = await loadStaffProposal(opportunity, proposalId);
    if (!LIVE_STATUSES.includes(proposal.status)) throw httpError(409, `This proposal is already ${proposal.status}`);

    const decision = DECISIONS[String(payload.outcome ?? "")];
    if (!decision) throw httpError(400, "outcome must be accepted, rejected or renegotiate");
    const note = multiLine(payload.note, 2000);
    if (decision === "renegotiate" && !note) throw httpError(400, "Note what the customer wants changed");

    await applyResponse(opportunity, proposal, { decision, name: oneLine(payload.customerName, 120), note, channel: "staff", actor });
    const fresh = await Proposal.findByPk(proposal.id, { include: staffInclude() });
    return { proposal: presentProposal(fresh), opportunity: await getOpportunity(opportunity.id) };
};

/** The board's filter chips, and the one a row falls in (mirrors prestige-fe helpers/proposals.js boardBucket). */
export const BOARD_BUCKETS = ["draft", "waiting", "changes", "requote", "accepted", "declined"];
const boardBucket = (row) => {
    if (row.requote?.status === "open") return "requote";
    const status = row.proposal?.status;
    if (!status || status === "withdrawn" || status === "re-estimated") return "draft";
    if (OPEN_STATUSES.includes(status)) return "waiting";
    if (status === "negotiation") return "changes";
    if (status === "accepted") return "accepted";
    if (status === "rejected") return "declined";
    return "draft";
};

/** When a row last moved: its latest proposal changing, or the job reaching where it is. */
const lastActivity = (row) => {
    const times = [row.proposal?.respondedAt, row.proposal?.sentAt, row.requote?.requestedAt, row.requote?.completedAt, row.opportunity.enteredStageAt, row.opportunity.createdAt]
        .filter(Boolean)
        .map((value) => new Date(value).getTime());
    return times.length ? new Date(Math.max(...times)) : null;
};

/**
 * The proposals page, a page at a time and newest first (the row that moved
 * most recently at the top). ?bucket= narrows it to one of BOARD_BUCKETS;
 * `counts` is how many rows fall in each bucket across the whole board — the
 * stat cards and the chips — before the bucket filter.
 */
export const proposalBoard = async (query = {}, actor) => {
    const bucket = query.bucket && query.bucket !== "all" ? String(query.bucket) : null;
    if (bucket && !BOARD_BUCKETS.includes(bucket)) throw httpError(400, `bucket must be one of: ${BOARD_BUCKETS.join(", ")}`);
    const rows = (await proposalRows(query, actor)).sort(newestFirst((row) => lastActivity(row)));
    const counts = Object.fromEntries(BOARD_BUCKETS.map((key) => [key, 0]));
    for (const row of rows) counts[boardBucket(row)] += 1;
    const filtered = bucket ? rows.filter((row) => boardBucket(row) === bucket) : rows;
    const paging = pagingOf(query);
    return { rows: pageOf(filtered, paging), total: filtered.length, page: paging.page, pageSize: paging.pageSize, counts: { ...counts, all: rows.length } };
};

/**
 * Every row the proposals page can show: each active job at the proposal
 * stage with its latest proposal and latest saved quote; jobs sent back to the
 * estimator for a re-quote (so they do not vanish from sales' view while they
 * are away); and proposals answered in the last 30 days on jobs the person
 * can still see — so an acceptance does not vanish the moment the job moves
 * on. The search applies to all three.
 */
const proposalRows = async ({ businessUnitId, search } = {}, actor) => {
    // Every open job at the stage: the list is paged, so read page after page.
    const open = [];
    for (let page = 1; ; page += 1) {
        const batch = await listOpportunities({ businessUnitId, stage: PROPOSAL_STAGE, lifecycle: "Active", search, page, pageSize: 200 }, actor);
        open.push(...batch.rows);
        if (!batch.rows.length || open.length >= batch.total) break;
    }

    const since = new Date(Date.now() - 30 * 86400000);
    const allowed = await readableStages(actor);
    const unitId = parseId(businessUnitId, "business unit id");
    const stages = { [Op.in]: allowed.length ? allowed : [0] };
    const matching = searchCondition(search);
    const [answered, requoting] = await Promise.all([
        Proposal.findAll({
            where: { respondedAt: { [Op.gte]: since }, status: { [Op.in]: ["accepted", "rejected"] } },
            include: [
                {
                    model: Opportunity,
                    as: "opportunity",
                    required: true,
                    where: { businessUnitId: unitId, stage: stages, ...(matching ? { [Op.and]: [matching] } : {}) },
                },
            ],
            order: [["respondedAt", "DESC"]],
        }),
        // With the estimator: back at stage 2 until the revised quote returns.
        Opportunity.findAll({
            where: {
                businessUnitId: unitId,
                lifecycle: "Active",
                requoteRequestedAt: { [Op.ne]: null },
                stage: stages,
                ...(matching ? { [Op.and]: [matching] } : {}),
            },
            order: [["updatedAt", "DESC"]],
        }),
    ]);

    const opportunities = new Map();
    for (const opportunity of open) opportunities.set(opportunity.id, opportunity);
    for (const opportunity of requoting) if (!opportunities.has(opportunity.id)) opportunities.set(opportunity.id, opportunity);
    for (const proposal of answered) if (!opportunities.has(proposal.opportunityId)) opportunities.set(proposal.opportunityId, proposal.opportunity);
    const ids = [...opportunities.keys()];
    if (!ids.length) return [];

    const peopleIds = [...new Set([...opportunities.values()].flatMap((o) => [o.salespersonId, o.estimatorId]).filter(Boolean))];
    const [proposals, versions, requotes, people] = await Promise.all([
        Proposal.findAll({ where: { opportunityId: { [Op.in]: ids } }, include: staffInclude(), order: [["version", "DESC"]] }),
        QuoteVersion.findAll({
            where: { opportunityId: { [Op.in]: ids } },
            attributes: ["id", "opportunityId", "version", "quoteNumber", "grandTotal", "createdAt"],
            order: [["version", "DESC"], ["id", "DESC"]],
        }),
        RequoteRequest.findAll({ where: { opportunityId: { [Op.in]: ids } }, include: REQUOTE_INCLUDE, order: [["round", "DESC"], ["id", "DESC"]] }),
        User.findAll({ where: { id: { [Op.in]: peopleIds } }, attributes: ["id", "name"] }),
    ]);
    const firstBy = (list) => {
        const map = new Map();
        for (const row of list) if (!map.has(row.opportunityId)) map.set(row.opportunityId, row);
        return map;
    };
    const latestProposal = firstBy(proposals);
    const latestVersion = firstBy(versions);
    const latestRequote = firstBy(requotes);
    const counts = new Map();
    for (const row of proposals) counts.set(row.opportunityId, (counts.get(row.opportunityId) ?? 0) + 1);
    const names = new Map(people.map((user) => [user.id, user.name]));
    const person = (id) => (id ? { id, name: names.get(id) ?? null } : null);

    return ids.map((oppId) => {
        const opportunity = opportunities.get(oppId);
        const version = latestVersion.get(oppId);
        const proposal = latestProposal.get(oppId);
        const requote = latestRequote.get(oppId);
        return {
            opportunity: {
                id: opportunity.id,
                number: opportunity.number,
                stage: opportunity.stage,
                lifecycle: opportunity.lifecycle,
                customer: customerLabel(opportunity),
                customerFirstName: opportunity.customerFirstName,
                customerLastName: opportunity.customerLastName,
                customerEmail: opportunity.customerEmail,
                siteSuburb: opportunity.siteSuburb,
                salesperson: person(opportunity.salespersonId),
                estimator: person(opportunity.estimatorId),
                estimatorId: opportunity.estimatorId,
                requoteRequestedAt: opportunity.requoteRequestedAt,
                createdAt: opportunity.createdAt,
                enteredStageAt: opportunity.slaStartedAt,
                updatedAt: opportunity.updatedAt,
            },
            latestQuoteVersion: version
                ? { id: version.id, version: version.version, quoteNumber: version.quoteNumber, grandTotal: version.grandTotal === null ? null : Number(version.grandTotal), createdAt: version.createdAt }
                : null,
            proposal: proposal ? presentProposal(proposal) : null,
            proposalCount: counts.get(oppId) ?? 0,
            // The latest round of re-quoting, open or completed.
            requote: requote ? presentRequote(requote) : null,
        };
    });
};

// ---- Public (the customer's link) ---------------------------------------------

const notFound = () => httpError(404, "This proposal link is not valid. Please use the latest email we sent you.");

const loadByToken = async (token) => {
    if (!isWellFormedToken(token)) throw notFound();
    const proposal = await Proposal.findOne({
        where: { tokenHash: hashToken(token) },
        include: [{ model: QuoteVersion, as: "quoteVersion" }, { model: User, as: "sentBy", attributes: ["id", "name", "email", "phone"] }],
    });
    if (!proposal) throw notFound();
    const opportunity = await Opportunity.findByPk(proposal.opportunityId);
    if (!opportunity) throw notFound();
    return { proposal, opportunity };
};

/** What the customer's page shows, and whether they can still answer. */
const publicState = (proposal) => {
    if (OPEN_STATUSES.includes(proposal.status)) return isExpired(proposal) ? "expired" : "open";
    return proposal.status; // accepted | rejected | negotiation | re-estimated (being re-quoted) | withdrawn
};

/**
 * Only this proposal: the business sending it, the snapshot the PDF is drawn
 * from (the customer's own quote), and their answer if they gave one. Nothing
 * else about the job — no notes, no margins, no other people.
 */
const presentPublic = async (proposal, opportunity) => {
    const unit = await BusinessUnit.findByPk(opportunity.businessUnitId);
    return {
        state: publicState(proposal),
        number: proposal.number,
        version: proposal.version,
        sentAt: proposal.issuedAt,
        expiresAt: proposal.expiresAt,
        grandTotal: proposal.grandTotal === null ? null : Number(proposal.grandTotal),
        customerName: customerFirstName(opportunity),
        // Who is sending it — and whose logo the page and its PDF carry (brand).
        business: { code: unit?.code ?? null, name: unit?.name ?? null, legalName: unit?.legalName ?? null, brand: unit?.brand ?? null },
        contact: proposal.sentBy ? { name: proposal.sentBy.name, email: proposal.sentBy.email, phone: proposal.sentBy.phone ?? null } : null,
        message: proposal.emailMessage,
        quoteVersion: proposal.quoteVersion
            ? { version: proposal.quoteVersion.version, snapshot: proposal.quoteVersion.snapshot, createdAt: proposal.quoteVersion.createdAt }
            : null,
        response: proposal.response
            ? { decision: proposal.response, at: proposal.respondedAt, name: proposal.responseName, note: proposal.responseNote }
            : null,
    };
};

/**
 * The quote PDF the customer's proposal is, when it is one the estimator
 * uploaded (not drawn from a snapshot): { doc, file } to stream. 404 otherwise.
 */
export const getPublicProposalFile = async (token) => {
    const { proposal, opportunity } = await loadByToken(token);
    const uploaded = proposal.quoteVersion?.snapshot?.kind === "uploaded_quote" ? proposal.quoteVersion.snapshot.uploadedQuote : null;
    if (!uploaded?.documentId || Number(uploaded.opportunityId) !== opportunity.id) throw notFound();
    return getDocumentFile(opportunity.id, uploaded.documentId);
};

/** Opening the link. The first open tells the salesperson; every open is counted. */
export const getPublicProposal = async (token) => {
    const { proposal, opportunity } = await loadByToken(token);

    if (publicState(proposal) === "open") {
        const firstView = !proposal.viewedAt;
        await proposal.update({
            viewCount: proposal.viewCount + 1,
            ...(firstView ? { viewedAt: new Date(), status: "presented", presentedAt: new Date() } : {}),
        });
        if (firstView) {
            await recordSystemEvent(opportunity, `The customer opened proposal ${proposal.number}.`, null);
            await notify({
                event: "proposal.viewed",
                title: `${opportunity.number}: customer opened the proposal`,
                body: `${customerLabel(opportunity)} opened ${proposal.number}.`,
                userIds: recipientsFor(opportunity, proposal),
                opportunity,
                dedupeKey: `proposal-viewed:${proposal.id}`,
            });
        }
    }
    return presentPublic(proposal, opportunity);
};

/**
 * { decision: accept | reject | renegotiate, name, note?, agree? }
 * Accepting needs the customer's name and their agreement to the terms;
 * renegotiating needs a note saying what to change.
 */
export const respondToProposal = async (token, payload = {}, { ip } = {}) => {
    const { proposal, opportunity } = await loadByToken(token);
    const state = publicState(proposal);
    if (state === "expired") throw httpError(410, "This proposal has expired. Please contact us for an updated one.");
    if (state === "re-estimated") throw httpError(409, "This proposal is being revised — we will send you an updated one.");
    if (state !== "open") throw httpError(409, "This proposal has already been answered.");

    const decision = DECISIONS[String(payload.decision ?? "")];
    if (!decision) throw httpError(400, "Choose accept, renegotiate or decline");
    const name = oneLine(payload.name, 120);
    const note = multiLine(payload.note, 2000);
    if (!name) throw httpError(400, "Enter your full name");
    if (decision === "accepted" && payload.agree !== true) throw httpError(400, "Tick the box to agree to the proposal and its terms");
    if (decision === "renegotiate" && !note) throw httpError(400, "Tell us what you would like changed");

    await applyResponse(opportunity, proposal, { decision, name, note, channel: "customer", ip: ip ? String(ip).slice(0, 64) : null });
    const fresh = await loadByToken(token);
    return presentPublic(fresh.proposal, fresh.opportunity);
};
