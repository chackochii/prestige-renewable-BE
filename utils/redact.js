// Some routes carry a credential in the URL because the browser cannot set a
// header on them: <img>/<a> links to files and the EventSource notification
// stream take it as ?token=…, and the public site-visit form carries its token
// in the path. A URL like that must never reach a log — request logs, error
// logs and anything shipped to a log platform are read by more people, and kept
// far longer, than the token's own lifetime.
//
// Anything that logs a URL should pass it through here first.

// code/state: the Google OAuth callback (/api/google-ads/callback) carries a one-time code.
const SENSITIVE_PARAMS = ["token", "access_token", "password", "secret", "key", "signature", "code", "state"];
const QUERY_PATTERN = new RegExp(`([?&](?:${SENSITIVE_PARAMS.join("|")})=)[^&\\s]+`, "gi");

// Path segments that are themselves the credential. Every customer-, crew- and
// supplier-facing link under /api/public carries its token in the path:
// proposals, supplier purchase orders, the crew's pre-start pack and job form,
// the customer's dates and invoice pages, shared client documents and the
// feedback form. (Anchored to /public/ because /inventory/purchase-orders/1 is
// an ordinary id.) The site-visit form is matched wherever it is mounted.
const PUBLIC_LINKS = ["proposals", "purchase-orders", "crew-pre-start", "crew-form", "customer-dates", "invoice", "client-documents", "feedback", "site-visits"];
const PATH_PATTERN = new RegExp(`(\\/public\\/(?:${PUBLIC_LINKS.join("|")})\\/|\\/site-visits\\/)[^/?#\\s]+`, "gi");

/** The URL with any credential-bearing query value or path segment replaced. */
export const redactUrl = (url) =>
    String(url ?? "")
        .replace(QUERY_PATTERN, "$1REDACTED")
        .replace(PATH_PATTERN, "$1REDACTED");

export default redactUrl;
