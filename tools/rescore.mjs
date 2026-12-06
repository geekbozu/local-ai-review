#!/usr/bin/env node
// Re-score stored sweep rows from the evidence the run left behind, and say how each one ended.
//
// A sweep writes a row per run; the row says what the model kept, not how it ended. That difference is the measurement —
// a zero from a model that analysed and stopped is not a zero from a model that found nothing — so this recomputes it
// from the event stream instead of trusting the number the row was written with.
//
//   node tools/rescore.mjs                    every row under out/, from whatever evidence still exists
//   node tools/rescore.mjs --out out/x.jsonl  one sweep file
//
// Rows written before evidence was kept point at a tmpdir that is usually gone; those are reported as unscoreable rather
// than silently dropped, because the count is the reason the evidence is kept now.
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { reviewOutcome } from "../src/lib/outcome.mjs";

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const parse = (file) =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    : [];

// A new row names its evidence; an old one is identified by the fixture it ran in, whose sibling `.io-` directory held
// the stream. Both are tried, because the old rows are the ones worth re-examining.
const evidenceOf = (row, base) => {
  if (row.evidence) {
    const p = join(base, row.evidence);
    if (existsSync(join(p, "events.jsonl"))) return p;
  }
  if (row.work) {
    const p = join(dirname(row.work), ".io-" + basename(row.work));
    if (existsSync(join(p, "events.jsonl"))) return p;
  }
  return null;
};

const files = arg("out") ? [resolve(arg("out"))] : readdirSync("out").filter((f) => f.endsWith(".jsonl")).sort().map((f) => resolve("out", f));

const rows = [];
for (const file of files) for (const row of parse(file)) if (row.found !== undefined) rows.push({ file, row });

const tally = {};
let unscoreable = 0;
console.log("combo                                      r  kept  found  turns   secs  ending    prose  len");
for (const { file, row } of rows) {
  const evidence = evidenceOf(row, dirname(file));
  if (!evidence) {
    unscoreable += 1;
    continue;
  }
  const events = parse(join(evidence, "events.jsonl"));
  const kept = parse(join(evidence, "findings.jsonl")).length;
  const ending = reviewOutcome(events, kept);
  tally[ending.outcome] = (tally[ending.outcome] || 0) + 1;
  console.log(
    `${String(row.combo || "?").padEnd(40)} r${row.run ?? "?"}  ${String(kept).padStart(4)}  ` +
      `${String(row.found ?? "?")}/${row.of ?? "?"}    ${String(row.turns ?? "?").padStart(3)}  ${String(row.seconds ?? "?").padStart(5)}  ` +
      `${ending.outcome.padEnd(8)}  ${String(ending.prose).padStart(5)}  ${String(ending.truncated).padStart(3)}`,
  );
}

console.log(`\n${rows.length} scored row(s), ${unscoreable} with no evidence left`);
console.log("endings:", tally);
