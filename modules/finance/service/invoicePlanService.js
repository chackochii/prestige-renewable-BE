// A job's invoice plan: the stages its accepted value is billed in (deposit,
// delivery, final ...) and the share each one takes, in percent.
//
// The shares always add up to 100%. A stage that has been invoiced takes the
// share its invoice actually is (the invoice's amount without its extras, over
// the accepted value); the stages still to be invoiced share what is left, and
// the LAST of them - the balance, normally "final" - takes up the difference.
// So when the first invoice goes out at 40%, the balance is worked out at once:
// nobody has to adjust it by hand, whoever raised the invoice and wherever.
//
// The plan is kept balanced on every change to the job's invoices (raised,
// changed, cancelled, deleted) and when it is edited, and a read always shows
// it balanced against the invoices as they are now.
import db from "../../../models/index.js";
import { parseId } from "../../../utils/ids.js";
import { canAccessUnit } from "../../../utils/unitScope.js";
import { oneLine } from "../../../utils/text.js";
import { httpError, isBlank, round2 } from "../../equipment/service/shared.js";
import { STAGE_KEY as KEY, extrasTotal } from "./invoiceRules.js";
import { contractIncGstOf, gstRateOf } from "../contract.js";

const { InvoicePlan, CustomerPayment, Opportunity, BusinessUnit } = db;

/** The standard split, for a unit that has none of its own. */
export const DEFAULT_STAGES = [
    { key: "deposit", label: "Deposit", percent: 20 },
    { key: "delivery", label: "Delivery", percent: 40 },
    { key: "final", label: "Final", percent: 40 },
];

const MAX_STAGES = 12;

const clampPercent = (value) => Math.min(100, Math.max(0, round2(value)));

/** The stages as the unit's settings have them, or the standard split. */
const unitStages = (unit) => {
    const split = (Array.isArray(unit?.billingSplit) ? unit.billingSplit : [])
        .filter((m) => m?.key && KEY.test(String(m.key)))
        .map((m) => ({ key: String(m.key), label: oneLine(m.label || m.key, 60), percent: clampPercent(m.percent) }));
    return split.length ? split : DEFAULT_STAGES.map((m) => ({ ...m }));
};

/** What the client sends: [{ key, label, percent }] → the same, checked. */
const checkedStages = (stages) => {
    if (!Array.isArray(stages) || !stages.length) throw httpError(400, "stages must be a list with at least one stage");
    if (stages.length > MAX_STAGES) throw httpError(400, `A plan has at most ${MAX_STAGES} stages`);
    const seen = new Set();
    const names = new Set();
    return stages.map((stage, index) => {
        const where = `Stage ${index + 1}`;
        const key = String(stage?.key ?? "");
        if (!KEY.test(key)) throw httpError(400, `${where}: key must be lowercase letters, numbers and dashes`);
        if (seen.has(key)) throw httpError(400, `${where}: the key "${key}" is used twice`);
        seen.add(key);
        const label = oneLine(stage?.label, 60);
        if (!label) throw httpError(400, `${where}: give the stage a name`);
        if (names.has(label.toLowerCase())) throw httpError(400, `${where}: another stage is already called "${label}"`);
        names.add(label.toLowerCase());
        const percent = Number(stage?.percent);
        if (isBlank(stage?.percent) || !Number.isFinite(percent) || percent < 0 || percent > 100) throw httpError(400, `${where}: the share must be between 0 and 100`);
        return { key, label, percent: round2(percent) };
    });
};

/**
 * `amount` percent shared equally between `stages` -> Map(stage key -> percent). The cents that do not divide
 * go to the last stage: 30% over two stages is 15% and 15%, 10% over three is 3.33%, 3.33% and 3.34%.
 */
export const shareEqually = (stages, amount) => {
    const shares = new Map();
    if (!stages.length) return shares;
    const each = Math.floor((amount / stages.length) * 100) / 100;
    stages.forEach((stage, index) => shares.set(stage.key, index === stages.length - 1 ? round2(amount - each * (stages.length - 1)) : each));
    return shares;
};

/**
 * The plan balanced against the invoices raised so far. Pure.
 *   stages: [{ key, label, percent }]   payments: [{ id, milestone, status, amountInc, notes }]
 *   keepKey: a stage the person has just set by hand - it keeps its share (the open stages before it keep theirs), and the
 *   open stages after it share what is left equally; when it is the last open stage, the one before it takes the difference.
 * → { stages, raisedPercent, remainingPercent }
 */
export const balanceStages = (stages, payments, contract, keepKey = null) => {
    // Without an accepted value there is nothing to take a share of: the plan stays as it was set.
    if (!(contract > 0))
        return { stages: stages.map((s) => ({ key: s.key, label: s.label, percent: s.percent })), raisedPercent: 0, remainingPercent: 100, openKeys: stages.map((s) => s.key), balancerKey: null };
    const live = payments.filter((p) => p.status !== "cancelled");
    const share = (payment) => round2(((Number(payment.amountInc) - extrasTotal(payment.notes)) / contract) * 100);

    // Each stage is invoiced by the first live invoice carrying its key; other invoices still count as billed.
    const used = new Set();
    const raised = new Map();
    for (const stage of stages) {
        const payment = live.find((p) => p.milestone === stage.key && !used.has(p.id));
        if (payment) {
            used.add(payment.id);
            raised.set(stage.key, share(payment));
        }
    }
    const strays = round2(live.filter((p) => !used.has(p.id)).reduce((sum, p) => sum + share(p), 0));
    const raisedPercent = round2([...raised.values()].reduce((sum, v) => sum + v, 0) + strays);

    const open = stages.filter((stage) => !raised.has(stage.key));
    let left = Math.max(0, round2(100 - raisedPercent));
    const percents = new Map();
    const take = (stage, want) => {
        const got = Math.min(want, left); // an open stage never takes more than is left to bill
        percents.set(stage.key, got);
        left = round2(left - got);
    };

    const typedAt = keepKey ? open.findIndex((stage) => stage.key === keepKey) : -1;
    let balancer = null;
    if (typedAt >= 0 && typedAt < open.length - 1) {
        // A share was typed with stages still to come after it: the ones before it keep theirs, the typed one
        // keeps what was typed, and the stages after it share what is left equally (70% first -> 15% and 15%).
        open.slice(0, typedAt + 1).forEach((stage) => take(stage, stage.percent));
        shareEqually(open.slice(typedAt + 1), left).forEach((got, key) => percents.set(key, got));
        left = 0;
    } else if (!keepKey && open.length && round2(open.reduce((sum, stage) => sum + stage.percent, 0)) > left + 0.005) {
        // Nothing was typed, but the open stages ask for more than is left (an invoice was raised for a different
        // share than planned): they share what is left equally instead of the last one going without.
        shareEqually(open, left).forEach((got, key) => percents.set(key, got));
        left = 0;
    } else {
        // The last open stage takes up the difference (the typed one, if it is the last, keeps what was typed).
        balancer = [...open].reverse().find((stage) => stage.key !== keepKey) ?? null;
        for (const stage of open) if (stage !== balancer) take(stage, stage.percent);
        if (balancer) percents.set(balancer.key, left);
    }

    return {
        stages: stages.map((stage) => ({ key: stage.key, label: stage.label, percent: raised.has(stage.key) ? raised.get(stage.key) : (percents.get(stage.key) ?? stage.percent) })),
        raisedPercent,
        remainingPercent: Math.max(0, round2(100 - raisedPercent)),
        openKeys: open.map((stage) => stage.key),
        balancerKey: balancer?.key ?? null,
    };
};

/**
 * Why a plan, as the person set it and as it came out balanced, cannot be kept - or null. Pure.
 *   submitted: the stages as sent   balanced: the result of balanceStages   keepKey: the stage whose share was just typed
 */
export const planProblem = (submitted, balanced, keepKey = null) => {
    const { stages, openKeys } = balanced;
    if (!openKeys.length) return null; // everything is invoiced already: nothing is left to plan
    const nameOf = (key) => stages.find((s) => s.key === key)?.label ?? key;
    const shareOf = (list, key) => list.find((s) => s.key === key)?.percent;
    if (keepKey && openKeys.includes(keepKey)) {
        const typed = shareOf(submitted, keepKey);
        const kept = shareOf(stages, keepKey);
        if (typed !== undefined && kept !== undefined && Math.abs(typed - kept) > 0.005) return `Only ${kept}% is left to invoice for ${nameOf(keepKey)}. Lower another stage's share first.`;
    }
    // A later stage left at 0% is fine (100% billed first): it is shown as having nothing to bill.
    const total = round2(stages.reduce((sum, s) => sum + s.percent, 0));
    if (Math.abs(total - 100) > 0.02) return `The stages add up to ${total}%. They must add up to 100% of the accepted value.`;
    return null;
};

// ---- Loading ----------------------------------------------------------------------------

const loadJob = async (id, actor) => {
    const opportunity = await Opportunity.findByPk(parseId(id, "opportunityId"), { attributes: ["id", "number", "businessUnitId", "acceptedValue", "acceptedValueIncGst", "acceptedGstRatePct"] });
    if (!opportunity || !canAccessUnit(actor, opportunity.businessUnitId)) throw httpError(404, "Opportunity not found");
    return opportunity;
};

const situation = async (opportunity) => {
    const [stored, unit, payments] = await Promise.all([
        InvoicePlan.findOne({ where: { opportunityId: opportunity.id } }),
        BusinessUnit.findByPk(opportunity.businessUnitId, { attributes: ["id", "billingSplit"] }),
        CustomerPayment.findAll({ where: { opportunityId: opportunity.id }, attributes: ["id", "milestone", "status", "amountInc", "notes"], order: [["id", "ASC"]] }),
    ]);
    return { stored, stages: stored ? checkedStages(stored.stages) : unitStages(unit), payments };
};

const present = (opportunity, saved, balanced) => ({
    opportunityId: opportunity.id,
    contract: contractIncGstOf(opportunity),
    gstRatePct: gstRateOf(opportunity), // the GST a new invoice starts with: the accepted quote's rate
    saved,
    stages: balanced.stages,
    raisedPercent: balanced.raisedPercent,
    remainingPercent: balanced.remainingPercent,
});

// ---- Reads and writes -------------------------------------------------------------------

/** The stages a job is billed in (its saved plan, else the unit's split): [{ key, label, percent }]. */
export const planStagesOf = async (opportunity) => (await situation(opportunity)).stages;

/** The job's plan, balanced against its invoices as they are now. Nothing is written. */
export const getPlan = async (id, actor) => {
    const opportunity = await loadJob(id, actor);
    const { stored, stages, payments } = await situation(opportunity);
    return present(opportunity, Boolean(stored), balanceStages(stages, payments, contractIncGstOf(opportunity)));
};

/**
 * { stages: [{ key, label, percent }], changedKey? } - the plan as the person edited it (a share typed, a stage
 * renamed, added or removed, the standard split put back). `changedKey` is the stage whose share they just typed:
 * it keeps that share and the balance moves instead. → the plan, balanced, and saved.
 */
export const savePlan = async (id, payload = {}, actor) => {
    const opportunity = await loadJob(id, actor);
    const stages = checkedStages(payload.stages);
    const keepKey = isBlank(payload.changedKey) ? null : String(payload.changedKey);
    if (keepKey && !stages.some((stage) => stage.key === keepKey)) throw httpError(400, "changedKey is not one of the stages");
    const { stages: current, payments } = await situation(opportunity);

    // A stage that has been invoiced stays in the plan: taking it out would leave its invoice belonging to nothing.
    for (const stage of current) {
        if (stages.some((s) => s.key === stage.key)) continue;
        if (payments.some((p) => p.status !== "cancelled" && p.milestone === stage.key)) throw httpError(409, `${stage.label} has already been invoiced, so it cannot be removed. Cancel its invoice first.`);
    }

    const balanced = balanceStages(stages, payments, contractIncGstOf(opportunity), keepKey);
    const problem = planProblem(stages, balanced, keepKey);
    if (problem) throw httpError(400, problem);
    await InvoicePlan.upsert({ opportunityId: opportunity.id, stages: balanced.stages, updatedById: actor?.id ?? null });
    return present(opportunity, true, balanced);
};

/**
 * Called after an invoice of the job is raised, changed, cancelled or deleted: the stages still to be invoiced
 * are worked out again, so the balance follows. Never throws - the invoice is already written.
 */
export const syncPlan = async (opportunityId, actor = null) => {
    try {
        const opportunity = await Opportunity.findByPk(opportunityId, { attributes: ["id", "number", "businessUnitId", "acceptedValue", "acceptedValueIncGst", "acceptedGstRatePct"] });
        if (!opportunity) return null;
        const { stages, payments } = await situation(opportunity);
        const balanced = balanceStages(stages, payments, contractIncGstOf(opportunity));
        await InvoicePlan.upsert({ opportunityId: opportunity.id, stages: balanced.stages, updatedById: actor?.id ?? null });
        return balanced;
    } catch (err) {
        console.error(`Invoice plan of job ${opportunityId} could not be updated:`, err.message);
        return null;
    }
};
