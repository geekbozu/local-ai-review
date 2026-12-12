// How a review ended, from the event stream rather than from a count of findings.
//
// Three endings, and the difference is the measurement. `reported` filed at least one finding; `clean` read the change,
// found nothing and said so with finish_review; `stalled` did neither, and only that one is a failure.
//
// Before this existed every zero was "clean". Measured across the sweep rows: of 51 scored runs with zero findings, 36
// made no tool call at all and 15 made between one and eleven -- flint spent six turns, eleven calls and ten minutes
// before filing nothing. Those 15 read as a finished clean review, so a delivery failure was indistinguishable from a
// capability result, and that mistake was made twice before anyone read a transcript.

// The failure this classifies: the model writes the call as prose and nothing parses it. `report_finding` first because
// it is the one measured on the device -- the server runs chat_format: content-only, so the text arrives as text.
const PROSE_CALL = /\b(report_finding|finish_review)\s*\(/;

const textOf = (message) =>
  (message?.content || [])
    .filter((block) => block.type === "text")
    .map((block) => block.text || "")
    .join("\n");

// A codemode run wraps every inner call in one `codemode` start, and the inner calls emit their own events - so the wrapper is
// the claim, not the work. A tool the model names as `tools.finish_review` (a codemode habit) is the same tool.
const NOT_WORK = new Set(["report_finding", "list_findings", "finish_review", "codemode"]);
const bare = (name) => String(name || "").replace(/^tools\./, "");

export function reviewOutcome(events, findings = 0) {
  const calls = events.filter((event) => event.type === "tool_execution_start");
  const finish = calls.find((event) => bare(event.toolName) === "finish_review");
  const assistant = events.filter((event) => event.type === "message_end" && event.message?.role === "assistant");
  // A turn cut off at the output ceiling is a different failure from a turn that ended with nothing to say, and the fix
  // is different too: more maxTokens, not a prompt. Measured on gemma-4-26B-A4B-Turbo, two of three stalls were this,
  // with 54k characters of reasoning in one block and an empty message.
  const truncated = assistant.filter((event) => event.message?.stopReason === "length").length;
  // Counted, not acted on: whether the harness should accept a finding written as prose is a separate decision, and it
  // cannot be made without this number.
  const prose = assistant.map((event) => textOf(event.message)).filter((text) => PROSE_CALL.test(text)).length;

  const ended = { finish: Boolean(finish), calls: calls.length, prose, truncated };
  if (findings > 0) return { outcome: "reported", findings, ...ended };
  // A finish that contradicts the empty list is a hallucinated argument; finish_review refuses it, so treat it as stalled.
  // "Clean" means the change was read and nothing was found in it. A run that made no tool call at all read nothing, so
  // claiming clean is a claim about code it never opened - and the service records that commit as reviewed, so it is never
  // reviewed again. Silence is not evidence; that is the whole reason this function exists.
  // What counts is a call that looked at the change. `finish_review` and the reporting tools are the claim, not the work, so a run
  // whose only call is finish_review(clean) read nothing and is a stall - counting every tool call made that guard unfirable,
  // because the claim was always one of the calls it counted.
  // A call that errored read nothing: a `read` that failed, or a tool that does not exist, was an attempt and not work. The end
  // event carries the verdict, matched by the id the start carried.
  const errored = new Map(
    events
      .filter((event) => event.type === "tool_execution_end")
      .map((event) => [event.toolCallId, Boolean(event.isError)]),
  );
  const worked = calls.some((event) => !NOT_WORK.has(bare(event.toolName)) && !errored.get(event.toolCallId));
  if (finish && finish.args?.clean === true) {
    return worked ? { outcome: "clean", findings, ...ended } : { outcome: "stalled", findings, ...ended };
  }
  return { outcome: "stalled", findings, ...ended };
}
