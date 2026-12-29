// Referrer directory reads. Management (create/edit, commission details)
// arrives with the referrers module; the lead form only needs the list.
import { Op, QueryTypes } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { idListOf, pagingOf } from "../../../utils/pagination.js";
import { jobNumbersFor } from "../../opportunity/service/opportunityService.js";
import { resolvePublicUnit } from "../../opportunity/service/publicLeadService.js";
import { rowFor, saveRecord } from "../../construction/service/constructionService.js";
import { isPageEnabledForUnit } from "../../page/service/pageService.js";
import { canAccessUnit } from "../../../utils/unitScope.js";
import { clientReferralsFrom, leadIdsOf, linkReferralFrom, referralListFrom } from "../clientReferrals.js";
import { REFERRAL_STATUSES, parseReferralRef, validateReferralLink } from "../referralLink.js";

const { ConstructionJob, LinkReferral, Opportunity, Referrer, sequelize } = db;

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, ...(errors ? { errors } : {}) });
const notFound = () => httpError(404, "Referral not found");

export const listReferrers = ({ status = "active" } = {}) =>
    Referrer.findAll({
        where: status === "all" ? {} : { status },
        attributes: ["id", "organisation", "contactName", "status"],
        order: [["organisation", "ASC"]],
    });

/**
 * The Referrals page's network card, a page at a time: ?status=&businessUnitId=&ids=1,2&page=&pageSize=
 *   → { data: [{ id, organisation, contactName, email, phone, status,
 *        introduced: { leads, byTier: [{ tier, leads, acceptedValue }] } }], total, page, pageSize }.
 * `introduced` is what the referrer has brought the unit, counted in the database (one row per
 * involvement tier, so the page can work out the commission without holding every lead).
 */
export const listReferrersPage = async ({ status = "active", businessUnitId, ids, page, pageSize } = {}) => {
    const unitId = parseId(businessUnitId, "business unit id");
    const paging = pagingOf({ page, pageSize }, { defaultSize: 12, maxSize: 100 });
    const named = ids === undefined || ids === "" ? null : idListOf(ids, 100); // only these referrers (to name the ones on a page of leads)
    const { rows, count } = await Referrer.findAndCountAll({
        where: { ...(status === "all" ? {} : { status }), ...(named ? { id: { [Op.in]: named.length ? named : [0] } } : {}) },
        attributes: ["id", "organisation", "contactName", "email", "phone", "status"],
        order: [["organisation", "ASC"], ["id", "ASC"]],
        limit: paging.limit,
        offset: paging.offset,
    });
    const grouped = rows.length
        ? await Opportunity.findAll({
              where: { businessUnitId: unitId, referrerId: { [Op.in]: rows.map((r) => r.id) } },
              attributes: [
                  "referrerId",
                  "involvementTier",
                  [sequelize.fn("COUNT", sequelize.col("id")), "leads"],
                  [sequelize.fn("COALESCE", sequelize.fn("SUM", sequelize.col("accepted_value")), 0), "acceptedValue"],
              ],
              group: ["referrer_id", "involvement_tier"],
              raw: true,
          })
        : [];
    const byReferrer = new Map();
    for (const g of grouped) {
        const list = byReferrer.get(g.referrerId) ?? [];
        list.push({ tier: g.involvementTier ?? null, leads: Number(g.leads) || 0, acceptedValue: Number(g.acceptedValue) || 0 });
        byReferrer.set(g.referrerId, list);
    }
    const data = rows.map((r) => {
        const byTier = byReferrer.get(r.id) ?? [];
        return { ...r.toJSON(), introduced: { leads: byTier.reduce((sum, t) => sum + t.leads, 0), byTier } };
    });
    return { data, total: count, page: paging.page, pageSize: paging.pageSize };
};

/**
 * Everyone referred to the unit, newest first, a page at a time: the people clients named on
 * their feedback form (Close stage), each with the client who named them, and the people sent
 * in through the shared referral link, each with who sent them as they typed it.
 *   ?businessUnitId=&search=&status=&kind=&page=&pageSize=
 *   → { data: [{ id, kind: "feedback" | "link", name, phone, email, note, receivedAt, source, by,
 *        agreedToContact, rating, client: { opportunityId, number, jobNumber, name, phone, email, site } | null,
 *        referrer: { name, phone, email, isCustomer } | null, status, statusAt, statusBy, lead: { id, number } | null }],
 *       total, clients, viaLink, page, pageSize } (the counts are over everything matching, not just this page).
 *
 * Feedback-form people live on the job's construction record (record.feedback.response.referrals,
 * their follow-up on each one as followUp); link people in link_referrals. Both are unfolded into
 * one list in the database, so the search, the status filter, the count and the page are worked out
 * there. A deleted job leaves the list; the feedback form's sender is shown as it was kept: the
 * client's own form (source "customer") or the office on their behalf (source "staff", `by`).
 */
export const listClientReferrals = async ({ businessUnitId, page, pageSize, search, status, kind } = {}) => {
    const unitId = parseId(businessUnitId, "business unit id");
    const paging = pagingOf({ page, pageSize }, { defaultSize: 12, maxSize: 100 });
    const term = String(search ?? "").trim().slice(0, 100);
    const like = term ? `%${term.replace(/[\\%_]/g, "\\$&")}%` : null;
    const wantedStatus = status ? String(status) : null;
    if (wantedStatus && !REFERRAL_STATUSES.includes(wantedStatus)) throw httpError(400, `status must be one of: ${REFERRAL_STATUSES.join(", ")}`);
    const wantedKind = kind ? String(kind) : null;
    if (wantedKind && !["feedback", "link"].includes(wantedKind)) throw httpError(400, "kind must be feedback or link");

    // One row per person: the feedback responses' referrals unfolded, then the link's people.
    // received_at is an ISO time in UTC on both sides, so the two sort together as text.
    const people = `
        SELECT 'feedback' AS kind, cj.opportunity_id AS opp_id, (r.ord - 1)::int AS idx, NULL::int AS link_id,
               r.value AS referral, (cj.record->'feedback'->'response') - 'referrals' AS response, NULL::jsonb AS link,
               cj.record->'feedback'->'response'->>'at' AS received_at,
               COALESCE(NULLIF(r.value->'followUp'->>'status', ''), 'new') AS status,
               r.value->>'name' AS name, r.value->>'phone' AS phone, r.value->>'email' AS email, r.value->>'note' AS note,
               concat_ws(' ', o.customer_legal_name, o.customer_trading_name, o.customer_first_name, o.customer_last_name,
                         o.number, o.lead_number, o.site_suburb, o.site_state,
                         (SELECT string_agg(pj.code, ' ') FROM projects pj WHERE pj.opportunity_id = o.id)) AS by_text
          FROM construction_jobs cj
          JOIN opportunities o ON o.id = cj.opportunity_id AND o.business_unit_id = :unitId AND o.deleted_at IS NULL
         CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(cj.record->'feedback'->'response'->'referrals') = 'array'
                    THEN cj.record->'feedback'->'response'->'referrals' ELSE '[]'::jsonb END) WITH ORDINALITY AS r(value, ord)
         WHERE cj.business_unit_id = :unitId
        UNION ALL
        SELECT 'link', NULL, NULL, lr.id, NULL, NULL,
               jsonb_build_object('id', lr.id, 'name', lr.name, 'phone', lr.phone, 'email', lr.email, 'note', lr.note,
                                  'referrerName', lr.referrer_name, 'referrerPhone', lr.referrer_phone,
                                  'referrerEmail', lr.referrer_email, 'referrerIsCustomer', lr.referrer_is_customer,
                                  'status', lr.status, 'statusAt', lr.status_at, 'statusBy', lr.status_by,
                                  'leadOpportunityId', lr.lead_opportunity_id, 'createdAt', lr.created_at),
               to_char(lr.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
               lr.status, lr.name, lr.phone, lr.email, lr.note,
               concat_ws(' ', lr.referrer_name, lr.referrer_phone, lr.referrer_email)
          FROM link_referrals lr
         WHERE lr.business_unit_id = :unitId`;
    const matching = `
          FROM (${people}) p
         WHERE (CAST(:like AS text) IS NULL
                OR p.name ILIKE :like OR p.phone ILIKE :like OR p.email ILIKE :like OR p.note ILIKE :like OR p.by_text ILIKE :like)
           AND (CAST(:status AS text) IS NULL OR p.status = :status)
           AND (CAST(:kind AS text) IS NULL OR p.kind = :kind)`;
    const replacements = { unitId, like, status: wantedStatus, kind: wantedKind, limit: paging.limit, offset: paging.offset };
    const [[counted], rows] = await Promise.all([
        sequelize.query(
            `SELECT COUNT(*) AS total, COUNT(DISTINCT p.opp_id) AS clients, COUNT(*) FILTER (WHERE p.kind = 'link') AS "viaLink" ${matching}`,
            { replacements, type: QueryTypes.SELECT },
        ),
        // Newest first; a job's people in the order they were typed.
        sequelize.query(
            `SELECT p.kind, p.opp_id AS "opportunityId", p.idx AS "first", p.referral, p.response, p.link
               ${matching}
              ORDER BY p.received_at COLLATE "C" DESC NULLS LAST, p.kind ASC, p.opp_id ASC, p.idx ASC, p.link_id DESC
              LIMIT :limit OFFSET :offset`,
            { replacements, type: QueryTypes.SELECT },
        ),
    ]);
    const counts = { total: Number(counted?.total) || 0, clients: Number(counted?.clients) || 0, viaLink: Number(counted?.viaLink) || 0 };
    if (!rows.length) return { data: [], ...counts, page: paging.page, pageSize: paging.pageSize };

    const ids = [...new Set(rows.filter((r) => r.kind === "feedback").map((r) => r.opportunityId))];
    const [opportunities, jobNumbers, leads] = await Promise.all([
        ids.length ? Opportunity.findAll({ where: { id: { [Op.in]: ids }, businessUnitId: unitId } }) : [],
        ids.length ? jobNumbersFor(ids) : new Map(),
        leadsById(leadIdsOf(rows), unitId),
    ]);
    const byId = new Map(opportunities.map((o) => [o.id, o]));
    return { data: referralListFrom(rows, byId, jobNumbers, leads), ...counts, page: paging.page, pageSize: paging.pageSize };
};

/** id → { id, number } for the leads people became (in this unit, not deleted). */
const leadsById = async (ids, unitId) => {
    if (!ids.length) return new Map();
    const found = await Opportunity.findAll({ where: { id: { [Op.in]: ids }, businessUnitId: unitId }, attributes: ["id", "number"] });
    return new Map(found.map((o) => [o.id, { id: o.id, number: o.number }]));
};

/**
 * One referred person by their id ("fb-<job id>-<position>" or "link-<id>"), as the list shows
 * them, plus businessUnitId. 404 for an unknown id, a deleted job, or a unit the caller does not work in.
 */
export const getReferral = async (ref, actor) => {
    const parsed = parseReferralRef(ref);
    if (!parsed) throw notFound();
    if (parsed.kind === "link") {
        const row = await LinkReferral.findByPk(parsed.id);
        if (!row || !canAccessUnit(actor, row.businessUnitId)) throw notFound();
        const plain = row.get({ plain: true });
        const leads = await leadsById(leadIdsOf([{ kind: "link", link: plain }]), row.businessUnitId);
        return { ...linkReferralFrom(plain, leads), businessUnitId: row.businessUnitId };
    }
    const opportunity = await Opportunity.findByPk(parsed.opportunityId);
    if (!opportunity || !canAccessUnit(actor, opportunity.businessUnitId)) throw notFound();
    const job = await ConstructionJob.findOne({ where: { opportunityId: opportunity.id } });
    const response = job?.record?.feedback?.response;
    const referral = Array.isArray(response?.referrals) ? response.referrals[parsed.index] : null;
    if (!referral) throw notFound();
    const [jobNumbers, leads] = await Promise.all([
        jobNumbersFor([opportunity.id]),
        leadsById(leadIdsOf([{ kind: "feedback", referral }]), opportunity.businessUnitId),
    ]);
    const [entry] = clientReferralsFrom(
        [{ opportunityId: opportunity.id, first: parsed.index, response: { ...response, referrals: [referral] } }],
        new Map([[opportunity.id, opportunity]]),
        jobNumbers,
        leads,
    );
    return { ...entry, businessUnitId: opportunity.businessUnitId };
};

/**
 * Sets a referred person's follow-up: { status: new | contacted | lead | not_interested }.
 * `leadId` (the Create lead flow) links the lead they became; a later status change keeps
 * that link. → the person, as getReferral gives them.
 */
export const setReferralStatus = async (ref, body = {}, actor, { leadId = null } = {}) => {
    const status = body?.status;
    if (!REFERRAL_STATUSES.includes(status)) throw httpError(400, `status must be one of: ${REFERRAL_STATUSES.join(", ")}`, [{ field: "status", message: "Choose a status." }]);
    const parsed = parseReferralRef(ref);
    if (!parsed) throw notFound();
    const followUp = { status, at: new Date().toISOString(), byId: actor?.id ?? null, by: actor?.name ?? null };

    if (parsed.kind === "link") {
        const row = await LinkReferral.findByPk(parsed.id);
        if (!row || !canAccessUnit(actor, row.businessUnitId)) throw notFound();
        await row.update({ status, statusAt: new Date(followUp.at), statusById: followUp.byId, statusBy: followUp.by, ...(leadId ? { leadOpportunityId: leadId } : {}) });
        return getReferral(ref, actor);
    }

    const opportunity = await Opportunity.findByPk(parsed.opportunityId);
    if (!opportunity || !canAccessUnit(actor, opportunity.businessUnitId)) throw notFound();
    await sequelize.transaction(async (transaction) => {
        const row = await rowFor(opportunity, { transaction, lock: true });
        const feedback = row.record?.feedback;
        const referrals = feedback?.response?.referrals;
        if (!Array.isArray(referrals) || !referrals[parsed.index]) throw notFound();
        const before = referrals[parsed.index].followUp ?? {};
        const next = referrals.map((r, i) => (i === parsed.index ? { ...r, followUp: { ...followUp, leadId: leadId ?? before.leadId ?? null } } : r));
        await saveRecord(row, { ...row.record, feedback: { ...feedback, response: { ...feedback.response, referrals: next } } }, actor, transaction);
    });
    return getReferral(ref, actor);
};

// ---- The shared referral link (/refer), no sign-in ------------------------------------

const BAD_REFERRAL_LINK = "This referral link is not valid. Please use the link you were given, or contact us directly.";
// A second send of the same person by the same referrer within this window is the same referral.
const DUPLICATE_WINDOW_MS = 30 * 60 * 1000;

/** The unit a referral link lands in, resolved as the enquiry link is; refused while its Referrals page is off. */
const referralUnit = async (code) => {
    let unit;
    try {
        unit = await resolvePublicUnit(code);
    } catch (err) {
        if (err.status === 400) throw httpError(400, BAD_REFERRAL_LINK, [{ field: "businessUnit", message: BAD_REFERRAL_LINK }]);
        throw err;
    }
    if (!(await isPageEnabledForUnit(unit.id, "referrers"))) throw httpError(404, "This referral link is not active right now. Please contact us directly.");
    return unit;
};

/** Whose logo the referral page shows, and whether its link works: ?unit= → { businessUnit, brand }. */
export const referralLinkInfo = async (code) => {
    const businessUnit = String(code ?? "").trim().toUpperCase();
    if (businessUnit && !/^[A-Z0-9]{2,10}$/.test(businessUnit)) throw httpError(400, BAD_REFERRAL_LINK, [{ field: "businessUnit", message: BAD_REFERRAL_LINK }]);
    const unit = await referralUnit(businessUnit);
    return { businessUnit: unit.code, brand: unit.brand };
};

/**
 * Someone names the people they would like to refer (see referralLink.validateReferralLink
 * for the body). One link_referrals row per person, status "new"; nobody is alerted (staff
 * check the Referrals page). → { received } (how many people were taken).
 */
export const submitReferralLink = async (body = {}) => {
    const { errors, honeypot, fields } = validateReferralLink(body);
    // Bots fill every input; people never see the honeypot. Pretend it worked.
    if (honeypot) return { received: fields.people.length };
    if (errors.length) throw httpError(400, errors[0].message, errors);
    const unit = await referralUnit(fields.businessUnit);
    const { referrer } = fields;

    return sequelize.transaction(async (transaction) => {
        // Two sends at once (a double click) queue here, so the second finds the first one's rows.
        await sequelize.query("SELECT pg_advisory_xact_lock(hashtext('link_referrals'), :unitId)", { replacements: { unitId: unit.id }, transaction });
        const recent = await LinkReferral.findAll({
            where: { businessUnitId: unit.id, referrerPhone: referrer.phone, createdAt: { [Op.gte]: new Date(Date.now() - DUPLICATE_WINDOW_MS) } },
            attributes: ["name"],
            transaction,
        });
        const seen = new Set(recent.map((r) => r.name.toLowerCase()));
        const fresh = fields.people.filter((p) => {
            const key = p.name.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        if (fresh.length)
            await LinkReferral.bulkCreate(
                fresh.map((p) => ({
                    businessUnitId: unit.id,
                    referrerName: referrer.name,
                    referrerPhone: referrer.phone,
                    referrerEmail: referrer.email,
                    referrerIsCustomer: referrer.isCustomer,
                    ...p,
                    status: "new",
                })),
                { transaction },
            );
        return { received: fields.people.length };
    });
};
