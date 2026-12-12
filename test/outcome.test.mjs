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

// These two assert *our* rule - given decoded events, is this clean? - and the events are written here on purpose, because the rule
// is ours to decide. The shapes they are written in are not: `test/events.test.mjs` decodes a recorded stream and asserts that
// pi actually emits a codemode wrapper, a tools.-prefixed name, and end events carrying isError and the id of their start. A rule
// tested against invented shapes proves the rule matches the invention.
//
// A codemode run wraps its inner calls in one `codemode` start, so counting the wrapper made the guard unfirable in the mode the
// sweeps use: any script at all was "work", including one whose only inner call was finish_review.
test("a codemode wrapper is not work; the call inside it is", () => {
  const wrapperOnly = [
    { type: "tool_execution_start", toolName: "codemode", toolCallId: "1" },
    { type: "tool_execution_start", toolName: "finish_review", toolCallId: "2", args: { clean: true } },
  ];
  assert.equal(reviewOutcome(wrapperOnly, 0).outcome, "stalled", "a script that only finished read nothing");

  const readInside = [
    { type: "tool_execution_start", toolName: "codemode", toolCallId: "1" },
    { type: "tool_execution_start", toolName: "read", toolCallId: "2" },
    { type: "tool_execution_end", toolCallId: "2", isError: false },
    { type: "tool_execution_start", toolName: "finish_review", toolCallId: "3", args: { clean: true } },
  ];
  assert.equal(reviewOutcome(readInside, 0).outcome, "clean", "and one that read inside the script did");
});

// A tool that was attempted and failed read nothing, and a failed read followed by a clean claim is exactly the review that should
// not be recorded as reviewed.
test("an errored call is not work", () => {
  const failedRead = [
    { type: "tool_execution_start", toolName: "read", toolCallId: "1" },
    { type: "tool_execution_end", toolCallId: "1", isError: true },
    { type: "tool_execution_start", toolName: "finish_review", toolCallId: "2", args: { clean: true } },
  ];
  assert.equal(reviewOutcome(failedRead, 0).outcome, "stalled", "a failed read is an attempt, not work");
});

// The model sometimes writes the call as tools.finish_review, which errored and was invisible: a genuinely clean review was then
// classified stalled and retried eight times.
test("a tool name the model prefixed is the tool", () => {
  const events = [
    { type: "tool_execution_start", toolName: "read", toolCallId: "1" },
    { type: "tool_execution_end", toolCallId: "1", isError: false },
    { type: "tool_execution_start", toolName: "tools.finish_review", toolCallId: "2", args: { clean: true } },
  ];
  assert.equal(reviewOutcome(events, 0).outcome, "clean", "the ending is recognised however it is spelled");
});
