// One decoder for the event stream pi writes.
//
// It exists because two modules parsed the same lines by hand and drifted: `review.mjs` decoded twice in one function, and the
// outcome classifier was unit-tested against event objects written by the test rather than against the shapes pi actually emits.
// The shapes are not ours to invent - a wrapper named `codemode`, a tool the model spells `tools.list_findings`, an end event
// carrying `isError` and the id its start carried - so this is the seam a recorded stream is fed through.
// A turn is a turn_end event. Named because it is read in one place and asserted in another, and because the tempting version -
// counting lines that contain the word - is a heuristic over a stream the agent can write into.
export function countTurns(text) {
  return decodeEvents(text).filter((event) => event.type === "turn_end").length;
}

export function decodeEvents(text) {
  return String(text || "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
