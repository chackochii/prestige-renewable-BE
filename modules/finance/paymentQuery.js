// The customer-payments list, worked out in the database so one page of it can
// be read without loading every invoice the unit has ever raised.
//
// A payment's status is never stored as the truth (customerPaymentService.statusOf
// derives it from the receipts and the due date), so the same rule is written
// here in SQL. Keep the two in step: when either changes, compare them on every
// status (paid, unpaid, partial, overdue, cancelled) over invoices with receipts
// of every size, in a unit whose clock is not the server's.
//
// The fragments name the tables the way Sequelize does in a findAll with
// `include`: the payment is "CustomerPayment", its unit "businessUnit".

import db from "../../models/index.js";
import { DEFAULT_TIME_ZONE } from "../../utils/unitTime.js";

const { sequelize, CustomerPayment, Opportunity, BusinessUnit } = db;

const P = `"CustomerPayment"`;

/** What the receipts add up to, to the cent (receivedOf): every receipt's amount, a bad one counting as 0. */
export const RECEIVED_SQL = `ROUND(CASE WHEN jsonb_typeof(${P}."receipts") = 'array' THEN COALESCE((
    SELECT SUM(CASE WHEN (r.value->>'amount') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (r.value->>'amount')::numeric ELSE 0 END)
      FROM jsonb_array_elements(${P}."receipts") AS r), 0) ELSE 0 END, 2)`;

/** The calendar date now, where the payment's unit is (customerPaymentService.statusOf's `asOf`). */
export const UNIT_TODAY_SQL = `(now() AT TIME ZONE COALESCE(NULLIF("businessUnit"."timezone", ''), '${DEFAULT_TIME_ZONE}'))::date`;

/** unpaid | partial | paid | overdue | cancelled, as statusOf works it out. */
export const STATUS_SQL = `(CASE
    WHEN ${P}."status" = 'cancelled' THEN 'cancelled'
    WHEN ${P}."amount_inc" > 0 AND ${RECEIVED_SQL} >= ${P}."amount_inc" - 0.005 THEN 'paid'
    WHEN ${P}."due_at" IS NOT NULL AND ${P}."due_at" < ${UNIT_TODAY_SQL} THEN 'overdue'
    WHEN ${RECEIVED_SQL} > 0 THEN 'partial'
    ELSE 'unpaid' END)`;

/** What is still owed on a live invoice (presentPayment's balance, before a cancelled one counts as 0). */
const BALANCE_SQL = `(${P}."amount_inc" - ${RECEIVED_SQL})`;

/** The status filter as a where condition. */
export const statusCondition = (status) => sequelize.where(sequelize.literal(STATUS_SQL), status);

/** Invoices with something still to pay (a cancelled one never has). */
export const outstandingCondition = () => sequelize.literal(`(${P}."status" <> 'cancelled' AND ROUND(${BALANCE_SQL}, 2) > 0)`);

/** Receipts a customer has sent in that nobody has checked yet. */
export const receiptsWaitingCondition = () => sequelize.literal(`(${P}."status" <> 'cancelled' AND ${P}."submission"->>'status' = 'waiting')`);

/** Joins a query needs only to filter or total: the unit's clock and the job's names. */
export const FILTER_JOINS = [
    { model: Opportunity, as: "opportunity", attributes: [] },
    { model: BusinessUnit, as: "businessUnit", attributes: [] },
];

const num = (value) => Math.round((Number(value) || 0) * 100) / 100;

/**
 * The figures behind the stat cards over every payment matching `where`
 * (cancelled ones are left out of the money, like totalsOf): what has been
 * invoiced, the GST in it, what has come in, what is outstanding and overdue.
 */
export const totalsFor = async (where) => {
    const [row] = await CustomerPayment.findAll({
        where,
        include: FILTER_JOINS,
        subQuery: false,
        raw: true,
        attributes: [
            [sequelize.literal(`COALESCE(SUM(${P}."amount_ex") FILTER (WHERE ${P}."status" <> 'cancelled'), 0)`), "owedEx"],
            [sequelize.literal(`COALESCE(SUM(${P}."gst_amount") FILTER (WHERE ${P}."status" <> 'cancelled'), 0)`), "gst"],
            [sequelize.literal(`COALESCE(SUM(${P}."amount_inc") FILTER (WHERE ${P}."status" <> 'cancelled'), 0)`), "owedInc"],
            [sequelize.literal(`COALESCE(SUM(${RECEIVED_SQL}) FILTER (WHERE ${P}."status" <> 'cancelled'), 0)`), "received"],
            [sequelize.literal(`COALESCE(SUM(${BALANCE_SQL}) FILTER (WHERE ${P}."status" <> 'cancelled'), 0)`), "balance"],
            [sequelize.literal(`COALESCE(SUM(${BALANCE_SQL}) FILTER (WHERE ${STATUS_SQL} = 'overdue'), 0)`), "overdue"],
            [sequelize.literal(`COUNT(*) FILTER (WHERE ${STATUS_SQL} = 'overdue')`), "overdueCount"],
            [sequelize.literal(`COUNT(*) FILTER (WHERE ${P}."status" <> 'cancelled' AND ${P}."submission"->>'status' = 'waiting')`), "receiptsWaiting"],
            [sequelize.literal("COUNT(*)"), "count"],
        ],
    });
    return {
        totals: {
            owedEx: num(row?.owedEx),
            gst: num(row?.gst),
            owedInc: num(row?.owedInc),
            received: num(row?.received),
            balance: num(row?.balance),
            overdue: num(row?.overdue),
            overdueCount: Number(row?.overdueCount) || 0,
        },
        receiptsWaiting: Number(row?.receiptsWaiting) || 0,
        count: Number(row?.count) || 0,
    };
};
