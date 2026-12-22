// ServiceM8 REST API — the calls lead capture needs, and nothing else. A
// connection holds an API key made in the ServiceM8 account (Settings → API
// Keys), sent as X-API-Key on every call.
//
// What the online booking form produces lives in the ServiceM8 Inbox: each
// submission is an inbox message with message_type "online_booking". Once
// staff turn it into a job (or ServiceM8 books one), converted_to_job_uuid
// points at the job, whose contact and address are then readable as well.
//
// Limits: 180 calls a minute and 20,000 a day per account (429 past either).
import { oneLine } from "../../../utils/text.js";
import { open as openSecret } from "../../../utils/secretBox.js";

const API_URL = "https://api.servicem8.com";

/** SERVICEM8_API_KEY from the server's environment — the key a connection without its own uses. */
export const serverServiceM8Key = () => String(process.env.SERVICEM8_API_KEY ?? "").trim();

/** The key to call ServiceM8 with for a connection: its own (sealed at rest), else the server's. "" when neither. */
export const serviceM8KeyOf = (connection) => openSecret(connection?.credentials?.apiKey) || serverServiceM8Key();
const TIMEOUT_MS = 15000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isServiceM8Uuid = (value) => UUID.test(String(value ?? ""));

export class ServiceM8Error extends Error {
    constructor(message, { status = 502, httpStatus = null } = {}) {
        super(message);
        this.name = "ServiceM8Error";
        // 401 = the key is the problem (wrong, revoked, or missing a permission);
        // the callers turn that into "fix the connection" rather than "try later".
        this.status = status;
        this.httpStatus = httpStatus;
    }
}

const request = async (path, apiKey, { method = "GET", query = null, form = null } = {}) => {
    const url = new URL(path, API_URL);
    for (const [key, value] of Object.entries(query ?? {}))
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));

    let response;
    try {
        response = await fetch(url, {
            method,
            headers: { "X-API-Key": apiKey, Accept: "application/json" },
            body: form ? new URLSearchParams(form) : undefined,
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (err) {
        throw new ServiceM8Error(`ServiceM8 did not answer: ${err.name === "TimeoutError" ? "timed out" : err.message}`);
    }

    const text = await response.text();
    let body = null;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        body = null;
    }
    if (!response.ok) {
        const detail = body?.message || body?.errorMessage || oneLine(text, 200) || `answered ${response.status}`;
        const status = [401, 403].includes(response.status) ? 401 : response.status === 404 ? 404 : 502;
        throw new ServiceM8Error(`ServiceM8: ${oneLine(detail, 300)}`, { status, httpStatus: response.status });
    }
    return body;
};

const requireUuid = (value, what) => {
    if (!isServiceM8Uuid(value)) throw new ServiceM8Error(`Not a ServiceM8 ${what} id: ${oneLine(value, 60)}`, { status: 400 });
    return String(value).toLowerCase();
};

/**
 * One page of the inbox → { messages: [InboxMessage], pagination: { offset, limit, total, has_more } }.
 * An InboxMessage carries uuid, message_type, from_name, from_email, subject,
 * message_text, message_html, timestamp, converted_to_job_uuid, is_archived, active, …
 */
export const listInboxMessages = async (apiKey, { limit = 100, offset = 0, filter = "all" } = {}) => {
    const body = await request("/api_1.0/inboxmessage.json", apiKey, { query: { limit, offset, filter } });
    return {
        messages: Array.isArray(body?.messages) ? body.messages : Array.isArray(body) ? body : [],
        pagination: body?.pagination ?? null,
    };
};

/** One inbox message, by uuid. */
export const getInboxMessage = async (apiKey, uuid) => {
    const body = await request(`/api_1.0/inboxmessage/${requireUuid(uuid, "inbox message")}.json`, apiKey);
    return body?.uuid ? body : body?.message ?? body;
};

/** A job: job_address, geo_number/geo_street/geo_city/geo_state/geo_postcode, job_description, generated_job_id, status, … */
export const getJob = (apiKey, uuid) => request(`/api_1.0/job/${requireUuid(uuid, "job")}.json`, apiKey);

/** The job's contacts: [{ first, last, email, phone, mobile, type: JOB | BILLING | …, active }]. */
export const listJobContacts = async (apiKey, jobUuid) => {
    const body = await request("/api_1.0/jobcontact.json", apiKey, {
        query: { $filter: `job_uuid eq '${requireUuid(jobUuid, "job")}'` },
    });
    return Array.isArray(body) ? body : [];
};

/**
 * Asks ServiceM8 to call `callbackUrl` when `event` happens (e.g.
 * "inbox.message_received"). unique_id makes a repeat call update the same
 * subscription instead of adding another. → { success: true }.
 */
export const subscribeToEvent = (apiKey, { event, callbackUrl, uniqueId }) =>
    request("/webhook_subscriptions/event", apiKey, {
        method: "POST",
        form: { event, callback_url: callbackUrl, unique_id: uniqueId },
    });

/** The job card in the ServiceM8 web app, for the reviewer to open. */
export const jobCardUrl = (jobUuid) => `https://go.servicem8.com/OpenJob/${encodeURIComponent(jobUuid)}`;
