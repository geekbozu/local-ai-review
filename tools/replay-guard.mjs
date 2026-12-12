// Replay a recorded run through a guard extension, offline: same commands, same order, no model time.
// Usage: node tools/replay-guard.mjs <extension-file> <events.jsonl>
//
// The point of a guard is to fire when a run is circling and stay quiet when it is working, and both are expensive to
// measure with the model in the loop. Replaying a recorded run gives the answer in a second.
import { readFileSync } from "node:fs";

const [extPath, eventsPath] = process.argv.slice(2);
const mod = await import(`file://${process.cwd()}/${extPath}`);

const handlers = {};
const nudges = [];
const pi = {
  on: (event, fn) => {
    (handlers[event] ||= []).push(fn);
  },
  sendUserMessage: (text) => nudges.push(text),
};
mod.default(pi);

const lines = readFileSync(eventsPath, "utf8").split("\n").filter(Boolean);
let turn = 0;
const calls = [];
for (const line of lines) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    continue;
  }
  if (event.type === "turn_start") turn += 1;
  if (event.type === "message_end" && event.message?.role === "assistant") {
    for (const block of event.message.content || []) {
      if (block.type !== "toolCall") continue;
      const name = block.name || block.toolName;
      calls.push({ turn, name, args: block.arguments || block.args || {} });
    }
  }
}

let counted = 0;
let firstNudgeTurn = null;
for (const call of calls) {
  while (counted < call.turn) {
    counted += 1;
    for (const fn of handlers.turn_end || []) await fn({ turnIndex: counted - 1 });
  }
  const before = nudges.length;
  for (const fn of handlers.tool_result || []) await fn({ toolName: call.name, args: call.args, isError: false });
  if (nudges.length > before && firstNudgeTurn === null) firstNudgeTurn = call.turn;
}

console.log(`calls replayed: ${calls.length}, turns: ${counted}`);
console.log(`first nudge at turn: ${firstNudgeTurn ?? "never"}, total nudges: ${nudges.length}`);
for (const text of nudges) console.log("  ->", text.replace(/\s+/g, " ").slice(0, 150));
