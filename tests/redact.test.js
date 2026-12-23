import test from "node:test";
import assert from "node:assert/strict";
import { redactUrl } from "../utils/redact.js";

// A URL that carries a credential must never reach a log.
const PUBLIC_LINKS = [
    "/api/public/proposals/TOK/file",
    "/api/public/purchase-orders/TOK/respond",
    "/api/public/crew-pre-start/TOK/swms",
    "/api/public/crew-form/TOK/photos/5",
    "/api/public/customer-dates/TOK",
    "/api/public/invoice/TOK/receipt",
    "/api/public/client-documents/TOK/file",
    "/api/public/feedback/TOK",
    "/api/public/site-visits/TOK/photos/2",
    "/api/site-visits/TOK",
];

test("every public link has its token replaced", () => {
    for (const url of PUBLIC_LINKS) {
        const out = redactUrl(url);
        assert.ok(!out.includes("TOK"), `${url} leaked: ${out}`);
        assert.ok(out.includes("REDACTED"), out);
    }
});

test("the rest of the path is kept so the log is still useful", () => {
    assert.equal(redactUrl("/api/public/crew-form/TOK/photos/5"), "/api/public/crew-form/REDACTED/photos/5");
    assert.equal(redactUrl("/api/public/proposals/TOK/respond?x=1"), "/api/public/proposals/REDACTED/respond?x=1");
});

test("query-string credentials are replaced", () => {
    assert.equal(redactUrl("/api/opportunities/5/documents/3/file?token=a.b.c"), "/api/opportunities/5/documents/3/file?token=REDACTED");
    assert.equal(redactUrl("/api/google-ads/callback?code=abc&state=xyz"), "/api/google-ads/callback?code=REDACTED&state=REDACTED");
});

test("ordinary ids are left alone, including a private purchase-orders route", () => {
    assert.equal(redactUrl("/api/inventory/purchase-orders/12"), "/api/inventory/purchase-orders/12");
    assert.equal(redactUrl("/api/opportunities/31/approvals"), "/api/opportunities/31/approvals");
    assert.equal(redactUrl(undefined), "");
});
