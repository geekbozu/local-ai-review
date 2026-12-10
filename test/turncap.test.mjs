import { test } from "node:test";
import assert from "node:assert/strict";

// A queued user message is another prompt in print mode, so a reminder that fires on every turn is a run that cannot end.
// Measured on a real review: finish_review at turn 55, then 62 turns of the model answering a reminder that kept coming back.
process.env.AI_REVIEW_MAX_TURNS = "2";
process.env.AI_REVIEW_TIME_BUDGET_MIN = "0";

const sent = [];
const handlers = {};
const { default: register } = await import("../src/extensions/turn-cap.js");
register({
  on: (name, handler) => (handlers[name] = handler),
  sendUserMessage: (text) => sent.push(text),
});

const turn = () => handlers.turn_end({ message: { usage: { input: 1 } } });

test("the budget nudges twice and then leaves the model alone", async () => {
  for (let i = 0; i < 10; i += 1) await turn();
  assert.equal(sent.length, 2, `expected two reminders, got ${sent.length}`);
  assert.match(sent[0], /Wrap up/);
  assert.match(sent[1], /Final reminder, and there will be no other/);
});

test("a run under budget is not steered at all", async () => {
  sent.length = 0;
  const { default: fresh } = await import("../src/extensions/turn-cap.js?under-budget");
  const quiet = {};
  fresh({ on: (name, handler) => (quiet[name] = handler), sendUserMessage: (text) => sent.push(text) });
  await quiet.turn_end({ message: { usage: {} } });
  assert.equal(sent.length, 0);
});
