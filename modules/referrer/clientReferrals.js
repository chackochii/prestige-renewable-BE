// The people clients named on their feedback form, unfolded from the job
// records they are kept on. No database here, so it can be tested on its own.

const person = (opportunity) =>
    [opportunity.customerFirstName, opportunity.customerLastName].filter(Boolean).join(" ").trim();

/** The client as the office knows them: the business, else the person. */
const clientName = (opportunity) =>
    opportunity.customerLegalName || opportunity.customerTradingName || person(opportunity) || opportunity.number;

/**
 * Unfolds the feedback responses into one entry per person named, newest first.
 * rows: [{ opportunityId, response }]; opportunities: Map id → record (a job that
 * is gone has none, and its people are left out); jobNumbers: Map id → project code.
 */
export const clientReferralsFrom = (rows, opportunities, jobNumbers = new Map()) => {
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
                id: `${opportunityId}-${first + index}`,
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
            }),
        );
    }
    return out.sort((a, b) => String(b.receivedAt ?? "").localeCompare(String(a.receivedAt ?? "")) || a.id.localeCompare(b.id, undefined, { numeric: true }));
};
