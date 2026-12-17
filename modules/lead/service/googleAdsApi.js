// Google Ads API (REST) and the Google OAuth that opens it — the calls the
// lead inbox and the marketing module need, and nothing else.
//
// Server settings (.env):
//   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REDIRECT_URI — the OAuth
//     client ("Web application"; the redirect URI must be registered on it
//     exactly: http(s)://<api>/api/google-ads/callback).
//   GOOGLE_ADS_DEVELOPER_TOKEN — sent on every Ads API call; Google Ads
//     answers nothing without it (manager account → Tools → API Center).
//   GOOGLE_ADS_CUSTOMER_ID — the account a connection reports on when it
//     names none; GOOGLE_ADS_LOGIN_CUSTOMER_ID — the manager account it is
//     reached through, when it is.
//   GOOGLE_ADS_API_VERSION — default v26 (v22 was switched off in Oct 2026;
//     each major version lives about a year).
//
// A connection signed in to Google keeps the refresh token (sealed,
// utils/secretBox) in credentials.refreshToken; access tokens are fetched
// from it as needed and kept in memory until shortly before they expire.
import crypto from "node:crypto";
import { oneLine } from "../../../utils/text.js";
import { open as openSecret } from "../../../utils/secretBox.js";

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const ADS_API_URL = "https://googleads.googleapis.com";
// adwords: the Ads API. openid + email: which Google account signed in, shown on the screen.
const SCOPES = ["https://www.googleapis.com/auth/adwords", "openid", "email"];
const TIMEOUT_MS = 30000;
const MAX_PAGES = 20; // 10,000 rows a page

export class GoogleAdsError extends Error {
    constructor(message, { status = 502, httpStatus = null } = {}) {
        super(message);
        this.name = "GoogleAdsError";
        // 401 = the sign-in is the problem (revoked, expired, no access to the
        // account); 409 = the server is missing a setting. Callers turn both
        // into "fix the connection" rather than "try later".
        this.status = status;
        this.httpStatus = httpStatus;
    }
}

const env = (name) => String(process.env[name] ?? "").trim();

export const apiVersion = () => env("GOOGLE_ADS_API_VERSION") || "v26";

/** "102-508-4866" → "1025084866". */
export const cleanCustomerId = (value) => String(value ?? "").replace(/[\s-]/g, "");
export const isCustomerId = (value) => /^\d{10}$/.test(cleanCustomerId(value));
/** "1025084866" → "102-508-4866", how Google Ads shows it. */
export const formatCustomerId = (value) => {
    const id = cleanCustomerId(value);
    return /^\d{10}$/.test(id) ? `${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}` : id || null;
};

const envCustomerId = (name) => (isCustomerId(env(name)) ? cleanCustomerId(env(name)) : null);
export const defaultCustomerId = () => envCustomerId("GOOGLE_ADS_CUSTOMER_ID");
export const defaultLoginCustomerId = () => envCustomerId("GOOGLE_ADS_LOGIN_CUSTOMER_ID");

const oauthClient = () => ({
    clientId: env("GOOGLE_CLIENT_ID"),
    clientSecret: env("GOOGLE_CLIENT_SECRET"),
    redirectUri: env("GOOGLE_REDIRECT_URI"),
});

/** Whether the OAuth client is set (and not the "your_client_id" placeholder). */
export const isOAuthConfigured = () => {
    const { clientId, clientSecret, redirectUri } = oauthClient();
    return Boolean(clientId && clientSecret && redirectUri) && !/^your_/i.test(clientId) && !/^your_/i.test(clientSecret);
};

export const isDeveloperTokenSet = () => Boolean(env("GOOGLE_ADS_DEVELOPER_TOKEN"));

/** What the screen shows about the server's Google Ads settings. Never a secret. */
export const googleAdsSetup = () => ({
    oauthConfigured: isOAuthConfigured(),
    developerTokenSet: isDeveloperTokenSet(),
    redirectUri: oauthClient().redirectUri || null,
    apiVersion: apiVersion(),
    defaultCustomerId: formatCustomerId(defaultCustomerId()),
    defaultLoginCustomerId: formatCustomerId(defaultLoginCustomerId()),
});

/**
 * Who and what a connection calls Google Ads as → { refreshToken, customerId, loginCustomerId }.
 * The account is the connection's own (externalAccountId), else GOOGLE_ADS_CUSTOMER_ID.
 */
export const googleAuthOf = (connection) => ({
    refreshToken: openSecret(connection?.credentials?.refreshToken) || null,
    customerId: isCustomerId(connection?.externalAccountId) ? cleanCustomerId(connection.externalAccountId) : defaultCustomerId(),
    loginCustomerId: isCustomerId(connection?.config?.loginCustomerId)
        ? cleanCustomerId(connection.config.loginCustomerId)
        : defaultLoginCustomerId(),
});

// ---- OAuth ------------------------------------------------------------------

/** Google's consent page. offline + consent: a refresh token comes back every time, not only the first. */
export const authorizeUrl = (state) => {
    const { clientId, redirectUri } = oauthClient();
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: SCOPES.join(" "),
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "true",
        state,
    }).toString();
    return url.toString();
};

const postForm = async (url, form, what) => {
    let response;
    try {
        response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
            body: new URLSearchParams(form),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (err) {
        throw new GoogleAdsError(`Google did not answer (${what}): ${err.name === "TimeoutError" ? "timed out" : err.message}`);
    }
    const text = await response.text();
    let body = null;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        body = null;
    }
    if (!response.ok) {
        const detail = body?.error_description || body?.error || oneLine(text, 200) || `answered ${response.status}`;
        // invalid_grant: the refresh token was revoked or expired, or the code was already used.
        const status = body?.error === "invalid_grant" || response.status === 401 ? 401 : response.status === 400 ? 400 : 502;
        throw new GoogleAdsError(`Google sign-in (${what}): ${oneLine(detail, 300)}`, { status, httpStatus: response.status });
    }
    return body ?? {};
};

const emailFromIdToken = (idToken) => {
    try {
        const payload = JSON.parse(Buffer.from(String(idToken).split(".")[1], "base64url").toString("utf8"));
        return typeof payload?.email === "string" ? payload.email : null;
    } catch {
        return null;
    }
};

/**
 * The callback's one-time code → { refreshToken, email, scope }. The id token
 * comes straight from Google's token endpoint over TLS, so its email is read
 * without checking the signature.
 */
export const exchangeCode = async (code) => {
    const { clientId, clientSecret, redirectUri } = oauthClient();
    const body = await postForm(
        TOKEN_URL,
        { code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" },
        "code exchange"
    );
    return { refreshToken: body.refresh_token ?? null, email: emailFromIdToken(body.id_token), scope: body.scope ?? "" };
};

// One access token per refresh token, kept until a minute before it expires (they live an hour).
const accessTokens = new Map(); // sha256(refresh token) → { token, expiresAt }
const accessTokenFor = async (refreshToken) => {
    const key = crypto.createHash("sha256").update(refreshToken).digest("hex");
    const cached = accessTokens.get(key);
    if (cached && cached.expiresAt > Date.now() + 60000) return cached.token;
    const { clientId, clientSecret } = oauthClient();
    const body = await postForm(
        TOKEN_URL,
        { refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret, grant_type: "refresh_token" },
        "token refresh"
    );
    if (!body.access_token) throw new GoogleAdsError("Google sign-in: no access token came back", { status: 401 });
    accessTokens.set(key, { token: body.access_token, expiresAt: Date.now() + Number(body.expires_in ?? 3600) * 1000 });
    return body.access_token;
};

/** Revokes the sign-in at Google. An already revoked or expired token is not an error. */
export const revokeToken = async (refreshToken) => {
    if (!refreshToken) return;
    accessTokens.delete(crypto.createHash("sha256").update(refreshToken).digest("hex"));
    try {
        await postForm(REVOKE_URL, { token: refreshToken }, "revoke");
    } catch {
        // Revoked already, or Google is unreachable — either way it is gone from here.
    }
};

// ---- Ads API ----------------------------------------------------------------

// A GoogleAdsFailure lists each error with a code and a message; the first message says it best.
const failureMessage = (body, text, status) => {
    for (const detail of body?.error?.details ?? [])
        for (const error of detail?.errors ?? []) {
            const code = error?.errorCode ? Object.values(error.errorCode)[0] : null;
            if (error?.message) return code ? `${error.message} (${code})` : error.message;
        }
    return body?.error?.message || oneLine(text, 200) || `answered ${status}`;
};

const adsRequest = async (path, { refreshToken, loginCustomerId = null, method = "GET", body = null }) => {
    if (!isOAuthConfigured())
        throw new GoogleAdsError("GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI are not all set on the server", { status: 409 });
    if (!isDeveloperTokenSet())
        throw new GoogleAdsError(
            "GOOGLE_ADS_DEVELOPER_TOKEN is not set on the running server — Google Ads answers no API call without it (Google Ads manager account → Tools → API Center). Just added it to .env? Restart the backend: .env is read at start-up",
            { status: 409 }
        );
    if (!refreshToken) throw new GoogleAdsError("This connection is not signed in to Google", { status: 409 });

    const headers = {
        Authorization: `Bearer ${await accessTokenFor(refreshToken)}`,
        "developer-token": env("GOOGLE_ADS_DEVELOPER_TOKEN"),
        Accept: "application/json",
    };
    if (loginCustomerId) headers["login-customer-id"] = cleanCustomerId(loginCustomerId);
    if (body) headers["Content-Type"] = "application/json";

    let response;
    try {
        response = await fetch(`${ADS_API_URL}/${apiVersion()}/${path}`, {
            method,
            headers,
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (err) {
        throw new GoogleAdsError(`Google Ads did not answer: ${err.name === "TimeoutError" ? "timed out" : err.message}`);
    }
    const text = await response.text();
    let parsed = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        parsed = null;
    }
    if (!response.ok) {
        const status = [401, 403].includes(response.status) ? 401 : response.status === 404 ? 404 : response.status === 400 ? 400 : 502;
        throw new GoogleAdsError(`Google Ads: ${oneLine(failureMessage(parsed, text, response.status), 400)}`, { status, httpStatus: response.status });
    }
    return parsed ?? {};
};

/** The account ids the signed-in Google user can open directly → ["1234567890", …]. */
export const listAccessibleCustomers = async ({ refreshToken }) => {
    const body = await adsRequest("customers:listAccessibleCustomers", { refreshToken });
    return (body.resourceNames ?? []).map((name) => String(name).split("/")[1]).filter(isCustomerId);
};

/** A GAQL query, every page of it → [row] (REST rows are camelCase: { campaign: { id, name }, metrics: { costMicros } }). */
export const search = async ({ refreshToken, customerId, loginCustomerId = null, query }) => {
    if (!isCustomerId(customerId)) throw new GoogleAdsError("No Google Ads account is chosen for this connection", { status: 409 });
    const rows = [];
    let pageToken = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const body = await adsRequest(`customers/${cleanCustomerId(customerId)}/googleAds:search`, {
            refreshToken,
            loginCustomerId,
            method: "POST",
            body: { query, ...(pageToken ? { pageToken } : {}) },
        });
        rows.push(...(body.results ?? []));
        pageToken = body.nextPageToken || null;
        if (!pageToken) break;
    }
    return rows;
};

/** The account's name, currency and time zone; manager=true for a manager (MCC) account. */
export const getCustomer = async (auth) => {
    const [row] = await search({
        ...auth,
        query: "SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager FROM customer LIMIT 1",
    });
    return row?.customer ?? null;
};

/** A manager account's client accounts, one level down → [{ id, descriptiveName, currencyCode, manager }]. */
export const listClientAccounts = async ({ refreshToken, managerId }) => {
    const rows = await search({
        refreshToken,
        customerId: managerId,
        loginCustomerId: managerId,
        query:
            "SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code, customer_client.manager, customer_client.status " +
            "FROM customer_client WHERE customer_client.level = 1",
    });
    return rows.map((row) => row.customerClient).filter(Boolean);
};

/** "customers/1/campaigns/22" → "22"; an ad "customers/1/adGroupAds/3~44" → "44". */
export const idFromResource = (resourceName) => {
    const last = String(resourceName ?? "").split("/").pop();
    return last ? last.split("~").pop() || null : null;
};

/** micros → currency units, two decimals. */
export const fromMicros = (micros) => Math.round(Number(micros ?? 0) / 10000) / 100;

/** A Date → "YYYY-MM-DD" (UTC) for GAQL date filters. */
export const gaqlDate = (date) => new Date(date).toISOString().slice(0, 10);
/** A Date → "YYYY-MM-DD HH:MM:SS" (UTC) for GAQL date-time filters. */
export const gaqlDateTime = (date) => new Date(date).toISOString().slice(0, 19).replace("T", " ");
