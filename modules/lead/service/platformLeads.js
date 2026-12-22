// What each platform's lead object looks like, translated into the one shape
// inboundLeadService.ingestLead takes:
//
//   { externalLeadId, fields: [{ key, label, value }], attribution: { campaignId, …, formName },
//     raw, receivedAt, isTest }
//
// Meta (Lead Ads) — a lead object from the Graph API (metaGraph.fetchLead or a
// form's /leads listing): answers in field_data [{ name, values }], ids and,
// with ads_read on the token, the campaign/adset/ad names.
//
// Google Ads (lead form assets) — the webhook body itself: answers in
// user_column_data [{ column_id, column_name, string_value }], ids only
// (campaign_id, adgroup_id, creative_id, form_id); the names are not sent.
//
// ServiceM8 (online booking form) — an inbox message (serviceM8Api): the
// sender's name and email, and the form's answers as text. Once the message
// has become a job, the job's contact and address are read as well — the
// inbox message itself carries no phone or address field.
import { fetchForm } from "./metaGraph.js";
import { getJob, isServiceM8Uuid, jobCardUrl, listJobContacts } from "./serviceM8Api.js";
import { multiLine, oneLine } from "../../../utils/text.js";

const text = (value) => (value === undefined || value === null ? null : String(value));

// A Meta question key reads "what_is_your_roof_type?"; the reviewer sees "What is your roof type?".
const prettyLabel = (key) => {
    const words = String(key ?? "").replace(/_+/g, " ").trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Answer";
};

/** Meta lead object → ingest input. `formName` is looked up by the caller (metaFormName) when it can be. */
export const metaLeadInput = (lead, { formName = null, webhook = null } = {}) => ({
    externalLeadId: text(lead.id),
    fields: (Array.isArray(lead.field_data) ? lead.field_data : []).map((field) => ({
        key: field.name,
        label: prettyLabel(field.name),
        value: field.values,
    })),
    attribution: {
        campaignId: text(lead.campaign_id),
        campaignName: text(lead.campaign_name),
        adGroupId: text(lead.adset_id),
        adGroupName: text(lead.adset_name),
        adId: text(lead.ad_id),
        adName: text(lead.ad_name),
        formId: text(lead.form_id ?? webhook?.form_id),
        formName: text(formName),
    },
    raw: webhook ? { lead, webhook } : { lead },
    receivedAt: lead.created_time ? new Date(lead.created_time) : null,
    isTest: false,
});

/** A Meta webhook change whose lead could not be fetched: a stub, to be refreshed. */
export const metaStubInput = (change, { fetchError }) => ({
    externalLeadId: text(change.leadgen_id),
    fields: [],
    attribution: {
        campaignId: text(change.campaign_id),
        adGroupId: text(change.adgroup_id),
        adId: text(change.ad_id),
        formId: text(change.form_id),
    },
    raw: { webhook: change },
    receivedAt: change.created_time ? new Date(Number(change.created_time) * 1000) : null,
    isTest: false,
    fetchError,
});

/** Google Ads lead form webhook body → ingest input. The key is not kept with the lead. */
// eslint-disable-next-line no-unused-vars
export const googleLeadInput = ({ google_key, ...body }) => ({
    externalLeadId: text(body.lead_id),
    fields: (Array.isArray(body.user_column_data) ? body.user_column_data : []).map((column) => ({
        // Standard questions carry an id such as FULL_NAME; custom ones carry a
        // number, so their name is the only key the mapping can use.
        key: /^[A-Z_]+$/.test(String(column.column_id ?? "")) ? column.column_id : column.column_name,
        label: column.column_name ?? column.column_id,
        value: column.string_value ?? column.column_value?.string_value ?? null,
    })),
    attribution: {
        campaignId: text(body.campaign_id),
        adGroupId: text(body.adgroup_id),
        adId: text(body.creative_id),
        formId: text(body.form_id),
    },
    raw: body,
    receivedAt: body.lead_submit_time && !Number.isNaN(Date.parse(body.lead_submit_time)) ? new Date(body.lead_submit_time) : null,
    isTest: body.is_test === true,
});

// "PHONE_NUMBER" → "Phone number".
const enumLabel = (value) => prettyLabel(String(value ?? "").toLowerCase());
const resourceId = (resourceName) => {
    const last = String(resourceName ?? "").split("/").pop();
    return last ? last.split("~").pop() || null : null;
};

/**
 * One row of the Google Ads API's lead_form_submission_data (pulled by the
 * poll, googleAdsApi.search) → ingest input. The standard questions carry an
 * enum (FULL_NAME, EMAIL, PHONE_NUMBER, POSTAL_CODE, …) — the same ids the
 * webhook sends as column_id, so a connection's fieldMap reads both alike.
 * `campaignNames` (id → name) comes from the account's campaign list.
 */
export const googleApiLeadInput = (row, { campaignNames = new Map() } = {}) => {
    const data = row?.leadFormSubmissionData ?? {};
    const campaignId = resourceId(data.campaign);
    const submitted = Date.parse(String(data.submissionDateTime ?? "").replace(" ", "T"));
    return {
        externalLeadId: text(data.id),
        fields: [
            ...(Array.isArray(data.leadFormSubmissionFields) ? data.leadFormSubmissionFields : []).map((field) => ({
                key: field.fieldType,
                label: enumLabel(field.fieldType),
                value: field.fieldValue ?? null,
            })),
            ...(Array.isArray(data.customLeadFormSubmissionFields) ? data.customLeadFormSubmissionFields : []).map((field) => ({
                key: field.questionText,
                label: field.questionText,
                value: field.fieldValue ?? null,
            })),
        ],
        attribution: {
            campaignId,
            campaignName: campaignId ? campaignNames.get(campaignId) ?? null : null,
            adGroupId: resourceId(data.adGroup),
            adId: resourceId(data.adGroupAd),
            formId: resourceId(data.asset),
        },
        raw: { submission: data },
        receivedAt: Number.isNaN(submitted) ? null : new Date(submitted),
        isTest: false,
    };
};

// ---- ServiceM8 -------------------------------------------------------------

// The booking form's own contact questions, by their label as it reads on the
// form, onto the keys leadNormalizer knows. Every other question is kept as
// "Question: answer" in the lead's message.
const SERVICEM8_CONTACT_LABELS = {
    firstlastname: "name",
    name: "name",
    fullname: "name",
    contactname: "name",
    emailaddress: "email",
    email: "email",
    contactphonenumber: "phone",
    phonenumber: "phone",
    phone: "phone",
    mobile: "phone",
    jobaddress: "address",
    address: "address",
    businesscompanyname: "company",
    businesscompanynameoptional: "company",
    companyname: "company",
};

const AU_STATE_CODES = "NSW|ACT|VIC|QLD|SA|WA|TAS|NT";
const AU_TAIL = new RegExp(`^(.*?)[\\s,]*\\b(${AU_STATE_CODES})\\b[\\s,]*(\\d{4})$`, "i");

/**
 * "12 Smith St, Parramatta NSW 2150, Australia" → { street, suburb, state, postcode }.
 * Without a recognisable "STATE 1234" ending the whole text is the street.
 */
export const splitAuAddress = (value) => {
    const address = oneLine(value, 300).replace(/[\s,]*Australia$/i, "");
    if (!address) return null;
    const tail = AU_TAIL.exec(address);
    if (!tail) return { street: address, suburb: "", state: "", postcode: "" };
    const head = tail[1].replace(/[\s,]+$/, "");
    const comma = head.lastIndexOf(",");
    return {
        street: comma >= 0 ? head.slice(0, comma).trim() : head,
        suburb: comma >= 0 ? head.slice(comma + 1).trim() : "",
        state: tail[2].toUpperCase(),
        postcode: tail[3],
    };
};

/** The message as text: message_text, or message_html with the markup taken out. */
const messageBody = (message) => {
    if (String(message?.message_text ?? "").trim()) return multiLine(message.message_text, 20000);
    const html = String(message?.message_html ?? "");
    if (!html.trim()) return "";
    return multiLine(
        html
            .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
            .replace(/<\s*br\s*\/?>/gi, "\n")
            .replace(/<\s*\/\s*(p|div|tr|li|h[1-6])\s*>/gi, "\n")
            .replace(/<[^>]+>/g, "")
            .replace(/&nbsp;/gi, " ")
            .replace(/&lt;/gi, "<")
            .replace(/&gt;/gi, ">")
            .replace(/&quot;/gi, '"')
            .replace(/&#0*39;/g, "'")
            .replace(/&amp;/gi, "&")
            .replace(/[ \t]+\n/g, "\n")
            .replace(/\n{3,}/g, "\n\n"),
        20000
    );
};

const decodeEntities = (value) =>
    String(value ?? "")
        .replace(/&nbsp;/gi, " ")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
        .replace(/&amp;/gi, "&");

const cellText = (html) => decodeEntities(String(html ?? "").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/**
 * The online booking form as ServiceM8 sends it (checked against live
 * bookings, Dec 2026): message_text has no "Question: answer" lines, the
 * structure is only in message_html —
 *
 *   <table><tr><td>Contact Name</td><td>…</td></tr> … (Company Name, Email, Phone, Address)
 *          <tr><td>Service</td><td>{form option}<br /><br />{question}<br />{answer}<br /><br />…</td></tr></table>
 *
 * → { answers: [{ label, value }], service, loose }. The Service cell's first
 * line is the option chosen on the form ("Home Owners - Solar & Battery
 * Enquiry …"); then each block between blank lines is a question and its
 * answer. No table → no answers, and the caller falls back to parseBookingText.
 */
export const parseBookingHtml = (html) => {
    const answers = [];
    const loose = [];
    let service = null;
    const rows = String(html ?? "").matchAll(/<tr[^>]*>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi);
    for (const [, labelHtml, valueHtml] of rows) {
        const label = cellText(labelHtml);
        if (!label) continue;
        const lines = valueHtml.split(/<br\s*\/?>/i).map(cellText);
        if (lines.filter(Boolean).length <= 1) {
            const value = lines.find(Boolean);
            if (value) answers.push({ label, value });
            continue;
        }
        // A multi-line cell: the first line is the cell's own value, then question/answer blocks.
        const [first, ...rest] = lines;
        if (first) {
            answers.push({ label, value: first });
            if (labelKey(label) === "service") service = first;
        }
        let block = [];
        const flush = () => {
            if (block.length >= 2) answers.push({ label: block[0], value: block.slice(1).join(" ") });
            else if (block.length === 1) loose.push(block[0]);
            block = [];
        };
        for (const line of rest) {
            if (line) block.push(line);
            else flush();
        }
        flush();
    }
    return { answers, service, loose: loose.join("\n") };
};

/**
 * The form's answers out of the message text: "Question: answer" lines become
 * answers, everything else stays as free text, in order.
 */
export const parseBookingText = (body) => {
    const answers = [];
    const loose = [];
    for (const raw of String(body ?? "").split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        // A colon followed by a space; "https://…" and "10:30" are not answers.
        const match = /^([^:\n]{1,160}?)\s*:\s+(.+)$/.exec(line);
        if (match) answers.push({ label: match[1].trim(), value: match[2].trim() });
        else loose.push(line);
    }
    return { answers, loose: loose.join("\n") };
};

const labelKey = (label) => String(label ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

// The job's own contact first; a billing contact only when there is no other.
const pickContact = (contacts = []) => {
    const active = contacts.filter((c) => c && c.active !== 0 && c.active !== false);
    return active.find((c) => /^(job|job contact)$/i.test(String(c.type ?? ""))) ?? active[0] ?? null;
};

/**
 * One ServiceM8 inbox message (and, once it is a job, the job and its
 * contacts) → ingest input. Pure; fetchServiceM8Booking() does the reading.
 */
export const serviceM8LeadInput = (message, { job = null, contacts = [] } = {}) => {
    const fields = [];
    const seen = new Set();
    const fingerprint = (key, value) =>
        `${key}:${key === "phone" ? String(value).replace(/\D/g, "").slice(-9) : String(value).toLowerCase().replace(/\s+/g, "")}`;
    // The same email or phone given twice (sender, job contact, the form's
    // own question) is one answer, not an extra line in the message.
    const push = (key, label, value) => {
        const clean = oneLine(value, 500);
        if (!clean) return;
        const print = fingerprint(key, clean);
        if (seen.has(print)) return;
        seen.add(print);
        fields.push({ key, label, value: clean });
    };

    const contact = pickContact(contacts);
    if (contact) {
        push("firstName", "First name", contact.first);
        push("lastName", "Last name", contact.last);
        push("email", "Email", contact.email);
        push("phone", "Mobile", contact.mobile);
        push("phone", "Phone", contact.phone);
    }
    push("name", "Name", message?.from_name);
    push("email", "Email", message?.from_email);

    // The job's address is geocoded into parts; prefer it to the typed one.
    let hasAddress = false;
    if (job && (job.geo_street || job.geo_city || job.geo_postcode)) {
        push("street", "Street", [job.geo_number, job.geo_street].filter(Boolean).join(" "));
        push("suburb", "Suburb", job.geo_city);
        push("state", "State", job.geo_state);
        push("postcode", "Postcode", job.geo_postcode);
        hasAddress = true;
    }
    const pushAddress = (value) => {
        const parts = splitAuAddress(value);
        if (!parts || hasAddress) return;
        push("street", "Street", parts.street);
        push("suburb", "Suburb", parts.suburb);
        push("state", "State", parts.state);
        push("postcode", "Postcode", parts.postcode);
        hasAddress = true;
    };

    // The answers: from the message, or from the job's description when the
    // message itself has no text (a booking made straight into a job).
    // The HTML table first (how the online booking form arrives); the text
    // parser for anything else, e.g. a booking made straight into a job.
    const fromHtml = parseBookingHtml(message?.message_html);
    const { answers, loose } = fromHtml.answers.length
        ? fromHtml
        : parseBookingText(messageBody(message) || multiLine(job?.job_description, 20000));
    for (const answer of answers) {
        const known = SERVICEM8_CONTACT_LABELS[labelKey(answer.label)];
        if (known === "address") pushAddress(answer.value);
        else if (known) push(known, answer.label, answer.value);
        // Keyed by the question as it reads on the form, which is what a
        // connection's fieldMap names.
        else push(answer.label, answer.label, answer.value);
    }
    if (!hasAddress && job?.job_address) pushAddress(job.job_address);
    if (loose) fields.push({ key: "message", label: "Message", value: loose });

    if (job?.uuid) {
        push("servicem8job", "ServiceM8 job", [job.generated_job_id ? `#${job.generated_job_id}` : null, jobCardUrl(job.uuid)].filter(Boolean).join(" "));
    }

    const timestamp = Date.parse(String(message?.timestamp ?? "").replace(" ", "T"));
    return {
        externalLeadId: text(message?.uuid),
        fields,
        // The form option chosen ("Home Owners - Solar & Battery Enquiry …") tells
        // the two booking forms apart; every subject reads "Online Booking Enquiry".
        attribution: { formName: oneLine(fromHtml.service, 255) || oneLine(message?.subject, 255) || "ServiceM8 online booking" },
        raw: { message, job, contacts },
        receivedAt: Number.isNaN(timestamp) ? null : new Date(timestamp),
        isTest: false,
    };
};

/**
 * Reads what ServiceM8 holds beyond the inbox message — the job it became
 * and that job's contact — and builds the ingest input. A job that cannot be
 * read does not stop the lead: it is filed from the message alone.
 */
export const fetchServiceM8Booking = async (message, apiKey) => {
    let job = null;
    let contacts = [];
    const jobUuid = message?.converted_to_job_uuid;
    if (isServiceM8Uuid(jobUuid)) {
        try {
            [job, contacts] = await Promise.all([getJob(apiKey, jobUuid), listJobContacts(apiKey, jobUuid)]);
        } catch (err) {
            if (err.status === 401) throw err; // the key itself is wrong — say so
            job = null;
            contacts = [];
        }
    }
    return serviceM8LeadInput(message, { job, contacts });
};

// Form names, so the inbox can say "Solar quote form" rather than a 15-digit
// id. One lookup per form per hour per process.
const formNames = new Map();
const FORM_NAME_TTL_MS = 60 * 60 * 1000;

export const metaFormName = async (formId, token) => {
    if (!formId || !token) return null;
    const cached = formNames.get(String(formId));
    if (cached && cached.at > Date.now() - FORM_NAME_TTL_MS) return cached.name;
    try {
        const form = await fetchForm(formId, token);
        const name = form?.name ?? null;
        formNames.set(String(formId), { name, at: Date.now() });
        return name;
    } catch {
        return cached?.name ?? null; // the lead is still filed; only its label is missing
    }
};

/** Pre-fills the cache from a page's form list (one call for every form). */
export const rememberMetaForms = (forms = []) => {
    for (const form of forms) if (form?.id) formNames.set(String(form.id), { name: form.name ?? null, at: Date.now() });
};
