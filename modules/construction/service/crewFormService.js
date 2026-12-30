// Crew forms: a tab's work sent to the crew as a link (WhatsApp or email), which
// they open with no sign-in, fill in from their phone and submit back. Three
// tabs have one:
//   onsite   - installation, labelling, commissioning, site clean-up: dates,
//              notes, ticks and 10 to 20 photos each (the Green Deal photo
//              check stays with the office; once it is complete those photos
//              can't be changed - photoRules.js)
//   extras   - the extra materials used (each becomes a variation, priced by the
//              office), their photos, and the bills
//   warranty - serial numbers and warranty years of what was installed, and the
//              handover to the client
//
// What the crew enter goes straight onto the same tasks the office sees
// (record.tasks.installation, .serials, record.variations ...), so the office
// watches the work arrive and then marks each task complete itself. The send is
// recorded under record.tasks.crew_form_<tab>: who it went to, by which channel,
// the number or address used, and a log of every send.
//
// The link is a signed token (<job id>.<tab>.<mac>). Sending again to the same
// number and address keeps the link; a different number or address makes a new
// one and the old one stops working. It also stops 60 days after it was sent.
import crypto from "node:crypto";
import db from "../../../models/index.js";
import { notify } from "../../notification/service/notificationService.js";
import { addAttachment, getDocumentFile, removeDocument, extensionOf } from "../../opportunity/service/leadAttachmentService.js";
import { recordSystemEvent } from "../../opportunity/service/leadWorkflowService.js";
import { EMPTY_RECORD, loadJobOpportunity, present, rowFor, saveRecord } from "./constructionService.js";
import { MAX_PHOTOS_PER_TASK, MIN_PHOTOS_PER_TASK, PHOTO_TASK_KEYS, lockedMessage } from "../photoRules.js";

const { ConstructionJob, Opportunity, ProcurementJob, BusinessUnit, Crew, sequelize } = db;

const LINK_DAYS = 60;
const MAX_LOG = 20;
const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "gif", "webp", "heic", "bmp"]);

const LABELLING_ITEMS = [
    { key: "isolators", label: "AC and DC isolators labelled" },
    { key: "board", label: "Switchboard labelled, including the solar supply main switch" },
    { key: "cables", label: "DC cabling labelled" },
    { key: "inverter", label: "Inverter and meter labelled" },
    { key: "shutdown", label: "Rapid shutdown / warning signage fitted" },
];
const COMMISSIONING_ITEMS = [
    { key: "testing", label: "Electrical tests recorded (insulation, polarity, earth)" },
    { key: "grid", label: "Inverter energised and grid settings confirmed" },
    { key: "monitoring", label: "Monitoring online and reporting" },
    { key: "walkthrough", label: "Customer walkthrough done and handover pack given" },
];
const CLEANUP_ITEMS = [
    { key: "waste", label: "Packaging and offcuts removed" },
    { key: "swept", label: "Roof, gutters and driveway swept" },
    { key: "access", label: "Gates, doors and switchboard left as found" },
    { key: "customer", label: "Customer happy with the site" },
];

const MAX_BILLS = 20;
const MAX_CREW_EXTRAS = 30;
const MAX_SERIAL_ROWS = 60;
const BILL_EXTENSIONS = new Set(["pdf", "jpg", "jpeg", "png", "gif", "webp", "heic", "bmp"]);
const TASK_PHOTOS = { min: MIN_PHOTOS_PER_TASK, max: MAX_PHOTOS_PER_TASK }; // at least 10, up to 20

// The forms the crew can be sent, by construction tab. A section is one task of the tab.
export const CREW_FORMS = {
    onsite: {
        title: "Install & commission",
        taskKey: "crew_form_onsite",
        sections: [
            { key: "installation", label: "Installation", description: "Record when the install started and finished.", dates: true, photos: TASK_PHOTOS },
            { key: "labelling", label: "Labelling", description: "Labels and signage the installation standard calls for.", items: LABELLING_ITEMS, photos: TASK_PHOTOS },
            { key: "commissioning", label: "Commissioning", description: "Test, energise and hand over.", items: COMMISSIONING_ITEMS, photos: TASK_PHOTOS },
            { key: "cleanup", label: "Site clean-up", description: "Leave the site as you found it.", items: CLEANUP_ITEMS, photos: TASK_PHOTOS },
        ],
    },
    extras: {
        title: "Extra materials",
        taskKey: "crew_form_extras",
        sections: [
            {
                key: "extra_materials",
                label: "Extra materials",
                description: "Anything used beyond the accepted quote. List what you used, add photos of it and upload the bills. The office prices each one for the customer.",
                extras: true,
                photos: { min: 1, max: MAX_PHOTOS_PER_TASK },
                bills: { min: 1, max: MAX_BILLS },
            },
        ],
    },
    warranty: {
        title: "Warranty & handover",
        taskKey: "crew_form_warranty",
        sections: [
            { key: "serials", label: "Warranty & serial numbers", description: "The serial number and warranty period of each installed product (panels, inverter, battery).", serials: true },
            { key: "handover", label: "Handover to the client", description: "Give the customer their warranty certificates and documents (manuals, test results, monitoring login).", handover: true },
        ],
    },
};

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });
const notFoundLink = () => httpError(404, "This form link is not valid. Please ask the office to send it again.");
const formOf = (tab) => {
    const config = CREW_FORMS[tab];
    if (!config) throw httpError(404, "That tab has no form for the crew");
    return config;
};

const mac = (opportunityId, tab, salt) => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET env var is not set");
    return crypto.createHmac("sha256", process.env.JWT_SECRET).update(`crewform-link:${opportunityId}:${tab}:${salt}`).digest("base64url").slice(0, 32);
};
const tokenFor = (opportunityId, tab, form) => `${opportunityId}.${tab}.${mac(opportunityId, tab, form.linkSalt)}`;

/** The job, its row and the sent form a link opens, or null for a bad, replaced or expired one. */
const fromToken = async (token) => {
    const [idPart, tab, given] = String(token || "").split(".");
    const id = Number(idPart);
    const config = CREW_FORMS[tab];
    if (!config || !Number.isInteger(id) || id <= 0 || !given) return null;
    const row = await ConstructionJob.findOne({ where: { opportunityId: id } });
    const form = row?.record?.tasks?.[config.taskKey];
    if (!form?.linkSalt || !form.sentAt) return null;
    const expected = Buffer.from(mac(id, tab, form.linkSalt));
    const got = Buffer.from(given);
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
    if (Date.now() - new Date(form.sentAt).getTime() > LINK_DAYS * 86400000) return null;
    const opportunity = await Opportunity.findByPk(id);
    return opportunity ? { row, opportunity, form, config, tab } : null;
};

const digits = (v) => String(v ?? "").replace(/\D/g, "");
const phoneOk = (v) => /^\+?[\d\s()-]+$/.test(v) && digits(v).length >= 8 && digits(v).length <= 15;
const emailOk = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const dayOk = (v) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const day = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === v;
};

const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** What a section short of photos is asked for (the crew form page words it the same way). */
const photoNeed = (rule, missing) => {
    if (rule.min === rule.max) return `Add ${plural(missing, "more photo")} (${rule.min} needed).`;
    if (rule.min === 1) return "Add at least 1 photo.";
    return `Add ${plural(missing, "more photo")} (at least ${rule.min} needed).`;
};

// ---- what each section still needs (the same rules the office's Mark complete uses) ----

const problemsOf = (section, task = {}, record = {}) => {
    const problems = [];
    if (section.dates) {
        if (!task.startedOn) problems.push("Enter the day the install started.");
        else if (!task.finishedOn) problems.push("Enter the day the install finished.");
        else if (task.finishedOn < task.startedOn) problems.push("It finished before it started.");
    }
    if (section.items && !section.items.every((i) => task.checked?.[i.key])) problems.push("Tick every item.");
    // Extra materials: either none were needed, or the extras, a photo and a bill.
    const noExtras = Boolean(section.extras && task.none);
    if (section.extras && !noExtras && !(record.variations ?? []).length) problems.push("List the extras used, or tick that none were needed.");
    if (section.photos && !noExtras) {
        const missing = section.photos.min - (task.photos ?? []).length;
        if (missing > 0) problems.push(photoNeed(section.photos, missing));
    }
    if (section.bills && !noExtras && (task.bills ?? []).length < section.bills.min) problems.push("Upload the bill for the extra materials.");
    if (section.serials && !task.noSerials && !(task.serials ?? []).some((r) => clean(r.serial, 120))) problems.push("Add the serial numbers, or tick that none apply.");
    if (section.handover) {
        if (!clean(task.sentTo, 200)) problems.push("Say who the warranty and documents were given to.");
        else if (!task.sentOn) problems.push("Enter the handover date.");
        else if (!task.docsSent) problems.push("Tick that the warranty and documents have been handed over.");
    }
    return problems;
};

// ---- the office: send, and the link again ----

/** The job's BOQ lines, for listing each product on the serial numbers form. */
const boqLines = async (opportunityId) => {
    const job = await ProcurementJob.findOne({ where: { opportunityId } });
    return (Array.isArray(job?.boq) ? job.boq : []).filter((l) => l?.key && l.item);
};

/** One serial row per product line of the BOQ that is not listed yet (the same rows "Fill from the job's products" makes). */
const withBoqRows = (task = {}, lines) => {
    const rows = task.serials ?? [];
    const added = lines
        .filter((l) => !rows.some((r) => r.boqKey === l.key))
        .map((l) => ({ id: `b${l.key}`, boqKey: l.key, product: [l.item, l.brand].filter(Boolean).join(" · ").slice(0, 200), serial: "", warrantyYears: "" }));
    return added.length ? { ...task, serials: [...rows, ...added] } : task;
};

/**
 * { via: "whatsapp" | "email", crewId?, crewName, phone?, email? } → the construction record plus linkToken.
 * whatsapp needs the crew's number and email their address; the one not used is kept if given.
 */
export const sendCrewForm = async (opportunityId, tab, body = {}, actor) => {
    const config = formOf(tab);
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const via = body.via;
    if (!["whatsapp", "email"].includes(via)) throw httpError(400, "Send by WhatsApp or by email");
    const crewName = clean(body.crewName, 120);
    const phone = String(body.phone ?? "").trim().slice(0, 40);
    const email = String(body.email ?? "").trim().toLowerCase().slice(0, 200);
    if (via === "whatsapp" && !phone) throw httpError(400, "Enter the crew's WhatsApp number", [{ field: "phone", message: "Enter the crew's WhatsApp number." }]);
    if (phone && !phoneOk(phone)) throw httpError(400, "That WhatsApp number does not look right", [{ field: "phone", message: "Digits only (8 to 15), with an optional + at the start." }]);
    if (via === "email" && !email) throw httpError(400, "Enter the crew's email address", [{ field: "email", message: "Enter the crew's email address." }]);
    if (email && !emailOk(email)) throw httpError(400, "That email address does not look right", [{ field: "email", message: "Enter a valid email address." }]);
    let crew = null;
    if (body.crewId !== undefined && body.crewId !== null && body.crewId !== "") {
        crew = await Crew.findOne({ where: { id: Number(body.crewId) || 0, businessUnitId: opportunity.businessUnitId } });
        if (!crew) throw httpError(400, "That crew is not in this business unit");
    }
    const lines = config.sections.some((sec) => sec.serials) ? await boqLines(opportunity.id) : [];
    let form;
    const row = await sequelize.transaction(async (transaction) => {
        const current = await rowFor(opportunity, { transaction, lock: true });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        const before = record.tasks[config.taskKey] ?? {};
        const now = new Date().toISOString();
        // The same crew number and address: the link they already have keeps working.
        const sameLink = before.linkSalt && before.sentAt && Date.now() - new Date(before.sentAt).getTime() < LINK_DAYS * 86400000 && digits(before.phone) === digits(phone) && (before.email ?? "") === email;
        form = {
            ...before,
            crewId: crew?.id,
            crewName,
            phone,
            email,
            via,
            sentAt: now,
            sentBy: actor?.name ?? "",
            sentById: actor?.id ?? null,
            linkSalt: sameLink ? before.linkSalt : crypto.randomBytes(12).toString("hex"),
            submittedAt: undefined, // sending again asks the crew to look at it again
            submittedBy: undefined,
            sends: [...(before.sends ?? []), { via, to: via === "email" ? email : phone, crewName, by: actor?.name ?? "", at: now }].slice(-MAX_LOG),
        };
        record.tasks[config.taskKey] = form;
        if (lines.length) record.tasks.serials = withBoqRows(record.tasks.serials, lines);
        await saveRecord(current, record, actor, transaction);
        return current;
    });
    const where = via === "email" ? `email (${email})` : `WhatsApp (${phone})`;
    await recordSystemEvent(opportunity, `${config.title} form sent to ${crewName || "the crew"} by ${where}`, actor).catch(() => {});
    return { ...(await present(row, opportunity)), linkToken: tokenFor(opportunity.id, tab, form) };
};

/** The link of a form already sent, to copy it or open the message again. */
export const crewFormLink = async (opportunityId, tab, actor) => {
    const config = formOf(tab);
    const opportunity = await loadJobOpportunity(opportunityId, actor);
    const row = await ConstructionJob.findOne({ where: { opportunityId: opportunity.id } });
    const form = row?.record?.tasks?.[config.taskKey];
    if (!form?.linkSalt) throw httpError(409, "This form has not been sent yet");
    return { ...(await present(row, opportunity)), linkToken: tokenFor(opportunity.id, tab, form) };
};

// ---- the crew's page ----

const photoView = (p) => ({ id: p.id, name: p.name, size: p.size, mine: p.source === "crew" && !p.valid });
const billView = (b) => ({ id: b.id, name: b.name, size: b.size, mine: b.source === "crew" });
// An extra the crew listed that the office has not priced or moved on yet: still theirs to change.
const crewExtra = (v) => v.source === "crew" && !(Number(v.amount) > 0) && (v.status ?? "draft") === "draft";

const presentPublic = async ({ row, opportunity, form, config }) => {
    const tasks = row.record.tasks ?? {};
    const unit = await BusinessUnit.findByPk(opportunity.businessUnitId);
    return {
        number: opportunity.number,
        title: config.title,
        state: form.submittedAt ? "submitted" : "open",
        submittedAt: form.submittedAt ?? null,
        submittedBy: form.submittedBy ?? null,
        sentAt: form.sentAt,
        sentBy: form.sentBy || null,
        crewName: form.crewName || null,
        customer: opportunity.customerTradingName || opportunity.customerLegalName || "",
        site: [opportunity.siteLine1, [opportunity.siteSuburb, opportunity.siteState, opportunity.sitePostcode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
        photosNeeded: MIN_PHOTOS_PER_TASK,
        sections: config.sections.map((s) => {
            const t = tasks[s.key] ?? {};
            return {
                key: s.key,
                label: s.label,
                description: s.description,
                locked: Boolean(t.done), // the office has already completed it
                photosLocked: lockedMessage(tasks, s.key) || null, // the office has finished the Green Deal photo check
                dates: s.dates ? { startedOn: t.startedOn ?? "", finishedOn: t.finishedOn ?? "", notes: t.notes ?? "" } : null,
                items: s.items ? s.items.map((i) => ({ key: i.key, label: i.label, ticked: Boolean(t.checked?.[i.key]) })) : null,
                photoRule: s.photos ?? null,
                photos: (t.photos ?? []).map(photoView),
                billRule: s.bills ?? null,
                bills: (t.bills ?? []).map(billView),
                // Extra materials: what is listed (no prices - those are the office's), and whether none were needed.
                none: s.extras ? Boolean(t.none) : null,
                extras: s.extras ? (row.record.variations ?? []).map((v) => ({ id: v.id, description: v.description, mine: crewExtra(v) })) : null,
                serials: s.serials ? (t.serials ?? []).map((r) => ({ id: r.id, product: r.product ?? "", serial: r.serial ?? "", warrantyYears: r.warrantyYears ?? "", boqKey: r.boqKey ?? null })) : null,
                noSerials: s.serials ? Boolean(t.noSerials) : null,
                handover: s.handover ? { sentTo: t.sentTo ?? "", sentOn: t.sentOn ?? "", notes: t.notes ?? "", docsSent: Boolean(t.docsSent) } : null,
                problems: problemsOf(s, t, row.record),
            };
        }),
        business: { name: unit?.name ?? null, legalName: unit?.legalName ?? null, brand: unit?.brand ?? null },
    };
};

export const getPublicCrewForm = async (token) => {
    const found = await fromToken(token);
    if (!found) throw notFoundLink();
    return presentPublic(found);
};

/** Runs before an upload is read: a link that is not valid, or a form already submitted, is refused without its body being parsed. */
export const assertTakingCrewUploads = async (token) => {
    const found = await fromToken(token);
    if (!found) throw notFoundLink();
    if (found.form.submittedAt) throw httpError(409, "This form has been submitted - no more files can be added.");
};

// Runs fn(record, form) inside a locked transaction on the form's row, after checking the link and that the form is still open.
const withOpenForm = async (found, fn) => {
    const { opportunity, config, form: seen } = found;
    let result;
    await sequelize.transaction(async (transaction) => {
        const current = await ConstructionJob.findOne({ where: { opportunityId: opportunity.id }, transaction, lock: transaction.LOCK.UPDATE });
        const record = { ...EMPTY_RECORD, ...current.record, tasks: { ...(current.record.tasks ?? {}) } };
        const form = record.tasks[config.taskKey];
        if (!form || form.linkSalt !== seen.linkSalt) throw notFoundLink(); // sent to someone else since
        if (form.submittedAt) throw httpError(409, "This form has been submitted. Thank you.");
        result = await fn(record, form);
        await saveRecord(current, record, null, transaction);
    });
    return result;
};

const sectionOf = (config, key) => {
    const section = config.sections.find((s) => s.key === key);
    if (!section) throw httpError(400, "That is not a part of this form");
    return section;
};
const openTask = (section, record) => {
    const task = record.tasks[section.key] ?? {};
    if (task.done) throw httpError(409, `${section.label} has already been completed by the office`);
    return task;
};
const IDENT = /^[\w-]{1,60}$/;

// One section's changes from the crew's page, applied to a copy of its task (and, for extras, to the record's variations).
const applyPatch = (section, task, patch, record, form) => {
    const label = section.label;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw httpError(400, `${label}: nothing to save`);
    const next = { ...task };
    if (section.dates) {
        for (const field of ["startedOn", "finishedOn"]) {
            if (patch[field] === undefined) continue;
            const v = String(patch[field] ?? "");
            if (v && !dayOk(v)) throw httpError(400, `${label}: enter a real date`);
            next[field] = v;
        }
        if (next.startedOn && next.finishedOn && next.finishedOn < next.startedOn) throw httpError(400, `${label}: it finished before it started`);
        if (patch.notes !== undefined) next.notes = String(patch.notes ?? "").slice(0, 2000);
    }
    if (section.items && patch.checked !== undefined) {
        if (!patch.checked || typeof patch.checked !== "object" || Array.isArray(patch.checked)) throw httpError(400, `${label}: ticks must be an object`);
        const checked = { ...(task.checked ?? {}) };
        for (const [item, on] of Object.entries(patch.checked)) {
            if (!section.items.some((i) => i.key === item)) throw httpError(400, `${label}: "${item}" is not on the list`);
            checked[item] = Boolean(on);
        }
        next.checked = checked;
    }
    if (section.extras) {
        if (patch.extras !== undefined) {
            if (!Array.isArray(patch.extras) || patch.extras.length > MAX_CREW_EXTRAS) throw httpError(400, `${label}: list at most ${MAX_CREW_EXTRAS} extras`);
            const current = record.variations ?? [];
            // The office's own, and any the office has priced or moved on, are not the crew's to change.
            const keep = current.filter((v) => !crewExtra(v));
            const keptIds = new Set(keep.map((v) => v.id));
            const mine = [];
            const seen = new Set();
            for (const e of patch.extras) {
                const id = String(e?.id ?? "");
                if (!/^[\w-]{1,40}$/.test(id) || seen.has(id)) throw httpError(400, `${label}: each extra needs its own id`);
                seen.add(id);
                const description = clean(e?.description, 200);
                if (!description) throw httpError(400, `${label}: describe each extra`);
                if (keptIds.has(id)) continue;
                const prev = current.find((v) => v.id === id);
                mine.push(prev ? { ...prev, description } : { id, description, amount: 0, status: "draft", source: "crew", by: form.crewName || "", at: new Date().toISOString() });
            }
            record.variations = [...keep, ...mine];
        }
        if (patch.none !== undefined) {
            if (patch.none && (record.variations ?? []).length) throw httpError(400, `${label}: take the extras off the list first`);
            next.none = Boolean(patch.none);
        }
        if ((record.variations ?? []).length) next.none = false;
    }
    if (section.serials) {
        if (patch.serials !== undefined) {
            if (!Array.isArray(patch.serials) || patch.serials.length > MAX_SERIAL_ROWS) throw httpError(400, `${label}: at most ${MAX_SERIAL_ROWS} products`);
            const seen = new Set();
            next.serials = patch.serials.map((r) => {
                const id = String(r?.id ?? "");
                if (!IDENT.test(id) || seen.has(id)) throw httpError(400, `${label}: each product needs its own id`);
                seen.add(id);
                const years = r.warrantyYears === "" || r.warrantyYears === null || r.warrantyYears === undefined ? "" : Number(r.warrantyYears);
                if (years !== "" && (!Number.isFinite(years) || years < 0 || years > 99)) throw httpError(400, `${label}: warranty years is a number from 0 to 99`);
                const row = { id, product: clean(r.product, 200), serial: clean(r.serial, 120), warrantyYears: years };
                if (r.boqKey && IDENT.test(String(r.boqKey))) row.boqKey = String(r.boqKey);
                return row;
            });
        }
        if (patch.noSerials !== undefined) {
            if (patch.noSerials && (next.serials ?? []).some((r) => clean(r.serial, 120))) throw httpError(400, `${label}: take the serial numbers out first`);
            next.noSerials = Boolean(patch.noSerials);
        }
        if ((next.serials ?? []).some((r) => clean(r.serial, 120))) next.noSerials = false;
    }
    if (section.handover) {
        if (patch.sentTo !== undefined) next.sentTo = clean(patch.sentTo, 200);
        if (patch.sentOn !== undefined) {
            const v = String(patch.sentOn ?? "");
            if (v && !dayOk(v)) throw httpError(400, `${label}: enter a real date`);
            next.sentOn = v;
        }
        if (patch.notes !== undefined) next.notes = String(patch.notes ?? "").slice(0, 2000);
        if (patch.docsSent !== undefined) next.docsSent = Boolean(patch.docsSent);
    }
    return next;
};

/** body: { sections: { [key]: { ...that section's fields } } } → { saved: true, problems: { [key]: string[] } } */
export const savePublicCrewForm = async (token, body = {}) => {
    const found = await fromToken(token);
    if (!found) throw notFoundLink();
    const input = body.sections;
    if (!input || typeof input !== "object" || Array.isArray(input) || !Object.keys(input).length) throw httpError(400, "Nothing to save");
    return withOpenForm(found, (record, form) => {
        for (const [key, patch] of Object.entries(input)) {
            const section = sectionOf(found.config, key);
            record.tasks[key] = applyPatch(section, openTask(section, record), patch, record, form);
        }
        return { saved: true, problems: Object.fromEntries(found.config.sections.map((s) => [s.key, problemsOf(s, record.tasks[s.key], record)])) };
    });
};

// Photos and bills are the two kinds of file a section can take.
const KINDS = {
    photo: { list: "photos", rule: (s) => s.photos, category: "construction_photo", extensions: IMAGE_EXTENSIONS, view: photoView, what: "photo", notOk: (name) => `${name} is not a photo (JPG, PNG, HEIC...)` },
    bill: { list: "bills", rule: (s) => s.bills, category: "extra_bill", extensions: BILL_EXTENSIONS, view: billView, what: "bill", notOk: (name) => `${name} is not a PDF or photo` },
};
const photosOnJob = (tasks) => PHOTO_TASK_KEYS.flatMap((k) => tasks[k]?.photos ?? []);
const filesOnForm = (config, tasks, kind) => config.sections.flatMap((s) => tasks[s.key]?.[KINDS[kind].list] ?? []);
const dupe = (kind, list, tasks, file) => (kind === "photo" ? photosOnJob(tasks) : list).some((p) => p.name === file.originalname && p.size === file.size);

/** One photo or bill from the crew's phone into a section → { file, files } (the section's list now). */
export const uploadPublicCrewFile = async (token, file, sectionKey, kindName = "photo") => {
    const kind = KINDS[kindName];
    if (!kind) throw httpError(400, "Upload a photo or a bill");
    const found = await fromToken(token);
    if (!found) throw notFoundLink();
    if (found.form.submittedAt) throw httpError(409, "This form has been submitted - no more files can be added.");
    if (!file) throw httpError(400, 'Attach a file in the "file" field');
    const section = sectionOf(found.config, String(sectionKey ?? ""));
    const rule = kind.rule(section);
    if (!rule) throw httpError(400, `${section.label} does not take ${kind.what}s`);
    if (!kind.extensions.has(extensionOf(file.originalname)) || (kindName === "photo" && file.mimetype && !/^image\//.test(file.mimetype) && file.mimetype !== "application/octet-stream"))
        throw httpError(400, kind.notOk(file.originalname));
    const tasks = found.row.record.tasks ?? {};
    const check = (task) => {
        if (task.done) throw httpError(409, `${section.label} has already been completed by the office`);
        if (kindName === "photo" && lockedMessage(tasks, section.key)) throw httpError(409, lockedMessage(tasks, section.key));
        if (section.extras && task.none) throw httpError(409, "You said no extra materials were needed - untick that first");
        const list = task[kind.list] ?? [];
        if (list.length >= rule.max) throw httpError(409, `${section.label} already has ${rule.max} ${kind.what}s - that is all it takes`);
        if (dupe(kindName, list, tasks, file)) throw httpError(409, `${file.originalname} is already on this job`);
    };
    check(tasks[section.key] ?? {}); // before the file is stored, so a refused one leaves nothing behind

    const saved = await addAttachment(found.opportunity.id, file, kind.category, null);
    try {
        return await withOpenForm(found, (record, form) => {
            const task = openTask(section, record);
            if (kindName === "photo" && lockedMessage(record.tasks, section.key)) throw httpError(409, lockedMessage(record.tasks, section.key));
            if (section.extras && task.none) throw httpError(409, "You said no extra materials were needed - untick that first");
            const list = task[kind.list] ?? [];
            if (list.length >= rule.max) throw httpError(409, `${section.label} already has ${rule.max} ${kind.what}s - that is all it takes`);
            if (dupe(kindName, list, record.tasks, file)) throw httpError(409, `${file.originalname} is already on this job`);
            const entry = { id: saved.id, name: String(file.originalname).slice(0, 255), size: file.size, ...(kindName === "photo" ? { valid: false } : {}), source: "crew", by: form.crewName || "", at: new Date().toISOString() };
            record.tasks[section.key] = { ...task, [kind.list]: [...list, entry] };
            return { file: kind.view(entry), files: record.tasks[section.key][kind.list].map(kind.view) };
        });
    } catch (err) {
        await removeDocument(found.opportunity.id, saved.id).catch(() => {}); // nothing points at it
        throw err;
    }
};

/** The crew taking back a photo or bill they uploaded (not one the office added or approved) → { files } of its section. */
export const removePublicCrewFile = async (token, fileId, kindName = "photo") => {
    const kind = KINDS[kindName];
    if (!kind) throw httpError(400, "Remove a photo or a bill");
    const found = await fromToken(token);
    if (!found) throw notFoundLink();
    const id = Number(fileId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(404, `${kind.what[0].toUpperCase()}${kind.what.slice(1)} not found`);
    const result = await withOpenForm(found, (record) => {
        const section = found.config.sections.find((s) => (record.tasks[s.key]?.[kind.list] ?? []).some((p) => p.id === id));
        if (!section) throw httpError(404, `${kind.what[0].toUpperCase()}${kind.what.slice(1)} not found`);
        const task = openTask(section, record);
        if (kindName === "photo" && lockedMessage(record.tasks, section.key)) throw httpError(409, lockedMessage(record.tasks, section.key));
        const entry = task[kind.list].find((p) => p.id === id);
        if (entry.source !== "crew" || entry.valid) throw httpError(409, `The office has already taken this ${kind.what} - ask them to remove it`);
        record.tasks[section.key] = { ...task, [kind.list]: task[kind.list].filter((p) => p.id !== id) };
        return { files: record.tasks[section.key][kind.list].map(kind.view) };
    });
    await removeDocument(found.opportunity.id, id).catch(() => {});
    return result;
};

/** A photo on this form, for the crew's page to show: { doc, file }. */
export const getPublicCrewPhoto = async (token, photoId) => {
    const found = await fromToken(token);
    if (!found) throw notFoundLink();
    const id = Number(photoId);
    if (!filesOnForm(found.config, found.row.record.tasks ?? {}, "photo").some((p) => p.id === id)) throw httpError(404, "Photo not found");
    return getDocumentFile(found.opportunity.id, id);
};

/** { name } → the form, submitted: every section must be complete. */
export const submitPublicCrewForm = async (token, body = {}) => {
    const found = await fromToken(token);
    if (!found) throw notFoundLink();
    const name = clean(body.name, 120);
    if (!name) throw httpError(400, "Please enter your name", [{ field: "name", message: "Enter your name." }]);
    await withOpenForm(found, (record, form) => {
        const errors = found.config.sections.flatMap((s) => (record.tasks[s.key]?.done ? [] : problemsOf(s, record.tasks[s.key], record).map((message) => ({ field: s.key, message: `${s.label}: ${message}` }))));
        if (errors.length) throw httpError(409, errors[0].message, errors);
        record.tasks[found.config.taskKey] = { ...form, submittedAt: new Date().toISOString(), submittedBy: name };
    });
    const { opportunity, config, form } = found;
    await recordSystemEvent(opportunity, `${config.title}: the crew submitted their form (${name})`, null).catch(() => {});
    if (form.sentById)
        await notify({
            event: "construction.crewform.submitted",
            title: `${opportunity.number}: the crew submitted ${config.title.toLowerCase()}`,
            body: `${name} filled in the form. Check it, then mark each task complete.`,
            userIds: [form.sentById],
            businessUnitId: opportunity.businessUnitId,
            opportunity,
            dedupeKey: `crewform:${opportunity.id}:${found.tab}:${form.sentAt}`,
        }).catch(() => {});
    return getPublicCrewForm(token);
};
