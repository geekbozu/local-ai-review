import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewOutcome } from "../src/lib/outcome.mjs";

// Events in the shape the stream carries them: tool_execution_start has toolName and args, an assistant message_end
// holds content blocks of type text.

const call = (toolName, args = {}) => ({ type: "tool_execution_start", toolName, args });
const said = (text) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });

test("findings filed is reported, whether or not it finished", () => {
  assert.equal(reviewOutcome([call("report_finding", { path: "a.ts" })], 1).outcome, "reported");
  assert.equal(reviewOutcome([call("report_finding"), call("finish_review", { clean: false })], 1).outcome, "reported");
});

test("an empty review is clean only when the model says so", () => {
  const clean = reviewOutcome([call("read", { path: "a.ts" }), call("finish_review", { clean: true })], 0);
  assert.equal(clean.outcome, "clean");
  assert.equal(clean.finish, true);
});

test("reading and stopping is stalled, which is the whole point", () => {
  // The measured case: six turns, eleven calls, ten minutes, nothing filed and no ending.
  const events = [call("read", { path: "a.ts" }), call("bash", { command: "grep -n x a.ts" }), said("This change is fine.")];
  const result = reviewOutcome(events, 0);
  assert.equal(result.outcome, "stalled");
  assert.equal(result.calls, 2);
});

test("a finish that claims clean against a filed finding does not make it clean", () => {
  assert.equal(reviewOutcome([call("finish_review", { clean: true })], 2).outcome, "reported");
  // And a finish with no claim is not an ending either: clean has to be stated.
  assert.equal(reviewOutcome([call("finish_review", {})], 0).outcome, "stalled");
});

test("a turn cut off at the output ceiling is counted, and reads as a stall caused by the budget", () => {
  const events = [
    call("read", { path: "a.ts" }),
    { type: "message_end", message: { role: "assistant", stopReason: "length", content: [] } },
  ];
  const result = reviewOutcome(events, 0);
  assert.equal(result.outcome, "stalled");
  assert.equal(result.truncated, 1);
});

test("truncation is counted on a run that still delivered, without changing the outcome", () => {
  const events = [call("report_finding"), { type: "message_end", message: { role: "assistant", stopReason: "length", content: [] } }];
  const result = reviewOutcome(events, 2);
  assert.equal(result.outcome, "reported");
  assert.equal(result.truncated, 1);
});

test("a call written as prose is counted, and does not deliver anything", () => {
  const events = [call("read"), said('report_finding(path="a.ts", line=4, severity="high", body="y")')];
  const result = reviewOutcome(events, 0);
  assert.equal(result.outcome, "stalled");
  assert.equal(result.prose, 1);
});

// "Clean" is a claim about the change, and finish_review is the claim rather than the work. A run whose only call is
// finish_review(clean: true) read nothing, and counting every tool call made the guard unfirable - the claim was always one of
// the calls it counted.
test("a clean claim with no reading at all is a stall", () => {
  const stalled = reviewOutcome([call("finish_review", { clean: true })], 0);
  assert.equal(stalled.outcome, "stalled", "finish_review is not evidence of having read the change");

  const read = reviewOutcome([call("read", { path: "a.ts" }), call("finish_review", { clean: true })], 0);
  assert.equal(read.outcome, "clean", "one call that looked at the change is");
});
