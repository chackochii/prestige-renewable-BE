// The number a signed job is known by: <unit code>-J-<2-digit year>-<4-digit counter>,
// e.g. SYD-J-26-0030. It is opened the moment the customer accepts the proposal; the
// lead number (SYD-26-0031) stays on the record beside it. The counter is per unit and
// year, and separate from the lead counter.

/** The part every job number of a unit and year starts with: "SYD-J-26-". */
export const jobNumberPrefix = (unitCode, year2) => `${unitCode}-J-${year2}-`;

/** A well-formed job number: unit code, J, two-digit year, counter of at least four digits. */
export const JOB_NUMBER_PATTERN = /^[A-Za-z0-9]+-J-\d{2}-\d{4,}$/;
