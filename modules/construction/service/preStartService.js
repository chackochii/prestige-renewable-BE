// The pre-start pack: job details, BOQ, tools checklist and SWMS - approved one
// by one by the coordinator (each task marked done), then sent to the crew on
// WhatsApp as a link. The crew open the link (no sign-in) and approve each part
// themselves; when all four are approved the pack is submitted and the sender is
// told. The link is a signed token (<job id>.<mac>): a new send cancels the old
// link, and it stops working 60 days after it was sent.
import crypto from "node:crypto";
import db from "../../../models/index.js";
import { notify } from "../../notification/service/notificationService.js";
import { getDocumentFile } from "../../opportunity/service/leadAttachmentService.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { EMPTY_RECORD, PRESTART_PARTS, loadJobOpportunity, present, rowFor, saveRecord } from "./constructionService.js";

const { ConstructionJob, Opportunity, ProcurementJob, BusinessUnit, sequelize } = db;

const LINK_DAYS = 60;
const PART_LABELS = { job_details: "Job details", boq_signoff: "BOQ sign-off", tools: "Tools checklist", swms: "SWMS sign-off" };
// What the tools checklist asks for (the keys the task ticks are saved under).
const TOOL_ITEMS = [
    { key: "drill", label: "Drills, bits and impact driver" },
    { key: "ladders", label: "Ladders and roof access gear" },
    { key: "harness", label: "Harnesses and edge protection" },
    { key: "meter", label: "Multimeter and insulation tester" },
    { key: "crimp", label: "MC4 crimpers and cable cutters" },
    { key: "ppe", label: "PPE for every crew member" },
];

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });
const notFoundLink = () => httpError(404, "This pre-start link is not valid. Please ask the office to send it again.");

const mac = (opportunityId, salt) => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET env var is not set");
    return crypto.createHmac("sha256", process.env.JWT_SECRET).update(`prestart-link:${opportunityId}:${salt}`).digest("base64url").slice(0, 32);
};
const tokenFor = (opportunityId, pack) => `${opportunityId}.${mac(opportunityId, pack.linkSalt)}`;

/** The job and its construction row a link opens, or null for a bad, cancelled or expired one. */
const fromToken = async (token) => {
    const [idPart, given] = String(token || "").split(".");
    const id = Number(idPart);
    if (!Number.isInteger(id) || id <= 0 || !given) return null;
    const row = await ConstructionJob.findOne({ where: { opportunityId: id } });
    const pack = row?.record?.tasks?.prestart_pack;
    if (!pack?.linkSalt || !pack.sentAt) return null;
    const expected = Buffer.from(mac(id, pack.linkSalt));
    const got = Buffer.from(given);
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
    if (Date.now() - new Date(pack.sentAt).getTime() > LINK_DAYS * 86400000) return null;
    const opportunity = await Opportunity.findByPk(id);
    return opportunity ? { row, opportunity, pack } : null;
};

const phoneOk = (v) => /^\+?[\d\s()-]+$/.test(v) && v.replace(/\D/g, "").length >= 8 && v.replace(/\D/g, "").length <= 15;

/**
 * { crewId?, crewName, phone } → the pack sent: every one of the four parts must be approved first.
 * A new link is made (the last one stops working) and the crew's earlier approvals are cleared.
 * Returns the job's construction record and linkToken, for the WhatsApp message.
 */
export const sendPreStart = async (opportunityId, body = {}, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const crewName = String(body.crewName ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    const phone = String(body.phone ?? "").trim().slice(0, 40);
    if (!phone || !phoneOk(phone)) throw httpError(400, "Enter the crew's WhatsApp number", [{ field: "phone", message: "Digits only (8 to 15), with an optional + at the start." }]);
    let pack;
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        const open = PRESTART_PARTS.filter((k) => !record.tasks[k]?.done);
        if (open.length) throw httpError(409, `Approve every part before sending: still to approve - ${open.map((k) => PART_LABELS[k]).join(", ")}`);
        pack = {
            crewId: Number(body.crewId) || undefined,
            crewName,
            phone,
            sentAt: new Date().toISOString(),
            sentBy: actor?.name ?? "",
            sentById: actor?.id ?? null,
            linkSalt: crypto.randomBytes(12).toString("hex"),
            crew: { parts: {} },
        };
        record.tasks.prestart_pack = pack;
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    await recordSystemEvent(opportunity, `Pre-start pack sent to ${crewName || "the crew"} on WhatsApp`, actor).catch(() => {});
    return { ...(await present(row, opportunity)), linkToken: tokenFor(opportunity.id, pack) };
};

/** The link of a pack already sent, to open WhatsApp again without making a new one. */
export const preStartLink = async (opportunityId, actor) => {
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const row = await ConstructionJob.findOne({ where: { opportunityId: opportunity.id } });
    const pack = row?.record?.tasks?.prestart_pack;
    if (!pack?.linkSalt) throw httpError(409, "The pre-start pack has not been sent yet");
    return { ...(await present(row, opportunity)), linkToken: tokenFor(opportunity.id, pack) };
};

const customerOf = (o) => o.customerTradingName || o.customerLegalName || "";

/** What the crew see at their link: the four parts as they were approved, and what has been approved by them so far. */
export const getPublicPreStart = async (token) => {
    const found = await fromToken(token);
    if (!found) throw notFoundLink();
    const { row, opportunity, pack } = found;
    const tasks = row.record.tasks ?? {};
    const unit = await BusinessUnit.findByPk(opportunity.businessUnitId);
    const proc = await ProcurementJob.findOne({ where: { opportunityId: opportunity.id } });
    const boq = (Array.isArray(proc?.boq) ? proc.boq : []).map((l) => ({ item: l.item, brand: l.brand ?? null, quantity: l.siteQty, unit: l.unit ?? null }));
    const ticked = tasks.tools?.checked ?? {};
    const parts = pack.crew?.parts ?? {};
    return {
        number: opportunity.number,
        state: pack.submittedAt ? "submitted" : "open",
        submittedAt: pack.submittedAt ?? null,
        sentAt: pack.sentAt,
        sentBy: pack.sentBy || null,
        crewName: pack.crewName || null,
        customer: customerOf(opportunity),
        site: [opportunity.siteLine1, [opportunity.siteSuburb, opportunity.siteState, opportunity.sitePostcode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
        system: opportunity.systemSummary ?? null,
        installWindow: row.record.installWindowStart ? { start: row.record.installWindowStart, end: row.record.installWindowEnd || row.record.installWindowStart } : null,
        parts: {
            job_details: { label: PART_LABELS.job_details, notes: tasks.job_details?.notes ?? "", approvedBy: tasks.job_details?.doneBy ?? null },
            boq_signoff: { label: PART_LABELS.boq_signoff, lines: boq, signedBy: tasks.boq_signoff?.signedBy ?? null, signedOn: tasks.boq_signoff?.signedOn ?? null, approvedBy: tasks.boq_signoff?.doneBy ?? null },
            tools: { label: PART_LABELS.tools, items: TOOL_ITEMS.map((i) => ({ label: i.label, ticked: Boolean(ticked[i.key]) })), approvedBy: tasks.tools?.doneBy ?? null },
            swms: {
                label: PART_LABELS.swms,
                hazards: Boolean(tasks.swms?.hazards),
                read: Boolean(tasks.swms?.read),
                signedBy: tasks.swms?.signedBy ?? null,
                signedOn: tasks.swms?.signedOn ?? null,
                file: tasks.swms?.file ? { name: tasks.swms.file.name } : null,
                approvedBy: tasks.swms?.doneBy ?? null,
            },
        },
        approvals: Object.fromEntries(PRESTART_PARTS.filter((k) => parts[k]).map((k) => [k, { by: parts[k].by, at: parts[k].at }])),
        business: { name: unit?.name ?? null, legalName: unit?.legalName ?? null, brand: unit?.brand ?? null },
    };
};

/** { part, name } → the crew's approval of one part. A part is approved once; with all four the pack is submitted. */
export const approvePreStartPart = async (token, body = {}) => {
    const found = await fromToken(token);
    if (!found) throw notFoundLink();
    const part = String(body.part ?? "");
    const name = String(body.name ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!PRESTART_PARTS.includes(part)) throw httpError(400, "That is not a part of the pack");
    if (!name) throw httpError(400, "Please enter your name", [{ field: "name", message: "Enter your name." }]);
    let submitted = false;
    const { opportunity, pack } = found;
    await sequelize.transaction(async (transaction) => {
        const current = await ConstructionJob.findOne({ where: { opportunityId: opportunity.id }, transaction, lock: transaction.LOCK.UPDATE });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        const live = record.tasks.prestart_pack;
        if (!live || live.linkSalt !== pack.linkSalt) throw notFoundLink(); // sent again since
        if (!record.tasks[part]?.done) throw httpError(409, `${PART_LABELS[part]} has been taken back by the office - please wait for the new version`);
        if (live.crew?.parts?.[part]) throw httpError(409, `${PART_LABELS[part]} is already approved`);
        const parts = { ...(live.crew?.parts ?? {}), [part]: { by: name, at: new Date().toISOString() } };
        submitted = PRESTART_PARTS.every((k) => parts[k]);
        record.tasks.prestart_pack = { ...live, crew: { ...live.crew, parts }, submittedAt: submitted ? new Date().toISOString() : undefined };
        await saveRecord(current, record, null, transaction);
    });
    const ids = [pack.sentById].filter(Boolean);
    const label = `${PART_LABELS[part]} approved by ${name}`;
    await recordSystemEvent(opportunity, `Pre-start: ${label}${submitted ? " - the crew have approved the whole pack" : ""}`, null).catch(() => {});
    if (ids.length)
        await notify({
            event: "construction.prestart.crew_approved",
            title: submitted ? `${opportunity.number}: the crew approved the whole pre-start pack` : `${opportunity.number}: ${label}`,
            body: submitted ? `${name} approved the last part. The job is ready to start.` : `${PART_LABELS[part]} was approved from the crew's form.`,
            userIds: ids,
            businessUnitId: opportunity.businessUnitId,
            opportunity,
            dedupeKey: `prestart:${opportunity.id}:${part}:${pack.sentAt}`,
        }).catch(() => {});
    return getPublicPreStart(token);
};

/** The signed SWMS the office uploaded, for the crew to open from their link. */
export const getPublicPreStartFile = async (token) => {
    const found = await fromToken(token);
    if (!found) throw notFoundLink();
    const file = found.row.record.tasks?.swms?.file;
    if (!file?.id) throw httpError(404, "There is no signed SWMS to open");
    return getDocumentFile(found.opportunity.id, file.id);
};
