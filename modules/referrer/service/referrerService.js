// Referrer directory reads. Management (create/edit, commission details)
// arrives with the referrers module; the lead form only needs the list.
import { Op, QueryTypes } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { idListOf, pagingOf } from "../../../utils/pagination.js";
import { jobNumbersFor } from "../../opportunity/service/opportunityService.js";
import { clientReferralsFrom } from "../clientReferrals.js";

const { Opportunity, Referrer, sequelize } = db;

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
 * The people clients named on their feedback form (Close stage), newest first,
 * each with the client who named them: [{ id, name, phone, email, note,
 * receivedAt, source, by, agreedToContact, rating, client: { opportunityId,
 * number, jobNumber, name, phone, email, site } }].
 *
 * They live on the job's construction record (record.feedback.response.referrals),
 * unfolded in the database a page at a time: ?businessUnitId=&search=&page=&pageSize=
 * → { data: [one page], total, clients, page, pageSize } (total / clients over everything matching). A job that has been deleted
 * leaves the list, and the person the form was filled in by is shown as it was
 * kept: the client's own form (source "customer") or the office on their
 * behalf (source "staff", `by`).
 */
export const listClientReferrals = async ({ businessUnitId, page, pageSize, search } = {}) => {
    const unitId = parseId(businessUnitId, "business unit id");
    const paging = pagingOf({ page, pageSize }, { defaultSize: 12, maxSize: 100 });
    const term = String(search ?? "").trim().slice(0, 100);
    const like = term ? `%${term.replace(/[\\%_]/g, "\\$&")}%` : null;
    // One row per person named: the feedback response's referrals, unfolded in the database, so the
    // search, the count and the page are all worked out there. A deleted job leaves the list.
    const unfolded = `
          FROM construction_jobs cj
          JOIN opportunities o ON o.id = cj.opportunity_id AND o.business_unit_id = :unitId AND o.deleted_at IS NULL
         CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(cj.record->'feedback'->'response'->'referrals') = 'array'
                    THEN cj.record->'feedback'->'response'->'referrals' ELSE '[]'::jsonb END) WITH ORDINALITY AS r(value, ord)
         WHERE cj.business_unit_id = :unitId
           AND (CAST(:like AS text) IS NULL
                OR r.value->>'name' ILIKE :like OR r.value->>'phone' ILIKE :like OR r.value->>'email' ILIKE :like OR r.value->>'note' ILIKE :like
                OR o.customer_legal_name ILIKE :like OR o.customer_trading_name ILIKE :like
                OR concat_ws(' ', o.customer_first_name, o.customer_last_name) ILIKE :like
                OR o.number ILIKE :like OR concat_ws(' ', o.site_suburb, o.site_state) ILIKE :like
                OR EXISTS (SELECT 1 FROM projects pj WHERE pj.opportunity_id = o.id AND pj.code ILIKE :like))`;
    const replacements = { unitId, like, limit: paging.limit, offset: paging.offset };
    const [[counted], rows] = await Promise.all([
        sequelize.query(`SELECT COUNT(*) AS total, COUNT(DISTINCT cj.opportunity_id) AS clients ${unfolded}`, { replacements, type: QueryTypes.SELECT }),
        // Newest feedback first, a job's people in the order they were typed.
        sequelize.query(
            `SELECT cj.opportunity_id AS "opportunityId", (r.ord - 1)::int AS "first", r.value AS referral,
                    (cj.record->'feedback'->'response') - 'referrals' AS response
               ${unfolded}
              ORDER BY (cj.record->'feedback'->'response'->>'at') COLLATE "C" DESC NULLS LAST, cj.opportunity_id ASC, r.ord ASC
              LIMIT :limit OFFSET :offset`,
            { replacements, type: QueryTypes.SELECT },
        ),
    ]);
    const total = Number(counted?.total) || 0;
    const clients = Number(counted?.clients) || 0;
    if (!rows.length) return { data: [], total, clients, page: paging.page, pageSize: paging.pageSize };

    const ids = [...new Set(rows.map((r) => r.opportunityId))];
    const opportunities = new Map((await Opportunity.findAll({ where: { id: { [Op.in]: ids }, businessUnitId: unitId } })).map((o) => [o.id, o]));
    const jobNumbers = await jobNumbersFor(ids);
    const people = rows.map(({ opportunityId, first, referral, response }) => ({ opportunityId, first, response: { ...response, referrals: [referral] } }));
    return { data: clientReferralsFrom(people, opportunities, jobNumbers), total, clients, page: paging.page, pageSize: paging.pageSize };
};
