// The Home page's figures for one business unit, counted by the database so
// they cover every record, with just the few records each card lists.
import { Op } from "sequelize";
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { readableStages } from "./stageAccess.js";

const { Opportunity, sequelize } = db;
const httpError = (status, message) => Object.assign(new Error(message), { status });

const DAY = 86400000;
const AT_RISK_DAYS = 2; // due within this is "at risk" (the frontend's slaStatus)
const LISTED = 6; // Needs Attention shows at most this many
const MINE_LISTED = 200; // the caller's own jobs that Waiting For looks through, newest first
const newest = [["createdAt", "DESC"], ["id", "DESC"]];

/**
 * GET /opportunities/summary?businessUnitId=&closedSince=&idleDays= — only the
 * stages the person may read are counted or returned.
 *   closedSince  start of "this month" as the unit counts it (ISO date-time)
 *   idleDays     how long a job may sit at approvals before it needs attention
 * → { counts: { leads, pipeline, overdue, mine, closed, byStage: { stage: n }, health },
 *     mine: the caller's own active jobs (counts.mine is all of them; at most
 *     200 are listed), activity: the last 7 updated,
 *     attention: { overdue, nextAction, idle, qualified } }
 */
export const homeSummary = async (query = {}, actor) => {
    const businessUnitId = parseId(query.businessUnitId, "business unit id");
    const closedSince = new Date(query.closedSince);
    if (Number.isNaN(closedSince.getTime())) throw httpError(400, "closedSince must be a date");
    const idleDays = Math.max(0, Number(query.idleDays) || 0);
    const allowed = await readableStages(actor);
    const now = new Date();

    const inUnit = { businessUnitId, stage: { [Op.in]: allowed.length ? allowed : [0] } };
    const active = { ...inUnit, lifecycle: "Active" };
    // Every extra condition is ANDed on, so none of them can widen the stages above.
    const among = (base, ...conditions) => ({ [Op.and]: [base, ...conditions] });
    const notOverdue = { [Op.or]: [{ slaDueAt: null }, { slaDueAt: { [Op.gte]: now } }] };
    const me = Number(actor.id);
    const idleBefore = new Date(now.getTime() - (idleDays + 1) * DAY);
    const list = (where, limit = LISTED, order = newest) => Opportunity.findAll({ where, order, limit });

    const at = (date) => sequelize.escape(date);
    const ownActive = among(active, { [Op.or]: [{ leadOwnerId: me }, { estimatorId: me }, { salespersonId: me }, { deliveryOwnerId: me }] });
    const [perStage, mineCount, mine, closed, activity, overdue, nextAction, idle, qualified] = await Promise.all([
        Opportunity.findAll({
            where: active,
            attributes: [
                "stage",
                [sequelize.literal("COUNT(*)"), "count"],
                [sequelize.literal(`COUNT(*) FILTER (WHERE sla_due_at < ${at(now)})`), "overdue"],
                [sequelize.literal(`COUNT(*) FILTER (WHERE sla_due_at >= ${at(now)} AND sla_due_at <= ${at(new Date(now.getTime() + AT_RISK_DAYS * DAY))})`), "atRisk"],
            ],
            group: ["stage"],
            raw: true,
        }),
        Opportunity.count({ where: ownActive }),
        list(ownActive, MINE_LISTED),
        Opportunity.count({
            where: among(inUnit, { lifecycle: { [Op.in]: ["Won", "Closed"] } }, { [Op.or]: [{ closedAt: { [Op.gte]: closedSince } }, { closedAt: null, updatedAt: { [Op.gte]: closedSince } }] }),
        }),
        list(inUnit, 7, [["updatedAt", "DESC"], ["id", "DESC"]]),
        list(among(active, { slaDueAt: { [Op.lt]: now } })),
        // A date with no time: overdue from the start of that day (UTC), as the screens read it.
        list(among(active, { stage: 1 }, { nextActionDueAt: { [Op.lte]: now.toISOString().slice(0, 10) } }, notOverdue)),
        list(among(active, { stage: 5 }, notOverdue, { updatedAt: { [Op.lte]: idleBefore } })),
        list(among(active, { stage: 1 }, { qualification: "qualified" })),
    ]);

    const counts = { leads: 0, pipeline: 0, overdue: 0, mine: mineCount, closed, byStage: {}, health: { success: 0, warning: 0, danger: 0 } };
    for (const row of perStage) {
        const stage = Number(row.stage);
        const count = Number(row.count);
        const late = Number(row.overdue);
        const atRisk = Number(row.atRisk);
        counts.byStage[stage] = count;
        counts.overdue += late;
        if (stage === 1) counts.leads += count;
        if (stage >= 2) {
            counts.pipeline += count;
            counts.health.danger += late;
            counts.health.warning += atRisk;
            counts.health.success += count - late - atRisk;
        }
    }
    return { counts, mine, activity, attention: { overdue, nextAction, idle, qualified } };
};
