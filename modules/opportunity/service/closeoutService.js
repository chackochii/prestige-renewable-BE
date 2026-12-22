// Close (stage 9): the last checklist, then the job is finished. Some items are
// read from the job itself (payments, the warranty handover, the CCEW) and so
// cannot be ticked by hand; the rest the office confirms. When every item is
// done the job can be finished: lifecycle Closed.
//
// The hand ticks are kept on the job's construction record (record.closeout),
// which the construction screens never write to.
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import logger from "../../../utils/logger.js";
import { describeError } from "../../../utils/describeError.js";
import { recordActivity } from "../../activity/service/activityService.js";
import { notify } from "../../notification/service/notificationService.js";
import { userHasPermission } from "../../role/service/roleService.js";
import { loadJobOpportunity, rowFor, saveRecord } from "../../construction/service/constructionService.js";
import { releaseJobReservations } from "../../inventory/service/stockService.js";
import { acceptedProposalsFor } from "./approvalsService.js";
import { presentFeedback } from "./feedbackService.js";
import { recordSystemEvent } from "./leadWorkflowService.js";
import { assignedUserIds, customerLabel } from "./opportunityPeople.js";

const { ConstructionJob, CustomerPayment, sequelize } = db;
const httpError = (status, message) => Object.assign(new Error(message), { status });

export const CLOSE_STAGE = 9;
const ROUNDING = 1; // a dollar: invoices are split by percentage
const GST = 1.1;

/** What the office confirms by hand. */
const MANUAL_ITEMS = [
    { key: "defects", label: "No defects or complaints still open" },
    { key: "rebates", label: "STC and rebate paperwork lodged, or none applies" },
];

const num = (value) => Number(value) || 0;
const round2 = (value) => Math.round(value * 100) / 100;
const dollars = (value) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(value);

/**
 * Whether the customer has paid everything: the price they accepted (GST
 * included) plus the extras they approved on site, against what has come in,
 * with nothing left owing on any invoice.
 */
const paymentState = async (opportunity, variations) => {
    const [accepted, payments] = await Promise.all([
        acceptedProposalsFor([opportunity.id]).then((map) => map.get(opportunity.id) ?? null),
        CustomerPayment.findAll({ where: { opportunityId: opportunity.id } }),
    ]);
    const live = payments.filter((p) => p.status !== "cancelled");
    const paidOn = (p) => (p.receipts ?? []).reduce((sum, r) => sum + num(r.amount), 0);
    const received = round2(live.reduce((sum, p) => sum + paidOn(p), 0));
    const invoiced = round2(live.reduce((sum, p) => sum + num(p.amountInc), 0));
    const owing = round2(live.reduce((sum, p) => sum + Math.max(0, num(p.amountInc) - paidOn(p)), 0));
    const agreed = num(accepted?.grandTotal ?? accepted?.quoteVersion?.grandTotal) || round2(num(opportunity.acceptedValue) * GST);
    const extras = round2(variations.filter((v) => v.status === "approved").reduce((sum, v) => sum + num(v.amount), 0));
    const price = round2(agreed + extras);
    const known = agreed > 0 || live.length > 0;
    const done = known && owing <= 0.005 && received >= price - ROUNDING;
    return { done, known, price, extras, received, invoiced, owing };
};

const paymentDetail = (p, showAmounts) => {
    if (!p.known) return "No accepted price or invoice is on this job.";
    if (!showAmounts) return p.done ? "Paid in full." : "Not paid in full yet.";
    const price = `${dollars(p.price)} inc GST${p.extras ? `, with ${dollars(p.extras)} of extras` : ""}`;
    if (p.done) return `Paid in full: ${dollars(p.received)} received against ${price}.`;
    const parts = [`Price ${price}`, `received ${dollars(p.received)}`];
    if (p.owing > 0) parts.push(`${dollars(p.owing)} invoiced and unpaid`);
    const uninvoiced = round2(p.price - p.invoiced);
    if (uninvoiced > ROUNDING) parts.push(`${dollars(uninvoiced)} not invoiced yet`);
    return `${parts.join(" · ")}.`;
};

/** Where the client's feedback stands, for the checklist. */
const feedbackState = (feedback) => {
    const response = feedback?.response;
    if (!response) {
        return feedback?.sentAt
            ? { done: false, detail: `Waiting for the client. Sent to ${feedback.to}`, at: feedback.sentAt }
            : { done: false, detail: "Send the client the feedback form below, or fill it in for them." };
    }
    const by = response.source === "staff" ? `, recorded${response.by ? ` by ${response.by}` : ""}` : ", from the client";
    return { done: true, detail: response.declined ? `The client gave no feedback${by}` : `${response.rating} of 5 stars${by}`, at: response.at };
};

/** Every item of the checklist as it stands: [{ key, label, kind: "auto"|"manual", done, detail, fix?, tab?, at? }]; fix is where it gets done, tab the construction tab there.
 * `at` is the moment the detail happened: the screen dates it in the business unit's timezone. */
const checklist = async (opportunity, record, actor) => {
    const tasks = record?.tasks ?? {};
    const variations = Array.isArray(record?.variations) ? record.variations : [];
    const payment = await paymentState(opportunity, variations);
    const showAmounts = await userHasPermission(actor, "invoicing.read");
    const waiting = variations.filter((v) => v.status === "draft" || v.status === "sent");
    const handover = tasks.handover ?? {};
    const handedOver = Boolean(handover.done && handover.docsSent);
    const share = tasks.share_docs?.ccewShare;
    const ccewShared = Boolean(tasks.share_docs?.done && share && share.fileId === Number(tasks.share_docs.ccew?.id));
    const ticks = record?.closeout ?? {};
    return [
        { key: "paid", label: "Price paid in full", kind: "auto", done: payment.done, detail: paymentDetail(payment, showAmounts), fix: "invoicing" },
        {
            key: "variations",
            label: "Extra work settled with the customer",
            kind: "auto",
            done: !waiting.length,
            detail: waiting.length ? `${waiting.length} extra${waiting.length === 1 ? " is" : "s are"} still waiting to be approved or declined.` : "Nothing waiting on the customer.",
            fix: "construction",
            tab: "extras",
        },
        {
            key: "warranty_docs",
            label: "Warranty documents sent to the client",
            kind: "auto",
            done: handedOver,
            detail: handedOver ? `Handed over to ${handover.sentTo || "the client"}${handover.sentOn ? "" : "."}` : "Finish Handover to the client on the Warranty & handover tab.",
            at: handedOver ? handover.sentOn || undefined : undefined,
            fix: "construction",
            tab: "warranty",
        },
        {
            key: "serials",
            label: "Serial numbers and warranties recorded",
            kind: "auto",
            done: Boolean(tasks.serials?.done),
            detail: tasks.serials?.done ? "Recorded." : "Finish Warranty & serial numbers on the Warranty & handover tab.",
            fix: "construction",
            tab: "warranty",
        },
        {
            key: "ccew",
            label: "CCEW shared with the client",
            kind: "auto",
            done: ccewShared,
            detail: ccewShared ? `Sent to ${share.to}` : "Finish Share documents on the Warranty & handover tab.",
            at: ccewShared ? share.sentAt : undefined,
            fix: "construction",
            tab: "warranty",
        },
        { key: "feedback", label: "Customer feedback received", kind: "auto", ...feedbackState(record?.feedback) },
        ...MANUAL_ITEMS.map(({ key, label }) => ({
            key,
            label,
            kind: "manual",
            done: Boolean(ticks[key]),
            detail: ticks[key]
                ? `Confirmed${ticks[key].by ? ` by ${ticks[key].by}` : ""}`
                : key === "defects" && record?.feedback?.response?.issues
                  ? "The client says something is still not right — see their feedback below."
                  : "Tick once checked.",
            at: ticks[key]?.at,
        })),
    ];
};

const present = async (opportunity, record, actor) => {
    const items = await checklist(opportunity, record, actor);
    return {
        opportunityId: opportunity.id,
        stage: opportunity.stage,
        lifecycle: opportunity.lifecycle,
        closedAt: opportunity.closedAt ?? null,
        items,
        feedback: presentFeedback(record?.feedback),
        ready: opportunity.stage === CLOSE_STAGE && opportunity.lifecycle === "Active" && items.every((i) => i.done),
    };
};

const recordOf = async (opportunityId) => (await ConstructionJob.findOne({ where: { opportunityId }, attributes: ["record"] }))?.record ?? {};

const assertOpen = (opportunity) => {
    if (opportunity.stage !== CLOSE_STAGE) throw httpError(409, "This job is not at the Close stage");
    if (opportunity.lifecycle !== "Active") throw httpError(409, `This job is already ${opportunity.lifecycle.toLowerCase()}`);
};

export const getCloseout = async (id, actor) => {
    const opportunity = await loadJobOpportunity(parseId(id, "opportunity id"), actor);
    return present(opportunity, await recordOf(opportunity.id), actor);
};

/** { key, done } → one of the hand-ticked items, ticked or unticked. */
export const setCloseoutItem = async (id, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(parseId(id, "opportunity id"), actor);
    assertOpen(opportunity);
    const item = MANUAL_ITEMS.find((i) => i.key === body.key);
    if (!item) throw httpError(400, "That item is not ticked by hand");
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const closeout = { ...(current.record.closeout ?? {}) };
        if (body.done === true) closeout[item.key] = { by: actor?.name ?? "", at: new Date().toISOString() };
        else delete closeout[item.key];
        await saveRecord(current, { ...current.record, closeout }, actor, transaction);
        return current;
    });
    return present(opportunity, row.record, actor);
};

/** Every item done → the job is finished: Closed, and nothing is held for it any more. */
export const finishJob = async (id, actor, ctx) => {
    const opportunity = await loadJobOpportunity(parseId(id, "opportunity id"), actor);
    assertOpen(opportunity);
    const items = await checklist(opportunity, await recordOf(opportunity.id), actor);
    const open = items.filter((i) => !i.done);
    if (open.length) throw httpError(409, `Finish the checklist first: ${open.map((i) => i.label).join(", ")}`);
    // Only an active job is closed, so two people pressing Finish close it once.
    const [changed] = await db.Opportunity.update({ lifecycle: "Closed", closedAt: new Date(), closureChecklistComplete: true }, { where: { id: opportunity.id, lifecycle: "Active" } });
    if (!changed) throw httpError(409, "This job was already closed");
    await opportunity.reload();

    await recordSystemEvent(opportunity, "Job finished: every close-out item is done", actor);
    await recordActivity({ actor, ctx, businessUnitId: opportunity.businessUnitId, entityType: "lead", entityId: opportunity.id, entityLabel: opportunity.number, action: "lifecycle_closed" });
    await notify({
        event: "lifecycle.changed",
        title: `${opportunity.number} marked closed`,
        body: `${customerLabel(opportunity)} — the job is finished${actor?.name ? `, closed by ${actor.name}` : ""}.`,
        userIds: assignedUserIds(opportunity),
        opportunity,
        actor,
    });
    await releaseJobReservations(opportunity.id).catch((err) => logger.error(`Releasing stock for closed job ${opportunity.number}: ${describeError(err)}`));
    return present(opportunity, await recordOf(opportunity.id), actor);
};
