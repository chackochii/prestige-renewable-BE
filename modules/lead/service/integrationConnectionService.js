// Lead connections: the ad accounts a business unit takes leads from, managed
// on Administration → Lead connections. One row per account; the webhook
// layer (webhookService) finds the row for each delivery and files the lead
// under its unit.
//
//   Meta Ads   — externalAccountId is the Facebook Page id, credentials hold a
//                Page access token (sealed at rest, utils/secretBox). The
//                webhook is app-wide (META_APP_SECRET, META_WEBHOOK_VERIFY_TOKEN);
//                the page id in each delivery picks the connection.
//   Google Ads — webhookSecret is the key typed into the lead form asset; the
//                key in each delivery picks the connection. Nothing to fetch.
//   ServiceM8  — credentials hold an API key (sealed at rest) made in the
//                ServiceM8 account; externalAccountId is the account uuid
//                (the strVendorUUID in the booking link), for reference. The
//                inbox is polled every few minutes for online-booking
//                messages; webhookSecret is in the callback URL ServiceM8
//                calls when a message arrives, which only starts a poll.
//
// Tokens and keys are never returned: the API shows "••••1234" so an admin
// can tell which one is in place. The Google key is returned — the admin has
// to paste it into Google Ads.
import crypto from "node:crypto";
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { oneLine } from "../../../utils/text.js";
import { canAccessUnit } from "../../../utils/unitScope.js";
import { isSealingEnabled, mask, open as openSecret, seal } from "../../../utils/secretBox.js";
import logger from "../../../utils/logger.js";
import { PLATFORM_LABELS, SUPPORTED_PLATFORMS } from "../model/integrationConnection.js";
import { MAPPABLE_COLUMNS } from "./leadNormalizer.js";
import { fetchPage, listForms, listFormLeads, subscribePage } from "./metaGraph.js";
import { isServiceM8Uuid, listInboxMessages, serverServiceM8Key, serviceM8KeyOf, subscribeToEvent } from "./serviceM8Api.js";
import {
    cleanCustomerId,
    formatCustomerId,
    gaqlDateTime,
    getCustomer,
    googleAdsSetup,
    googleAuthOf,
    isCustomerId,
    search as googleAdsSearch,
} from "./googleAdsApi.js";
import { fetchServiceM8Booking, googleApiLeadInput, metaLeadInput, rememberMetaForms } from "./platformLeads.js";
import { findGoogleLeadByClickId, ingestLead, refreshInboundLead } from "./inboundLeadService.js";

const { IntegrationConnection, BusinessUnit, InboundLead, sequelize } = db;

const httpError = (status, message, errors = null) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });

const backendUrl = () => String(process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 8000}`).replace(/\/+$/, "");

/**
 * Where each platform must send its deliveries. ServiceM8 has one address per
 * connection: the key in it is what tells the deliveries apart (and keeps
 * strangers from starting polls). `key` is redacted from the request log.
 */
export const webhookUrlFor = (platform, connection = null) => {
    if (platform === "servicem8")
        return connection?.webhookSecret ? `${backendUrl()}/api/webhooks/servicem8?key=${connection.webhookSecret}` : null;
    return `${backendUrl()}/api/webhooks/${platform === "google_ads" ? "google-ads" : "meta"}`;
};

/** Inbox message types filed as leads when a ServiceM8 connection names none. */
export const DEFAULT_SERVICEM8_MESSAGE_TYPES = ["online_booking"];

const messageTypesOf = (connection) => {
    const types = connection.config?.messageTypes;
    return Array.isArray(types) && types.length ? types : DEFAULT_SERVICEM8_MESSAGE_TYPES;
};

/** What the server has been given for the app-wide Meta webhook — shown on the screen as setup status. */
export const metaSetup = () => ({
    appSecretSet: Boolean(String(process.env.META_APP_SECRET ?? "").trim()),
    verifyToken: String(process.env.META_WEBHOOK_VERIFY_TOKEN ?? "").trim() || null,
    tokensSealed: isSealingEnabled(),
});

/** How often the ServiceM8 inbox is polled (minutes; 0 = off), and whether ServiceM8 can reach this server's callbacks. */
export const serviceM8Setup = () => {
    const minutes = Number(process.env.SERVICEM8_SYNC_INTERVAL_MINUTES ?? 5);
    const base = backendUrl();
    return {
        pollMinutes: Number.isFinite(minutes) && minutes > 0 ? minutes : 0,
        callbacksReachable: /^https:\/\//i.test(base) && !/\/\/(localhost|127\.|0\.0\.0\.0)/i.test(base),
        tokensSealed: isSealingEnabled(),
        // SERVICEM8_API_KEY is set: a connection may be saved without a key of its own.
        serverKeySet: Boolean(serverServiceM8Key()),
    };
};

/** Google Ads: the server's OAuth/Ads settings and how often signed-in connections are pulled. */
export const googleAdsConnectionSetup = () => {
    const minutes = Number(process.env.GOOGLE_ADS_SYNC_INTERVAL_MINUTES ?? 30);
    return { ...googleAdsSetup(), pollMinutes: Number.isFinite(minutes) && minutes > 0 ? minutes : 0, tokensSealed: isSealingEnabled() };
};

/** A Google Ads connection's sign-in, as the screens show it. Never the token. */
export const googleAdsStateOf = (plain) => {
    const auth = googleAuthOf(plain);
    return {
        signedIn: Boolean(plain.credentials?.refreshToken),
        googleAccountEmail: plain.config?.googleAccountEmail ?? null,
        authorizedAt: plain.config?.authorizedAt ?? null,
        customerId: formatCustomerId(auth.customerId),
        customerName: plain.config?.customerName ?? null,
        currencyCode: plain.config?.currencyCode ?? null,
        loginCustomerId: formatCustomerId(auth.loginCustomerId),
        // The account is the server's GOOGLE_ADS_CUSTOMER_ID, not one chosen on the connection.
        customerFromServer: !isCustomerId(plain.externalAccountId) && Boolean(auth.customerId),
    };
};

export const newSecret = () => crypto.randomBytes(24).toString("hex"); // 48 characters

// ---- Presenting -------------------------------------------------------------

export const presentConnection = (row, { leadCount = null } = {}) => {
    const plain = typeof row.get === "function" ? row.get({ plain: true }) : { ...row };
    return {
        id: plain.id,
        businessUnitId: plain.businessUnitId,
        platform: plain.platform,
        platformLabel: PLATFORM_LABELS[plain.platform] ?? plain.platform,
        name: plain.name,
        externalAccountId: plain.externalAccountId ?? null,
        // The Google key is what the admin pastes into the form asset; Meta has no per-connection secret to show.
        webhookSecret: plain.platform === "google_ads" ? plain.webhookSecret ?? null : null,
        webhookUrl: webhookUrlFor(plain.platform, plain),
        credentials: {
            pageAccessToken: mask(plain.credentials?.pageAccessToken),
            apiKey: mask(plain.credentials?.apiKey),
            // ServiceM8: "connection" = its own key, "server" = SERVICEM8_API_KEY, null = none.
            ...(plain.platform === "servicem8"
                ? { apiKeySource: plain.credentials?.apiKey ? "connection" : serverServiceM8Key() ? "server" : null }
                : {}),
        },
        config: {
            fieldMap: plain.config?.fieldMap ?? {},
            ...(plain.platform === "servicem8" ? { messageTypes: messageTypesOf(plain) } : {}),
        },
        ...(plain.platform === "google_ads" ? { googleAds: googleAdsStateOf(plain) } : {}),
        autoConvert: Boolean(plain.autoConvert),
        isActive: Boolean(plain.isActive),
        lastEventAt: plain.lastEventAt ?? null,
        lastSyncAt: plain.lastSyncAt ?? null,
        lastError: plain.lastError ?? null,
        lastErrorAt: plain.lastErrorAt ?? null,
        leadCount,
        createdAt: plain.createdAt,
        updatedAt: plain.updatedAt,
    };
};

const loadConnection = async (id, actor) => {
    const connection = await IntegrationConnection.findByPk(parseId(id, "connection id"));
    if (!connection || (actor && !canAccessUnit(actor, connection.businessUnitId))) throw httpError(404, "Connection not found");
    return connection;
};

// ---- Validation -------------------------------------------------------------

const cleanFieldMap = (value) => {
    if (value === undefined) return undefined;
    if (value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) throw httpError(400, "config.fieldMap must be an object of { formField: column }");
    const out = {};
    for (const [key, column] of Object.entries(value)) {
        const field = oneLine(key, 120);
        if (!field) continue;
        if (!MAPPABLE_COLUMNS.includes(column)) throw httpError(400, `fieldMap: "${field}" maps to unknown column "${column}" (one of ${MAPPABLE_COLUMNS.join(", ")})`);
        out[field] = column;
    }
    return out;
};

// ServiceM8 inbox message types to file as leads ("online_booking", "form", …).
// Empty or null falls back to the default.
const cleanMessageTypes = (value) => {
    if (value === undefined) return undefined;
    if (value === null) return [];
    const list = Array.isArray(value) ? value : String(value).split(",");
    const types = [...new Set(list.map((type) => oneLine(type, 40).toLowerCase()).filter(Boolean))];
    for (const type of types)
        if (!/^[a-z][a-z_]*$/.test(type)) throw httpError(400, `config.messageTypes: "${type}" is not a ServiceM8 message type (letters and _ only)`);
    return types.slice(0, 20);
};

const cleanInput = (body = {}, { platform, existing = null }) => {
    const fields = {};
    if (body.name !== undefined || !existing) {
        const name = oneLine(body.name, 100);
        if (!name) throw httpError(400, "name is required", [{ field: "name", message: "Give the connection a name." }]);
        fields.name = name;
    }
    if (body.externalAccountId !== undefined || !existing) {
        const accountId = oneLine(body.externalAccountId, 100);
        if (platform === "meta_ads") {
            if (!/^\d{5,30}$/.test(accountId))
                throw httpError(400, "A Meta connection needs the Facebook Page id (digits only)", [{ field: "externalAccountId", message: "Enter the Facebook Page id — digits only." }]);
        }
        if (platform === "servicem8" && accountId && !isServiceM8Uuid(accountId))
            throw httpError(400, "The ServiceM8 account id is a uuid", [{ field: "externalAccountId", message: "Paste the strVendorUUID from the booking link, or leave it blank." }]);
        if (platform === "google_ads" && accountId && !isCustomerId(accountId))
            throw httpError(400, "A Google Ads customer id is 10 digits", [{ field: "externalAccountId", message: "Enter the 10-digit customer id (e.g. 102-508-4866), or leave it blank." }]);
        fields.externalAccountId =
            (platform === "servicem8" ? accountId.toLowerCase() : platform === "google_ads" ? cleanCustomerId(accountId) : accountId) || null;
    }
    if (body.credentials !== undefined) {
        if (typeof body.credentials !== "object" || body.credentials === null || Array.isArray(body.credentials))
            throw httpError(400, "credentials must be an object");
        // Meta keeps a Page access token, ServiceM8 an API key; a connection
        // only takes its own platform's. Blank keeps the one already stored;
        // only a value replaces it.
        const secretName = platform === "servicem8" ? "apiKey" : "pageAccessToken";
        const given = body.credentials[secretName];
        const secret = typeof given === "string" ? given.trim() : "";
        if (secret) fields.credentials = { ...(existing?.credentials ?? {}), [secretName]: seal(secret) };
        else if (given === null) fields.credentials = { ...(existing?.credentials ?? {}), [secretName]: null };
    }
    if (body.config !== undefined) {
        if (typeof body.config !== "object" || body.config === null || Array.isArray(body.config)) throw httpError(400, "config must be an object");
        const fieldMap = cleanFieldMap(body.config.fieldMap);
        const messageTypes = platform === "servicem8" ? cleanMessageTypes(body.config.messageTypes) : undefined;
        fields.config = {
            ...(existing?.config ?? {}),
            ...(fieldMap !== undefined ? { fieldMap } : {}),
            ...(messageTypes !== undefined ? { messageTypes } : {}),
        };
    }
    if (body.autoConvert !== undefined) fields.autoConvert = body.autoConvert === true || body.autoConvert === "true";
    if (body.isActive !== undefined) fields.isActive = body.isActive === true || body.isActive === "true";
    return fields;
};

// ---- CRUD -------------------------------------------------------------------

/** ?businessUnitId= → the unit's connections with how many leads each has filed. */
export const listConnections = async (query = {}) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    const rows = await IntegrationConnection.findAll({ where: { businessUnitId }, order: [["createdAt", "ASC"], ["id", "ASC"]] });
    const counts = rows.length
        ? await InboundLead.findAll({
              where: { connectionId: rows.map((row) => row.id) },
              attributes: ["connectionId", [sequelize.fn("COUNT", sequelize.col("id")), "count"]],
              group: ["connectionId"],
              raw: true,
          })
        : [];
    const countOf = new Map(counts.map((row) => [Number(row.connectionId), Number(row.count)]));
    return rows.map((row) => presentConnection(row, { leadCount: countOf.get(row.id) ?? 0 }));
};

export const getConnection = async (id, actor) => presentConnection(await loadConnection(id, actor));

/**
 * { businessUnitId, platform, name, externalAccountId?, credentials?: { pageAccessToken }, config?: { fieldMap }, autoConvert?, isActive? }
 * → the connection. A Google connection gets its key here; the admin pastes it into the form asset.
 */
export const createConnection = async (body = {}, actor) => {
    const businessUnitId = parseId(body.businessUnitId, "business unit id");
    if (!(await BusinessUnit.findByPk(businessUnitId, { attributes: ["id"] }))) throw httpError(404, "Business unit not found");
    const platform = String(body.platform ?? "");
    if (!SUPPORTED_PLATFORMS.includes(platform))
        throw httpError(400, `platform must be one of: ${SUPPORTED_PLATFORMS.join(", ")}`, [{ field: "platform", message: "Choose Meta Ads, Google Ads or ServiceM8." }]);
    const fields = cleanInput(body, { platform });
    if (platform === "meta_ads" && !fields.credentials?.pageAccessToken)
        throw httpError(400, "A Meta connection needs a Page access token", [{ field: "pageAccessToken", message: "Paste the Page access token." }]);
    if (platform === "servicem8" && !fields.credentials?.apiKey && !serverServiceM8Key())
        throw httpError(400, "A ServiceM8 connection needs an API key", [{ field: "apiKey", message: "Paste the API key from ServiceM8 → Settings → API Keys." }]);
    const row = await IntegrationConnection.create({
        businessUnitId,
        platform,
        ...fields,
        credentials: fields.credentials ?? {},
        config: fields.config ?? {},
        webhookSecret: platform === "google_ads" || platform === "servicem8" ? newSecret() : null,
    });
    logger.info(`Lead connection ${row.id} (${platform}) created for unit ${businessUnitId}${actor ? ` by ${actor.name}` : ""}`);
    return presentConnection(row, { leadCount: 0 });
};

/** Any of name, externalAccountId, credentials, config, autoConvert, isActive. The platform never changes. */
export const updateConnection = async (id, body = {}, actor) => {
    const connection = await loadConnection(id, actor);
    const fields = cleanInput(body, { platform: connection.platform, existing: connection });
    await connection.update(fields);
    return presentConnection(connection);
};

/** The leads filed through it stay (connection_id → null). */
export const deleteConnection = async (id, actor) => {
    const connection = await loadConnection(id, actor);
    await connection.destroy();
    logger.info(`Lead connection ${connection.id} (${connection.platform}) deleted${actor ? ` by ${actor.name}` : ""}`);
};

/**
 * A new Google key, or a new ServiceM8 callback address; the old one stops
 * working the moment this returns. (ServiceM8: run Test again to point the
 * subscription at the new address.)
 */
export const rotateSecret = async (id, actor) => {
    const connection = await loadConnection(id, actor);
    if (!["google_ads", "servicem8"].includes(connection.platform))
        throw httpError(400, "Only a Google Ads or ServiceM8 connection has a key to rotate");
    await connection.update({ webhookSecret: newSecret() });
    return presentConnection(connection);
};

// ---- Talking to the platform ------------------------------------------------

const pageToken = (connection) => {
    const token = openSecret(connection.credentials?.pageAccessToken);
    if (!token) throw httpError(409, "This connection has no Page access token");
    return token;
};

// The connection's own key, else SERVICEM8_API_KEY.
const serviceM8Key = (connection) => {
    const key = serviceM8KeyOf(connection);
    if (!key) throw httpError(409, "This connection has no ServiceM8 API key, and SERVICEM8_API_KEY is not set on the server");
    return key;
};

const recordFailure = async (connection, err) => {
    await connection.update({ lastError: err.message, lastErrorAt: new Date() });
};

// The event ServiceM8 calls the connection's address for. Its body is not
// trusted or even read (ServiceM8 does not sign deliveries) — the call only
// starts a poll, which reads the inbox with the connection's own key.
const SERVICEM8_EVENT = "inbox.message_received";

/**
 * ServiceM8: reads the inbox with the stored key and shows what it holds —
 * the newest messages, their types, and which of them would be filed — so an
 * admin can check a real booking is picked up. Then subscribes the
 * connection's address to new inbox messages (only from a public https
 * server; the poll works either way).
 */
const testServiceM8 = async (connection) => {
    const apiKey = serviceM8Key(connection);
    const types = messageTypesOf(connection);
    let page;
    try {
        page = await listInboxMessages(apiKey, { limit: 50, offset: 0 });
    } catch (err) {
        await recordFailure(connection, err);
        throw httpError(err.status === 401 ? 409 : 502, err.message);
    }

    const typesSeen = {};
    for (const message of page.messages) {
        const type = message?.message_type || "unknown";
        typesSeen[type] = (typesSeen[type] ?? 0) + 1;
    }
    const recent = page.messages.slice(0, 10).map((message) => ({
        uuid: message.uuid ?? null,
        messageType: message.message_type ?? null,
        from: message.from_name || message.from_email || null,
        subject: message.subject ?? null,
        timestamp: message.timestamp ?? null,
        convertedToJobUuid: message.converted_to_job_uuid ?? null,
        filed: types.includes(message.message_type),
    }));

    const callbackUrl = webhookUrlFor("servicem8", connection);
    let subscription;
    if (!callbackUrl || !serviceM8Setup().callbacksReachable)
        subscription = { subscribed: false, error: "BACKEND_URL is not a public https address, so ServiceM8 cannot call it — new bookings still arrive with the next poll" };
    else {
        try {
            const result = await subscribeToEvent(apiKey, { event: SERVICEM8_EVENT, callbackUrl, uniqueId: `prestige-lead-connection-${connection.id}` });
            subscription = { subscribed: result?.success !== false, event: SERVICEM8_EVENT };
        } catch (err) {
            subscription = { subscribed: false, error: err.message };
        }
    }

    await connection.update({ lastError: null, lastErrorAt: null });
    return {
        ok: true,
        inboxTotal: Number(page.pagination?.total ?? page.messages.length),
        messageTypes: types,
        typesSeen,
        recent,
        subscription,
    };
};

const GOOGLE_WEBHOOK_HINT =
    "Put the webhook URL and key on the lead form asset in Google Ads and use its “Send test data” button — the test lead appears in the inbox marked as a test.";

/**
 * Google Ads: the webhook needs nothing called. Signed in to Google, the
 * account is read as well (name, currency, time zone), which proves the
 * sign-in, the developer token and the account id together.
 */
const testGoogleAds = async (connection) => {
    const base = { ok: true, webhookUrl: webhookUrlFor("google_ads"), hint: GOOGLE_WEBHOOK_HINT };
    if (!connection.credentials?.refreshToken) return { ...base, account: null, signedIn: false };
    try {
        const customer = await getCustomer(googleAuthOf(connection));
        await connection.update({
            config: { ...(connection.config ?? {}), customerName: customer?.descriptiveName ?? null, currencyCode: customer?.currencyCode ?? null },
            lastError: null,
            lastErrorAt: null,
        });
        return {
            ...base,
            signedIn: true,
            account: customer
                ? { id: formatCustomerId(customer.id), name: customer.descriptiveName ?? null, currencyCode: customer.currencyCode ?? null, timeZone: customer.timeZone ?? null, manager: Boolean(customer.manager) }
                : null,
        };
    } catch (err) {
        await recordFailure(connection, err);
        throw httpError(err.status === 401 ? 409 : err.status ?? 502, err.message);
    }
};

/**
 * Meta: reads the page and its lead forms with the stored token, and
 * subscribes the app to the page's leadgen events (the per-page step the
 * webhook needs) → { ok, page, forms, subscription: { subscribed, error? } }.
 * Google: nothing to call; → { ok, hint } with where to send test data.
 */
export const testConnection = async (id, actor) => {
    const connection = await loadConnection(id, actor);
    if (connection.platform === "servicem8") return testServiceM8(connection);
    if (connection.platform === "google_ads") return testGoogleAds(connection);
    const token = pageToken(connection);
    try {
        const page = await fetchPage(connection.externalAccountId, token);
        const forms = await listForms(connection.externalAccountId, token);
        rememberMetaForms(forms);
        // Reading works; subscribing can still fail (a token without
        // pages_manage_metadata), which is reported rather than failing the test.
        let subscription;
        try {
            const result = await subscribePage(connection.externalAccountId, token);
            subscription = { subscribed: result?.success === true };
        } catch (err) {
            subscription = { subscribed: false, error: err.message };
        }
        await connection.update({ lastError: null, lastErrorAt: null });
        return {
            ok: true,
            page: { id: page.id, name: page.name },
            forms: forms.map((form) => ({ id: form.id, name: form.name, status: form.status })),
            subscription,
        };
    } catch (err) {
        await recordFailure(connection, err);
        throw httpError(err.status === 401 ? 409 : 502, err.message);
    }
};

// Poll window on the first run, and the overlap kept on later runs so a lead
// created while the previous poll ran is not skipped.
const FIRST_SYNC_DAYS = 30;
const OVERLAP_MS = 60 * 60 * 1000;

/**
 * Meta: pulls every lead form's leads since the last poll through ingestLead
 * → { forms, fetched, created, converted }. Webhooks deliver in real time; this
 * is the safety net (and the way to import leads that arrived before the
 * connection existed).
 */
export const syncConnection = async (connectionOrId, actor = null) => {
    const connection = typeof connectionOrId === "object" ? connectionOrId : await loadConnection(connectionOrId, actor);
    if (connection.platform === "servicem8") return syncServiceM8(connection);
    if (connection.platform === "google_ads") return syncGoogleAds(connection);
    if (connection.platform !== "meta_ads") throw httpError(400, "Only Meta Ads, Google Ads and ServiceM8 connections can be synced");
    const token = pageToken(connection);
    const since = connection.lastSyncAt ? new Date(new Date(connection.lastSyncAt).getTime() - OVERLAP_MS) : new Date(Date.now() - FIRST_SYNC_DAYS * 86400000);
    const startedAt = new Date();
    const summary = { forms: 0, fetched: 0, created: 0, converted: 0 };
    try {
        const forms = await listForms(connection.externalAccountId, token);
        rememberMetaForms(forms);
        summary.forms = forms.length;
        for (const form of forms) {
            const leads = await listFormLeads(form.id, token, { since });
            for (const lead of leads) {
                summary.fetched += 1;
                const result = await ingestLead(connection, metaLeadInput(lead, { formName: form.name ?? null }));
                if (result.created) summary.created += 1;
                if (result.converted) summary.converted += 1;
            }
        }
        await connection.update({ lastSyncAt: startedAt, lastError: null, lastErrorAt: null });
    } catch (err) {
        await recordFailure(connection, err);
        throw httpError(err.status === 401 ? 409 : err.status ?? 502, err.message);
    }
    logger.info(`Lead connection ${connection.id}: sync fetched ${summary.fetched}, filed ${summary.created} new lead(s)`);
    return summary;
};

// ---- ServiceM8 poll ---------------------------------------------------------

const INBOX_PAGE = 100;
const MAX_INBOX_PAGES = 20;
// Inbox timestamps carry no stated timezone, so each poll looks a day further
// back than the last one; a message already filed is skipped without a call.
const SERVICEM8_OVERLAP_MS = 24 * 60 * 60 * 1000;

const stampOf = (message) => {
    const time = Date.parse(String(message?.timestamp ?? "").replace(" ", "T"));
    return Number.isNaN(time) ? null : time;
};
const isBefore = (message, since) => {
    const time = stampOf(message);
    return time !== null && time < since;
};

/**
 * The inbox messages received from `since` (ms) on, read in pages of
 * INBOX_PAGE and at most MAX_INBOX_PAGES calls. ServiceM8 does not document
 * the list's order, so it is checked: newest first is read on from the start
 * until a page reaches back past `since`; oldest first is read back from the
 * end. → { messages, truncated }
 */
const inboxSince = async (apiKey, since) => {
    const read = (offset) => listInboxMessages(apiKey, { limit: INBOX_PAGE, offset });
    const found = new Map();
    const keep = (messages) => {
        for (const message of messages) if (message?.uuid && !isBefore(message, since)) found.set(String(message.uuid), message);
    };
    const done = (truncated) => ({ messages: [...found.values()], truncated });
    const hasMore = (page) => Boolean(page.pagination?.has_more) && page.messages.length > 0;
    const reachesSince = (page) => page.messages.some((message) => isBefore(message, since));

    const first = await read(0);
    keep(first.messages);
    if (!hasMore(first)) return done(false);
    let pages = 1;

    const newest = stampOf(first.messages[0]);
    const oldest = stampOf(first.messages.at(-1));
    const oldestFirst = newest !== null && oldest !== null && newest < oldest;

    if (!oldestFirst) {
        let page = first;
        let offset = first.messages.length;
        while (hasMore(page) && !reachesSince(page)) {
            if (pages >= MAX_INBOX_PAGES) return done(true);
            page = await read(offset);
            pages += 1;
            offset += page.messages.length;
            keep(page.messages);
        }
        return done(false);
    }

    const total = Number(first.pagination?.total) || 0;
    if (!total) return done(true);
    for (let offset = Math.max(0, total - INBOX_PAGE); offset > 0; offset = Math.max(0, offset - INBOX_PAGE)) {
        if (pages >= MAX_INBOX_PAGES) return done(true);
        const page = await read(offset);
        pages += 1;
        keep(page.messages);
        if (!page.messages.length || reachesSince(page)) break;
    }
    return done(false);
};

/**
 * ServiceM8: files every inbox message of the connection's types (default
 * "online_booking") received since the last poll → { scanned, fetched,
 * created, converted, updated }. A booking already filed and still waiting
 * in the lead inbox is refreshed once ServiceM8 has made it a job, so the
 * job's phone and address reach the lead.
 */
const syncServiceM8 = async (connection) => {
    const apiKey = serviceM8Key(connection);
    const types = messageTypesOf(connection);
    const since = connection.lastSyncAt
        ? new Date(connection.lastSyncAt).getTime() - SERVICEM8_OVERLAP_MS
        : Date.now() - FIRST_SYNC_DAYS * 86400000;
    const startedAt = new Date();
    const summary = { scanned: 0, fetched: 0, created: 0, converted: 0, updated: 0 };
    try {
        const { messages, truncated } = await inboxSince(apiKey, since);
        summary.scanned = messages.length;
        const bookings = messages.filter((message) => types.includes(message.message_type) && message.active !== false && message.active !== 0);
        const filed = bookings.length
            ? await InboundLead.findAll({
                  where: { source: "servicem8", externalLeadId: { [Op.in]: bookings.map((message) => String(message.uuid)) } },
                  attributes: ["id", "externalLeadId", "status", "payload"],
              })
            : [];
        const filedByUuid = new Map(filed.map((lead) => [lead.externalLeadId, lead]));

        for (const message of bookings) {
            summary.fetched += 1;
            const lead = filedByUuid.get(String(message.uuid));
            if (lead) {
                if (lead.status === "pending" && message.converted_to_job_uuid && !lead.payload?.raw?.job) {
                    try {
                        await refreshInboundLead(lead.id, null);
                        summary.updated += 1;
                    } catch (err) {
                        logger.warn(`Lead connection ${connection.id}: inbound lead ${lead.id} could not be refreshed from its ServiceM8 job — ${err.message}`);
                    }
                }
                continue;
            }
            const result = await ingestLead(connection, await fetchServiceM8Booking(message, apiKey));
            if (result.created) summary.created += 1;
            if (result.converted) summary.converted += 1;
        }
        if (truncated)
            logger.warn(`Lead connection ${connection.id}: stopped reading the ServiceM8 inbox after ${MAX_INBOX_PAGES} pages — older messages in the window were not checked`);
        await connection.update({ lastSyncAt: startedAt, lastError: null, lastErrorAt: null });
    } catch (err) {
        await recordFailure(connection, err);
        throw httpError(err.status === 401 ? 409 : err.status ?? 502, err.message);
    }
    if (summary.created || summary.updated)
        logger.info(`Lead connection ${connection.id}: ServiceM8 poll filed ${summary.created} new lead(s), refreshed ${summary.updated}`);
    return summary;
};

// ---- Google Ads poll --------------------------------------------------------

// The API keeps lead form submissions for a limited time; the first pull
// reaches back 30 days, later pulls a day past the last one (submission times
// are in the account's time zone, the cursor in UTC).
const GOOGLE_OVERLAP_MS = 24 * 60 * 60 * 1000;

const googleLeadQuery = (since) =>
    "SELECT lead_form_submission_data.id, lead_form_submission_data.submission_date_time, " +
    "lead_form_submission_data.lead_form_submission_fields, lead_form_submission_data.custom_lead_form_submission_fields, " +
    "lead_form_submission_data.campaign, lead_form_submission_data.ad_group, lead_form_submission_data.ad_group_ad, " +
    "lead_form_submission_data.asset, lead_form_submission_data.gclid " +
    "FROM lead_form_submission_data " +
    `WHERE lead_form_submission_data.submission_date_time >= '${gaqlDateTime(since)}' ` +
    "ORDER BY lead_form_submission_data.submission_date_time ASC";

/**
 * Google Ads, signed in to Google: pulls the lead form submissions since the
 * last poll through ingestLead → { fetched, created, converted, skipped }.
 * The webhook still works alongside (and is the only path for "Send test
 * data"); a submission the webhook already filed under the same click id is
 * skipped.
 */
const syncGoogleAds = async (connection) => {
    if (!connection.credentials?.refreshToken)
        throw httpError(409, "Sign this connection in to Google first (Marketing → Google Ads) — until then Google Ads only pushes through the webhook");
    const auth = googleAuthOf(connection);
    const since = connection.lastSyncAt
        ? new Date(new Date(connection.lastSyncAt).getTime() - GOOGLE_OVERLAP_MS)
        : new Date(Date.now() - FIRST_SYNC_DAYS * 86400000);
    const startedAt = new Date();
    const summary = { fetched: 0, created: 0, converted: 0, skipped: 0 };
    try {
        const rows = await googleAdsSearch({ ...auth, query: googleLeadQuery(since) });
        let campaignNames = new Map();
        if (rows.length) {
            const campaigns = await googleAdsSearch({ ...auth, query: "SELECT campaign.id, campaign.name FROM campaign" });
            campaignNames = new Map(campaigns.map((row) => [String(row.campaign?.id), row.campaign?.name ?? null]));
        }
        for (const row of rows) {
            summary.fetched += 1;
            const input = googleApiLeadInput(row, { campaignNames });
            const filed = await findGoogleLeadByClickId(connection.businessUnitId, input.raw.submission?.gclid);
            if (filed && filed.externalLeadId !== input.externalLeadId) {
                summary.skipped += 1;
                continue;
            }
            const result = await ingestLead(connection, input);
            if (result.created) summary.created += 1;
            if (result.converted) summary.converted += 1;
        }
        await connection.update({ lastSyncAt: startedAt, lastError: null, lastErrorAt: null });
    } catch (err) {
        await recordFailure(connection, err);
        throw httpError(err.status === 401 ? 409 : err.status ?? 502, err.message);
    }
    if (summary.created) logger.info(`Lead connection ${connection.id}: Google Ads pull filed ${summary.created} new lead(s)`);
    return summary;
};

/**
 * Every active connection of a platform that is polled, for the scheduled
 * poll: Meta and ServiceM8 all of them, Google Ads those signed in to Google.
 */
export const pollableConnections = async (platform = "meta_ads") => {
    const rows = await IntegrationConnection.findAll({ where: { platform, isActive: true }, order: [["id", "ASC"]] });
    return platform === "google_ads" ? rows.filter((row) => row.credentials?.refreshToken) : rows;
};

// Polls started by a ServiceM8 callback. One at a time per connection; a
// callback arriving while one runs queues exactly one more, so a burst of
// bookings costs two polls, not one each.
const queuedSyncs = new Map(); // connection id → "running" | "again"

/** Starts a poll of the connection after the current request has been answered. */
export const syncSoon = (connectionId) => {
    if (queuedSyncs.has(connectionId)) {
        queuedSyncs.set(connectionId, "again");
        return;
    }
    queuedSyncs.set(connectionId, "running");
    setImmediate(async () => {
        try {
            do {
                queuedSyncs.set(connectionId, "running");
                const connection = await IntegrationConnection.findByPk(connectionId);
                if (!connection?.isActive) break;
                await syncConnection(connection);
            } while (queuedSyncs.get(connectionId) === "again");
        } catch (err) {
            // Recorded on the connection (lastError); the scheduled poll tries again.
            logger.warn(`Lead connection ${connectionId}: poll after a ServiceM8 callback failed — ${err.message}`);
        } finally {
            queuedSyncs.delete(connectionId);
        }
    });
};
