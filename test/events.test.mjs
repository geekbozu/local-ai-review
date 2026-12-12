import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeEvents } from "../src/lib/events.mjs";
import { reviewOutcome } from "../src/lib/outcome.mjs";

// A recorded stream, unmodified: lines 720-760 of
// out/evidence/1796683840293/Qwen4-35B-A3B-NVFP4-SmallTide-server-samplers-r3/events.jsonl, chosen because it contains the two shapes the
// classifier has to survive - a tool the model spelled `tools.list_findings` that errored, and a `codemode` wrapper whose only
// inner call is a reporting tool. Asserting those shapes against hand-written objects is how the classifier's unit tests passed
// while the wrapper counted as work; a scenario that is a property of pi's protocol has to be recorded, not invented.
const recorded = readFileSync(join(import.meta.dirname, "fixtures", "events", "real-run-slice.jsonl"), "utf8");
const events = decodeEvents(recorded);

test("a recorded stream decodes, and carries the shapes the classifier depends on", () => {
  assert.ok(events.length > 20, `decoded ${events.length} events`);
  for (const event of events) assert.equal(typeof event.type, "string");

  // An end event with its verdict, matched to the start that carried the same id: this is what makes "a call that errored is not
  // work" testable at all.
  const errored = events.filter((event) => event.type === "tool_execution_end" && event.isError === true);
  assert.ok(errored.length, "the recording has a failed tool call");
  for (const end of errored) {
    assert.ok(
      events.some((event) => event.type === "tool_execution_start" && event.toolCallId === end.toolCallId),
      `every end event has a start with the same toolCallId (${end.toolCallId})`,
    );
  }

  // A codemode wrapper, and the reporting call inside it: the wrapper is the claim, the inner call is the work.
  assert.ok(events.some((event) => event.type === "tool_execution_start" && event.toolName === "codemode"), "the recording has a codemode wrapper");
  assert.ok(
    events.some((event) => event.type === "tool_execution_start" && /^tools\./.test(String(event.toolName))),
    "and a tool the model spelled with a tools. prefix",
  );
});

test("the classifier runs on a recorded stream and answers with one of its three endings", () => {
  const outcome = reviewOutcome(events, 0);
  assert.ok(["reported", "clean", "stalled"].includes(outcome.outcome), outcome.outcome);
  assert.equal(typeof outcome.calls, "number");
});
