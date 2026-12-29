// The people on a lead or job who can be reassigned, and the pure rules for it.
//
// A lead has three: the salesperson, the estimator and the operations
// coordinator. Each lives in its own column on the opportunity, and after the
// customer accepts, the salesperson and the coordinator are also copied onto the
// job's project record (assignedRepId, operationsOwnerId). Kept free of models
// so the rules can be tested without a database.

export const PEOPLE = {
    salesperson: { field: "salespersonId", label: "Salesperson", event: "assignment.salesperson", projectField: "assignedRepId" },
    estimator: { field: "estimatorId", label: "Estimator", event: "assignment.estimator", projectField: null },
    coordinator: { field: "operationalCoordinatorId", label: "Operations coordinator", event: "assignment.coordinator", projectField: "operationsOwnerId" },
};

export const PERSON_ROLES = Object.keys(PEOPLE);

/** The role key for a request value, or null when it is not one of the three. */
export const personRole = (value) => (PERSON_ROLES.includes(value) ? value : null);

/** Why the people on this job can no longer be changed (it is Closed or Lost), or null when they still can. */
export const lockedReason = (opportunity) =>
    !opportunity || opportunity.lifecycle === "Active"
        ? null
        : `This job is ${String(opportunity.lifecycle).toLowerCase()}, so the people on it can no longer be changed.`;

/** The 409 text for someone who may not change a person who is already set. */
export const alreadyAssignedMessage = (name, role = "salesperson") =>
    role === "salesperson"
        ? `This lead has already been assigned to ${name || "another sales representative"}. Please check the existing assignment before proceeding.`
        : `This lead already has ${name || "someone"} as its ${PEOPLE[role].label.toLowerCase()}. Only the Business Owner can change it.`;

/**
 * What to copy onto the job's project after a change: { column: newUserId }, or
 * null. A project column is only moved when it still holds the person who was
 * just replaced (or nobody) — if operations set it to someone else by hand,
 * that choice stays.
 */
export const projectChange = (role, project, fromId, toId) => {
    const column = PEOPLE[role]?.projectField;
    if (!column || !project) return null;
    const current = project[column] ? Number(project[column]) : null;
    if (current !== null && current !== (fromId ? Number(fromId) : null)) return null;
    return current === Number(toId) ? null : { [column]: Number(toId) };
};
