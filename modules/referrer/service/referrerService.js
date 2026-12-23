// Referrer directory reads. Management (create/edit, commission details)
// arrives with the referrers module; the lead form only needs the list.
import { Op, QueryTypes } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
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
 * The people clients named on their feedback form (Close stage), newest first,
 * each with the client who named them: [{ id, name, phone, email, note,
 * receivedAt, source, by, agreedToContact, rating, client: { opportunityId,
 * number, jobNumber, name, phone, email, site } }].
 *
 * They live on the job's construction record (record.feedback.response.referrals),
 * so the unit's records are read and unfolded here. A job that has been deleted
 * leaves the list, and the person the form was filled in by is shown as it was
 * kept: the client's own form (source "customer") or the office on their
 * behalf (source "staff", `by`).
 */
export const listClientReferrals = async ({ businessUnitId } = {}) => {
    const unitId = parseId(businessUnitId, "business unit id");
    const rows = await sequelize.query(
        `SELECT cj.opportunity_id AS "opportunityId", cj.record->'feedback'->'response' AS response
           FROM construction_jobs cj
          WHERE cj.business_unit_id = :unitId
            AND jsonb_typeof(cj.record->'feedback'->'response'->'referrals') = 'array'
            AND jsonb_array_length(cj.record->'feedback'->'response'->'referrals') > 0`,
        { replacements: { unitId }, type: QueryTypes.SELECT },
    );
    if (!rows.length) return [];

    const ids = rows.map((r) => r.opportunityId);
    const opportunities = new Map(
        (await Opportunity.findAll({ where: { id: { [Op.in]: ids }, businessUnitId: unitId } })).map((o) => [o.id, o]),
    );
    const jobNumbers = await jobNumbersFor(ids);

    return clientReferralsFrom(rows, opportunities, jobNumbers);
};
