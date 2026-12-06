// The per-run numbers, read from the event stream the review already writes — so a test can call it on a synthetic
// `events.jsonl`, and a sweep can re-score a row from its `work` directory without re-running the model.

import { readFileSync, existsSync } from "node:fs";
import { reviewOutcome } from "../../src/lib/outcome.mjs";

// The numbers come from the event stream, never from what was posted: the poster's floors, markers and caps are policy,
// and a sweep is asking what the *model* did.
export function metrics(eventsPath, findingsPath, seconds) {
  const lines = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8").split("\n") : [];
  const tools = {};
  const calls = [];
  let turns = 0;
  let answered = false;
  // Usage reaches the stream in two shapes: top-level `usage` on `message_update` deltas (not read here — the per-turn
  // total is complete at `message_end`), and `message.usage` on `message_end`, which the following `turn_end` repeats
  // verbatim. Read only the `message_end`/`turn_end` placement and count each distinct record once, so that duplicate
  // collapses. The sum across turns is the metered total — the largest turn alone undercounts by roughly the turn
  // count, which once made a device look four times slower than it is.
  const usageSeen = new Set();
  const decoded = [];
  let outputTokens = 0;
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    decoded.push(event);
    if (event.type === "turn_end") turns += 1;
    if (event.type === "message_end" && event.message?.role === "assistant" && !event.message.errorMessage) answered = true;
    if (event.type === "tool_execution_start") {
      tools[event.toolName] = (tools[event.toolName] || 0) + 1;
      const a = event.args || {};
      calls.push(`${event.toolName} ${String(a.command || a.path || a.id || "")}`.slice(0, 80));
    }
    const usage = event.type === "message_end" || event.type === "turn_end" ? event.message?.usage : undefined;
    if (usage) {
      const key = JSON.stringify(usage);
      if (!usageSeen.has(key)) {
        usageSeen.add(key);
        outputTokens += Number(usage.output) || 0;
      }
    }
  }
  const scored = existsSync(findingsPath)
    ? readFileSync(findingsPath, "utf8").split(String.fromCharCode(10)).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    : [];

  // How the run ended. A run with no assistant message is the environment, not a model that found nothing: a box that
  // answered \"server is shutting down\" once used to enter a table as \"stalled, 0 of 6\".
  const ending = reviewOutcome(decoded, scored.length);
  const outcome = answered ? ending.outcome : "skipped";

  return {
    seconds,
    turns,
    answered,
    outputTokens,
    // A run with turns but no usage record at all is a fixture/stream problem, not a zero: this count keeps "the model
    // emitted 0 tokens" distinguishable from "no usage was ever seen".
    usageRecords: usageSeen.size,
    // Aggregate throughput, not a decode rate: prefill and tool time are inside `seconds`, so rows are comparable.
    tokPerSec: seconds ? Number((outputTokens / seconds).toFixed(1)) : 0,
    outcome,
    prose: ending.prose,
    truncated: ending.truncated,
    // What the model actually filed, as opposed to what it claimed in prose.
    findings: scored.length,
    reports: tools.report_finding || 0,
    lists: tools.list_findings || 0,
    bash: tools.bash || 0,
    distinct: new Set(calls).size,
    calls: calls.length,
  };
}
