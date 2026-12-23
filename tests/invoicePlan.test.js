import test from "node:test";
import assert from "node:assert/strict";
import { balanceStages, planProblem, shareEqually } from "../modules/finance/service/invoicePlanService.js";

// The standard split, and a job of $10,000 (inc GST) to bill it on.
const standard = [
    { key: "deposit", label: "Deposit", percent: 20 },
    { key: "delivery", label: "Delivery", percent: 40 },
    { key: "final", label: "Final", percent: 40 },
];
const CONTRACT = 10000;
const withFirst = (percent, stages = standard) => stages.map((s, i) => (i === 0 ? { ...s, percent } : s));
const percents = (balanced) => balanced.stages.map((s) => `${s.key}:${s.percent}`).join(" ");
const paid = (id, milestone, percent, notes = "") => ({ id, milestone, status: "unpaid", amountInc: (CONTRACT * percent) / 100, notes });

test("70% first: the other 30% is cut equally between the two stages left", () => {
    const submitted = withFirst(70);
    const balanced = balanceStages(submitted, [], CONTRACT, "deposit");
    assert.equal(percents(balanced), "deposit:70 delivery:15 final:15");
    assert.equal(planProblem(submitted, balanced, "deposit"), null);
});

test("100% first: the later stages drop to 0% and the plan is accepted", () => {
    const submitted = withFirst(100);
    const balanced = balanceStages(submitted, [], CONTRACT, "deposit");
    assert.equal(percents(balanced), "deposit:100 delivery:0 final:0");
    assert.equal(planProblem(submitted, balanced, "deposit"), null);
});

test("cents that do not divide go to the last stage", () => {
    assert.deepEqual([...shareEqually(standard, 10).values()], [3.33, 3.33, 3.34]);
    assert.deepEqual([...shareEqually(standard.slice(0, 2), 30).values()], [15, 15]);
    assert.equal(shareEqually([], 30).size, 0);
});

test("a stage in the middle keeps its share, the stages before it keep theirs, the ones after share the rest", () => {
    const four = [
        { key: "a", label: "A", percent: 10 },
        { key: "b", label: "B", percent: 30 },
        { key: "c", label: "C", percent: 30 },
        { key: "d", label: "D", percent: 30 },
    ];
    const submitted = four.map((s) => (s.key === "b" ? { ...s, percent: 50 } : s));
    assert.equal(percents(balanceStages(submitted, [], CONTRACT, "b")), "a:10 b:50 c:20 d:20");
});

test("typing the last open stage makes the stage before it take the difference", () => {
    const submitted = [
        { key: "deposit", label: "Deposit", percent: 70 },
        { key: "delivery", label: "Delivery", percent: 15 },
        { key: "final", label: "Final", percent: 5 },
    ];
    assert.equal(percents(balanceStages(submitted, [], CONTRACT, "final")), "deposit:70 delivery:25 final:5");
});

test("a share bigger than what is left is refused with the amount that is left", () => {
    const submitted = [
        { key: "deposit", label: "Deposit", percent: 70 },
        { key: "delivery", label: "Delivery", percent: 40 },
        { key: "final", label: "Final", percent: 0 },
    ];
    const balanced = balanceStages(submitted, [], CONTRACT, "delivery");
    assert.match(planProblem(submitted, balanced, "delivery"), /Only 30% is left to invoice for Delivery/);
});

test("once the first stage is invoiced at 70%, the rest is shared equally and the invoice share stays", () => {
    const balanced = balanceStages(standard, [paid(1, "deposit", 70)], CONTRACT); // the plan still says 20/40/40
    assert.equal(percents(balanced), "deposit:70 delivery:15 final:15");
    assert.equal(balanced.raisedPercent, 70);
});

test("with the first stage invoiced at 100%, nothing is left for the others", () => {
    const balanced = balanceStages(standard, [paid(1, "deposit", 100)], CONTRACT);
    assert.equal(percents(balanced), "deposit:100 delivery:0 final:0");
    assert.equal(balanced.remainingPercent, 0);
});

test("extras on an invoice are not part of its share of the accepted price", () => {
    const withExtras = { id: 1, milestone: "deposit", status: "unpaid", amountInc: 7000 + 250, notes: "+ 250.00 | Extra cable run" };
    assert.equal(percents(balanceStages(standard, [withExtras], CONTRACT)), "deposit:70 delivery:15 final:15");
});

test("a plan where the open stages ask for less than is left still gives the difference to the last one", () => {
    const stages = [
        { key: "deposit", label: "Deposit", percent: 20 },
        { key: "final", label: "Final", percent: 30 },
    ];
    assert.equal(percents(balanceStages(stages, [paid(1, "deposit", 20)], CONTRACT)), "deposit:20 final:80");
});
