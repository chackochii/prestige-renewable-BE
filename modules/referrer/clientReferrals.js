// The people referred to us, as the Referrals page lists them: those clients
// named on their feedback form (unfolded from the job records they are kept
// on) and those sent in through the shared referral link. No database here,
// so it can be tested on its own.
import { REFERRAL_STATUSES, feedbackRef, linkRef } from "./referralLink.js";

const person = (opportunity) =>
    [opportunity.customerFirstName, opportunity.customerLastName].filter(Boolean).join(" ").trim();

/** The client as the office knows them: the business, else the person. */
const clientName = (opportunity) =>
    opportunity.customerLegalName || opportunity.customerTradingName || person(opportunity) || opportunity.number;

/** Follow-up as the list shows it: a status (new until someone sets one), when and by whom, and the lead it became. */
const followUpOf = ({ status, at, by, leadId }, leads) => ({
    status: REFERRAL_STATUSES.includes(status) ? status : "new",
    statusAt: at ?? null,
    statusBy: by || null,
    // A lead that has since been deleted is not linked.
    lead: (leadId && leads.get(Number(leadId))) || null,
});

/**
 * Unfolds the feedback responses into one entry per person named, newest first.
 * rows: [{ opportunityId, response, first? }]; opportunities: Map id → record (a job that
 * is gone has none, and its people are left out); jobNumbers: Map id → project code;
 * leads: Map id → { id, number } for the leads people became.
 */
export const clientReferralsFrom = (rows, opportunities, jobNumbers = new Map(), leads = new Map()) => {
    const out = [];
    // `first`: where in the job's list its first person here stands, when the rows hold only some of them (a page).
    for (const { opportunityId, response, first = 0 } of rows) {
        const opportunity = opportunities.get(opportunityId);
        if (!opportunity || !response) continue;
        const client = {
            opportunityId,
            number: opportunity.number,
            jobNumber: jobNumbers.get(opportunityId) ?? null,
            name: clientName(opportunity),
            phone: opportunity.customerPhone || null,
            email: opportunity.customerEmail || null,
            site: [opportunity.siteSuburb, opportunity.siteState].filter(Boolean).join(" ") || null,
        };
        (response.referrals ?? []).forEach((r, index) =>
            out.push({
                id: feedbackRef(opportunityId, first + index),
                kind: "feedback",
                name: r.name,
                phone: r.phone || null,
                email: r.email || null,
                note: r.note || null,
                receivedAt: response.at ?? null,
                source: response.source ?? "customer",
                by: response.by || null,
                agreedToContact: response.referralConsent === true,
                rating: response.rating ?? null,
                client,
                referrer: null,
                ...followUpOf(r.followUp ?? {}, leads),
            }),
        );
    }
    return out.sort((a, b) => String(b.receivedAt ?? "").localeCompare(String(a.receivedAt ?? "")) || a.id.localeCompare(b.id, undefined, { numeric: true }));
};

/** One person sent in through the shared link (a link_referrals row, plain), as the list shows them. */
export const linkReferralFrom = (row, leads = new Map()) => ({
    id: linkRef(row.id),
    kind: "link",
    name: row.name,
    phone: row.phone || null,
    email: row.email || null,
    note: row.note || null,
    receivedAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    source: "link",
    by: null,
    agreedToContact: true, // the link's form will not send without it
    rating: null,
    client: null,
    referrer: {
        name: row.referrerName,
        phone: row.referrerPhone || null,
        email: row.referrerEmail || null,
        isCustomer: row.referrerIsCustomer ?? null,
    },
    ...followUpOf({ status: row.status, at: row.statusAt ? new Date(row.statusAt).toISOString() : null, by: row.statusBy, leadId: row.leadOpportunityId }, leads),
});

/**
 * A page of the mixed list, in the order the rows come (the database sorts it):
 * rows: [{ kind: "feedback", opportunityId, first, referral, response } | { kind: "link", link }].
 * A feedback row whose job is gone is left out.
 */
export const referralListFrom = (rows, opportunities, jobNumbers = new Map(), leads = new Map()) =>
    rows.flatMap((row) =>
        row.kind === "link"
            ? [linkReferralFrom(row.link, leads)]
            : clientReferralsFrom([{ opportunityId: row.opportunityId, first: row.first, response: { ...row.response, referrals: [row.referral] } }], opportunities, jobNumbers, leads),
    );

/** The lead ids a page of rows names, to look their numbers up in one query. */
export const leadIdsOf = (rows) => [
    ...new Set(
        rows
            .map((row) => (row.kind === "link" ? row.link?.leadOpportunityId : row.referral?.followUp?.leadId))
            .map(Number)
            .filter((id) => Number.isInteger(id) && id > 0),
    ),
];
