// Signing a Google Ads connection in to Google — Marketing → Google Ads, or
// Administration → Lead connections. A signed-in connection can be read
// through the Google Ads API: its campaigns' spend for the marketing module
// (modules/campaign/service/campaignSyncService) and its lead form
// submissions for the lead inbox (integrationConnectionService.syncGoogleAds).
//
// The flow:
//  1. POST /google-ads/authorize → { url }: the page sends the browser to
//     Google's consent screen. The OAuth `state` is a short-lived token naming
//     the person and the connection (utils/jwt.signGoogleAdsState).
//  2. Google redirects the browser to GET /google-ads/callback (no session
//     there — it is a plain redirect). The callback stores nothing: it sends
//     the browser back to the page that started (FRONTEND_URL, default
//     http://localhost:3000) with the one-time code and the state.
//  3. The page, signed in, POSTs { code, state } to /google-ads/complete. The
//     code is exchanged and the refresh token stored (sealed) only when the
//     state's person is the one calling — so a sign-in started by one user
//     can never be finished into a connection by another, and the code only
//     ever goes back to our own frontend.
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { assertUnitAccess, canAccessUnit } from "../../../utils/unitScope.js";
import { open as openSecret, seal } from "../../../utils/secretBox.js";
import { GOOGLE_ADS_OAUTH_SCOPE, signGoogleAdsState, verifyToken } from "../../../utils/jwt.js";
import logger from "../../../utils/logger.js";
import {
    authorizeUrl,
    cleanCustomerId,
    defaultCustomerId,
    exchangeCode,
    formatCustomerId,
    getCustomer,
    googleAuthOf,
    isCustomerId,
    isOAuthConfigured,
    listAccessibleCustomers,
    listClientAccounts,
    revokeToken,
} from "./googleAdsApi.js";
import { googleAdsConnectionSetup, newSecret, presentConnection } from "./integrationConnectionService.js";

const { IntegrationConnection, BusinessUnit } = db;

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** The frontend pages a sign-in may return to. */
export const RETURN_PATHS = ["/marketing", "/admin/connections"];

// Where the browser goes back to: FRONTEND_URL (the first, when several are
// listed), else the dev server. Never taken from the request — the code must
// only ever reach our own frontend.
const frontendBase = () => {
    const first = String(process.env.FRONTEND_URL ?? "").split(",")[0].trim().replace(/\/+$/, "");
    return /^https?:\/\/[^\s/]+$/i.test(first) ? first : "http://localhost:3000";
};
const backTo = (path, params) => `${frontendBase()}${path}?${new URLSearchParams(params)}`;

const toHttp = (err) => httpError(err.status === 401 ? 409 : err.status ?? 502, err.message);

const loadGoogleConnection = async (id, actor) => {
    const connection = await IntegrationConnection.findByPk(parseId(id, "connection id"));
    if (!connection || connection.platform !== "google_ads" || (actor && !canAccessUnit(actor, connection.businessUnitId)))
        throw httpError(404, "Google Ads connection not found");
    return connection;
};

// The account's name and currency, kept on the connection for the screens.
// A failure is recorded on the connection and returned, never thrown: the
// sign-in or the account choice stands, and the screen says what is missing
// (most often the developer token).
const readAccount = async (connection) => {
    try {
        const customer = await getCustomer(googleAuthOf(connection));
        await connection.update({
            config: { ...(connection.config ?? {}), customerName: customer?.descriptiveName ?? null, currencyCode: customer?.currencyCode ?? null },
            lastError: null,
            lastErrorAt: null,
        });
        return null;
    } catch (err) {
        await connection.update({ lastError: err.message, lastErrorAt: new Date() });
        return err.message;
    }
};

// A connection as the marketing screens see it: no webhook key (that lets
// anyone post leads — it stays on the admin screen).
const presentForMarketing = (connection) => ({ ...presentConnection(connection), webhookSecret: null });

/** ?businessUnitId= → { setup, connections }: the unit's Google Ads connections and their sign-in. */
export const googleAdsStatus = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    assertUnitAccess(actor, businessUnitId);
    const rows = await IntegrationConnection.findAll({
        where: { businessUnitId, platform: "google_ads" },
        order: [["isActive", "DESC"], ["id", "ASC"]],
    });
    return { setup: googleAdsConnectionSetup(), connections: rows.map(presentForMarketing) };
};

/**
 * { businessUnitId, connectionId?, returnPath? } → { url, connectionId }.
 * Without a connection id, the unit's Google Ads connection is used — and
 * made when the unit has none (with a webhook key, so its lead forms can push
 * as well).
 */
export const startAuthorization = async (body = {}, actor) => {
    if (!isOAuthConfigured())
        throw httpError(409, "Google sign-in is not set up on the server — set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI");
    let connection;
    if (body.connectionId) connection = await loadGoogleConnection(body.connectionId, actor);
    else {
        const businessUnitId = parseId(body.businessUnitId, "business unit id");
        assertUnitAccess(actor, businessUnitId);
        connection = await IntegrationConnection.findOne({
            where: { businessUnitId, platform: "google_ads" },
            order: [["isActive", "DESC"], ["id", "ASC"]],
        });
        if (!connection) {
            const unit = await BusinessUnit.findByPk(businessUnitId, { attributes: ["id", "name"] });
            if (!unit) throw httpError(404, "Business unit not found");
            connection = await IntegrationConnection.create({
                businessUnitId,
                platform: "google_ads",
                name: `${unit.name} Google Ads`.slice(0, 100),
                externalAccountId: defaultCustomerId(),
                webhookSecret: newSecret(),
                credentials: {},
                config: {},
            });
            logger.info(`Lead connection ${connection.id} (google_ads) created for unit ${businessUnitId} by ${actor.name} to sign in to Google`);
        }
    }
    const returnPath = RETURN_PATHS.includes(body.returnPath) ? body.returnPath : RETURN_PATHS[0];
    return { url: authorizeUrl(signGoogleAdsState(actor, { connectionId: connection.id, returnPath })), connectionId: connection.id };
};

/** Google's redirect ({ code, state } or { error, state }) → where to send the browser. Stores nothing. */
export const callbackRedirect = (query = {}) => {
    let payload;
    try {
        payload = verifyToken(String(query.state ?? ""));
    } catch {
        return backTo(RETURN_PATHS[0], { googleAdsError: "The Google sign-in expired or did not start here — start it again." });
    }
    const returnPath = payload.scope === GOOGLE_ADS_OAUTH_SCOPE && RETURN_PATHS.includes(payload.returnPath) ? payload.returnPath : RETURN_PATHS[0];
    if (payload.scope !== GOOGLE_ADS_OAUTH_SCOPE) return backTo(returnPath, { googleAdsError: "That is not a Google Ads sign-in — start it again." });
    if (query.error || !query.code)
        return backTo(returnPath, {
            googleAdsError: query.error === "access_denied" ? "Google sign-in was cancelled." : `Google sign-in failed: ${String(query.error || "no code came back").slice(0, 200)}`,
        });
    return backTo(returnPath, { googleAdsCode: String(query.code), googleAdsState: String(query.state) });
};

/**
 * { code, state } → { connection, accountError }: the connection signed in.
 * Only the person who started the sign-in may finish it.
 */
export const completeAuthorization = async (body = {}, actor) => {
    let payload;
    try {
        payload = verifyToken(String(body.state ?? ""));
    } catch {
        throw httpError(400, "The Google sign-in expired — start it again");
    }
    if (payload.scope !== GOOGLE_ADS_OAUTH_SCOPE) throw httpError(400, "That is not a Google Ads sign-in");
    if (String(payload.sub) !== String(actor.id)) throw httpError(403, "This Google sign-in was started by someone else — start it again yourself");
    const code = String(body.code ?? "").trim();
    if (!code) throw httpError(400, "code is required");
    const connection = await loadGoogleConnection(payload.connectionId, actor);

    let tokens;
    try {
        tokens = await exchangeCode(code);
    } catch (err) {
        // A used or expired code is 400 from Google: start again.
        throw httpError([400, 401].includes(err.status) ? 409 : 502, err.message);
    }
    if (!tokens.refreshToken)
        throw httpError(409, "Google did not grant offline access — remove this app at myaccount.google.com/permissions, then sign in again");
    if (!/\/auth\/adwords\b/.test(tokens.scope))
        throw httpError(409, "Google Ads access was not granted — sign in again and allow “Manage your AdWords campaigns”");

    await connection.update({
        credentials: { ...(connection.credentials ?? {}), refreshToken: seal(tokens.refreshToken) },
        config: { ...(connection.config ?? {}), googleAccountEmail: tokens.email, authorizedAt: new Date().toISOString(), authorizedById: actor.id },
        externalAccountId: connection.externalAccountId || defaultCustomerId(),
        lastError: null,
        lastErrorAt: null,
    });
    logger.info(`Lead connection ${connection.id} (google_ads) signed in to Google${tokens.email ? ` as ${tokens.email}` : ""} by ${actor.name}`);
    const accountError = connection.externalAccountId ? await readAccount(connection) : "Choose the Google Ads account to report on";
    return { connection: presentForMarketing(connection), accountError };
};

/**
 * The Google Ads accounts the signed-in Google user can report on →
 * [{ customerId, name, currencyCode, manager, loginCustomerId, selectable }].
 * A manager (MCC) account is listed with its client accounts under it;
 * those are reached through it (loginCustomerId).
 */
export const listAccounts = async (id, actor) => {
    const connection = await loadGoogleConnection(id, actor);
    const { refreshToken } = googleAuthOf(connection);
    if (!refreshToken) throw httpError(409, "Sign this connection in to Google first");
    try {
        const ids = await listAccessibleCustomers({ refreshToken });
        const accounts = new Map();
        for (const customerId of ids.slice(0, 25)) {
            let customer = null;
            try {
                customer = await getCustomer({ refreshToken, customerId, loginCustomerId: customerId });
            } catch {
                // Cancelled, suspended or not enabled for the API: listed by id only.
            }
            accounts.set(customerId, {
                customerId: formatCustomerId(customerId),
                name: customer?.descriptiveName ?? null,
                currencyCode: customer?.currencyCode ?? null,
                manager: Boolean(customer?.manager),
                loginCustomerId: null,
                selectable: !customer?.manager,
            });
            if (!customer?.manager) continue;
            try {
                for (const client of await listClientAccounts({ refreshToken, managerId: customerId })) {
                    const clientId = cleanCustomerId(client.id);
                    if (client.manager || accounts.has(clientId)) continue;
                    accounts.set(clientId, {
                        customerId: formatCustomerId(clientId),
                        name: client.descriptiveName ?? null,
                        currencyCode: client.currencyCode ?? null,
                        manager: false,
                        loginCustomerId: formatCustomerId(customerId),
                        selectable: true,
                    });
                }
            } catch {
                // The manager's clients could not be listed; the manager itself still shows.
            }
        }
        return [...accounts.values()];
    } catch (err) {
        await connection.update({ lastError: err.message, lastErrorAt: new Date() });
        throw toHttp(err);
    }
};

/** { customerId, loginCustomerId? } → { connection, accountError }: the account the connection reports on. */
export const chooseAccount = async (id, body = {}, actor) => {
    const connection = await loadGoogleConnection(id, actor);
    if (!isCustomerId(body.customerId)) throw httpError(400, "customerId must be a 10-digit Google Ads customer id");
    if (body.loginCustomerId && !isCustomerId(body.loginCustomerId)) throw httpError(400, "loginCustomerId must be a 10-digit Google Ads customer id");
    await connection.update({
        externalAccountId: cleanCustomerId(body.customerId),
        config: {
            ...(connection.config ?? {}),
            loginCustomerId: body.loginCustomerId ? cleanCustomerId(body.loginCustomerId) : null,
            customerName: null,
            currencyCode: null,
        },
    });
    const accountError = connection.credentials?.refreshToken ? await readAccount(connection) : null;
    return { connection: presentForMarketing(connection), accountError };
};

/**
 * Forgets the connection's Google sign-in. The token is revoked at Google
 * too — unless another connection is signed in as the same Google user:
 * revoking one token ends the user's whole grant to this app.
 */
export const signOut = async (id, actor) => {
    const connection = await loadGoogleConnection(id, actor);
    const token = openSecret(connection.credentials?.refreshToken);
    const email = connection.config?.googleAccountEmail ?? null;
    // eslint-disable-next-line no-unused-vars
    const { refreshToken, ...credentials } = connection.credentials ?? {};
    // eslint-disable-next-line no-unused-vars
    const { googleAccountEmail, authorizedAt, authorizedById, ...config } = connection.config ?? {};
    await connection.update({ credentials, config, lastError: null, lastErrorAt: null });

    const others = email
        ? (await IntegrationConnection.findAll({ where: { platform: "google_ads" }, attributes: ["id", "credentials", "config"] })).filter(
              (row) => row.id !== connection.id && row.credentials?.refreshToken && row.config?.googleAccountEmail === email
          )
        : [];
    if (token && !others.length) await revokeToken(token);
    logger.info(`Lead connection ${connection.id} (google_ads) signed out of Google by ${actor.name}`);
    return { connection: presentForMarketing(connection) };
};
