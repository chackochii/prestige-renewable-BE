import jwt from "jsonwebtoken";

// Signing/verification for the auth layer. The token carries only the user id
// (sub) — roles and status are re-read from the database on every request by
// the tokenValidator middleware, so a role change or account disable takes
// effect immediately instead of when the token expires.

const secret = () => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET env var is not set");
    return process.env.JWT_SECRET;
};

export const signToken = (user) =>
    jwt.sign({ sub: String(user.id) }, secret(), {
        expiresIn: process.env.JWT_EXPIRES_IN || "1d",
    });

// Short-lived token that can only fetch one file (scope, kind and doc claims
// are checked by tokenValidator / the download handler). Lets <img> and links
// load protected files without putting the session token in a URL. `kind`
// keeps the two file stores apart: a token for document #5 cannot open
// collaboration attachment #5.
export const signDownloadToken = (user, fileId, kind = "document") =>
    jwt.sign({ sub: String(user.id), scope: "download", kind, doc: Number(fileId) }, secret(), {
        expiresIn: process.env.DOWNLOAD_TOKEN_EXPIRES_IN || "2h",
    });

// Short-lived token for the notification stream. EventSource cannot set an
// Authorization header, so the browser fetches this over the normal API and
// puts it in the stream URL; it opens nothing else (scope is checked by
// tokenValidator against the route's declared scope).
export const signStreamToken = (user) =>
    jwt.sign({ sub: String(user.id), scope: "stream" }, secret(), {
        expiresIn: process.env.STREAM_TOKEN_EXPIRES_IN || "12h",
    });

export const verifyToken = (token) => jwt.verify(token, secret());

// The OAuth `state` for signing a Google Ads connection in to Google: who
// started it and for which connection. Google hands it back on the callback;
// the person who started must also be the one who finishes (POST
// /google-ads/complete checks sub against the session), so a sign-in started
// by one user can never be finished into another's connection. As a bearer
// token it opens nothing — tokenValidator refuses scoped tokens on every route
// that did not declare the scope, and none declares this one.
export const GOOGLE_ADS_OAUTH_SCOPE = "google_ads_oauth";
export const signGoogleAdsState = (user, { connectionId, returnPath }) =>
    jwt.sign({ sub: String(user.id), scope: GOOGLE_ADS_OAUTH_SCOPE, connectionId: Number(connectionId), returnPath }, secret(), {
        expiresIn: "15m",
    });

// A token that can only finish setting up a PIN: issued when someone signs in
// with the temporary PIN an administrator gave them. It opens GET /users/me
// and POST /users/me/pin (which answers with a full session token) and nothing
// else — tokenValidator refuses it on every other route.
export const PIN_SETUP_SCOPE = "pin_setup";
export const signPinSetupToken = (user) =>
    jwt.sign({ sub: String(user.id), scope: PIN_SETUP_SCOPE }, secret(), {
        expiresIn: process.env.PIN_SETUP_TOKEN_EXPIRES_IN || "30m",
    });

// The same for a password: issued when someone signs in with the temporary
// password an administrator set (adding them, or a reset). It opens
// GET /users/me and POST /users/me/password (which answers with a full session
// token) and nothing else.
export const PASSWORD_SETUP_SCOPE = "password_setup";
export const signPasswordSetupToken = (user) =>
    jwt.sign({ sub: String(user.id), scope: PASSWORD_SETUP_SCOPE }, secret(), {
        expiresIn: process.env.PASSWORD_SETUP_TOKEN_EXPIRES_IN || "30m",
    });
