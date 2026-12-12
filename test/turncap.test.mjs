import { test } from "node:test";
import assert from "node:assert/strict";

// A queued user message is another prompt in print mode, so a reminder that fires on every turn is a run that cannot end.
// The reminder is sent twice and then not at all: a queued message is another prompt, so a reminder that fires on every turn
// keeps the run alive after the model has answered it.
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

// The token bound was in the same class as a settings key nothing read: validated in config, forwarded to the child, read by
// this extension - and never exercised, so the branch that steers on context could have been dead and no test noticed.
process.env.AI_REVIEW_CONTEXT_BUDGET = "1000";
const contextSent = [];
const contextHandlers = {};
const { default: contextCap } = await import("../src/extensions/turn-cap.js?context-bound");
contextCap({ on: (name, handler) => (contextHandlers[name] = handler), sendUserMessage: (text) => contextSent.push(text) });

test("a turn over the context budget is what stops it", async () => {
  await contextHandlers.turn_end({ message: { usage: { input: 900, cacheRead: 200, output: 10 } } });
  assert.equal(contextSent.length, 1, "the usage crossed the budget, so the wrap-up is steered");
  assert.match(contextSent[0], /Wrap up/);

  await contextHandlers.turn_end({ message: { usage: { input: 900, cacheRead: 200, output: 10 } } });
  await contextHandlers.turn_end({ message: { usage: { input: 900, cacheRead: 200, output: 10 } } });
  assert.equal(contextSent.length, 2, "and the nudge cap holds here too");
});
