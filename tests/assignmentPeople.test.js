import test from "node:test";
import assert from "node:assert/strict";
import { PERSON_ROLES, alreadyAssignedMessage, lockedReason, personRole, projectChange } from "../modules/opportunity/service/assignmentPeople.js";

test("three people can be reassigned, nothing else", () => {
    assert.deepEqual(PERSON_ROLES, ["salesperson", "estimator", "coordinator"]);
    assert.equal(personRole("estimator"), "estimator");
    assert.equal(personRole("deliveryOwner"), null);
    assert.equal(personRole(undefined), null);
});

test("an active job can be changed; a closed or lost one cannot", () => {
    assert.equal(lockedReason({ lifecycle: "Active" }), null);
    assert.match(lockedReason({ lifecycle: "Closed" }), /closed/);
    assert.match(lockedReason({ lifecycle: "Lost" }), /lost/);
});

test("the salesperson message keeps its long-standing wording", () => {
    assert.equal(
        alreadyAssignedMessage("Sam", "salesperson"),
        "This lead has already been assigned to Sam. Please check the existing assignment before proceeding."
    );
    assert.match(alreadyAssignedMessage("Ana", "estimator"), /Ana as its estimator/);
    assert.match(alreadyAssignedMessage("Raj", "coordinator"), /operations coordinator/);
});

test("the project follows the person it held, but not a hand-picked one", () => {
    // salesperson 4 → 7: the project's rep was 4, so it moves
    assert.deepEqual(projectChange("salesperson", { assignedRepId: 4 }, 4, 7), { assignedRepId: 7 });
    // nobody on the project yet: it takes the new person
    assert.deepEqual(projectChange("coordinator", { operationsOwnerId: null }, 4, 7), { operationsOwnerId: 7 });
    // operations had picked someone else by hand: left alone
    assert.equal(projectChange("coordinator", { operationsOwnerId: 9 }, 4, 7), null);
    // already the new person
    assert.equal(projectChange("salesperson", { assignedRepId: 7 }, 4, 7), null);
    // the estimator is not on the project; no project yet
    assert.equal(projectChange("estimator", { assignedRepId: 4 }, 4, 7), null);
    assert.equal(projectChange("salesperson", null, 4, 7), null);
});
