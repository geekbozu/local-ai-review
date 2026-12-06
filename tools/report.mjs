#!/usr/bin/env node
// A sweep, as JSON: the planted defects beside what the model actually filed, in full.
//
// No scoring and no grid. The judgement is made by whoever reads this — the findings are the material, and a pass/fail
// column was computing a verdict from line adjacency and calling it a result.
//
//   node tools/report.mjs --out out/line2-qwen36.jsonl          → JSON on stdout
//   node tools/report.mjs --out out/line2-qwen36.jsonl --write  → also out/line2-qwen36.report.json

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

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

const outFile = arg("out", null);
if (!outFile) {
  console.error("usage: node tools/report.mjs --out <sweep.jsonl> [--write]");
  process.exit(2);
}

const fixture = arg("fixture", null);
const defectsOf = (name) => {
  const p = join("tools", "eval", "fixtures", name, "expect.json");
  return existsSync(p)
    ? JSON.parse(readFileSync(p, "utf8")).map((e) => ({ id: e.id, path: e.anchor?.path, line: e.anchor?.line, to: e.anchor?.to, defectiveIf: e.why }))
    : [];
};

// Where the findings for a run live: the evidence directory a kept row names, or the sibling of a legacy row's work tree.
const evidenceOf = (row, base) => {
  const candidates = [];
  if (row.evidence) candidates.push(join(base, row.evidence));
  if (row.work) candidates.push(join(dirname(row.work), ".io-" + basename(row.work)));
  return candidates.find((p) => existsSync(join(p, "findings.jsonl"))) || null;
};

const runs = [];
let fixtureName = fixture;
for (const row of parse(outFile)) {
  if (!row.evidence && !row.work) continue;
  fixtureName = fixtureName || row.fixture || null;
  const evidence = evidenceOf(row, dirname(outFile));
  const findings = evidence
    ? parse(join(evidence, "findings.jsonl")).map((f) => ({
        severity: f.severity,
        confidence: f.confidence,
        path: f.path,
        line: Number.isFinite(Number(f.line)) ? Number(f.line) : null,
        name: f.name,
        body: f.body,
      }))
    : [];
  runs.push({
    combo: row.combo,
    run: row.run,
    seconds: row.seconds,
    turns: row.turns,
    outcome: row.outcome,
    limits: row.limits,
    src: row.src,
    findings,
    note: evidence ? undefined : "the evidence for this row is gone; findings could not be read",
  });
}

const report = { sweep: outFile, fixture: fixtureName, defects: fixtureName ? defectsOf(fixtureName) : [], runs };
const text = JSON.stringify(report, null, 2);
if (process.argv.includes("--write")) {
  const target = outFile.replace(/\.jsonl$/, "") + ".report.json";
  writeFileSync(target, text + "\n");
  console.error(`wrote ${target}`);
}
console.log(text);
