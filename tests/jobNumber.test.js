import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JOB_NUMBER_PATTERN, jobNumberPrefix } from "../modules/delivery/jobNumber.js";

describe("the job number: <unit code>-J-<2-digit year>-<4-digit counter>", () => {
  it("starts every job of a unit and year with the same prefix", () => {
    assert.equal(jobNumberPrefix("SYD", "26"), "SYD-J-26-");
    assert.equal(jobNumberPrefix("5555", "27"), "5555-J-27-");
  });

  it("is the prefix plus the counter padded to four digits", () => {
    assert.match(`${jobNumberPrefix("SYD", "26")}${String(30).padStart(4, "0")}`, JOB_NUMBER_PATTERN);
    assert.equal(`${jobNumberPrefix("SYD", "26")}${String(30).padStart(4, "0")}`, "SYD-J-26-0030");
  });

  it("is told apart from a lead number and from the old format", () => {
    assert.match("SYD-J-26-0030", JOB_NUMBER_PATTERN);
    assert.match("SYD-J-26-12345", JOB_NUMBER_PATTERN); // the counter outgrows four digits
    assert.doesNotMatch("SYD-26-0031", JOB_NUMBER_PATTERN); // a lead number
    assert.doesNotMatch("SYD-PRJ-26-0030", JOB_NUMBER_PATTERN); // the old format
    assert.doesNotMatch("SYD-J-2026-0030", JOB_NUMBER_PATTERN);
    assert.doesNotMatch("SYD-J-26-30", JOB_NUMBER_PATTERN);
  });
});
