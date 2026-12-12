import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFixture, fixtureDir } from "../tools/eval/fixture.mjs";
import { metrics } from "../tools/eval/metrics.mjs";

// The harness's own git init/commit path against a Python fixture: if this passes, `--fixture vending-python` builds
// the same two-commit history every other fixture is scored from, and the scoring code needs no language branch.
const { work, expect } = buildFixture("vending-python");
const git = (...args) => execFileSync("git", ["-C", work, ...args], { encoding: "utf8" });
const numstat = git("diff", "--numstat", "refs/remotes/origin/main").trim().split("\n").map((l) => l.split("\t"));
const changed = numstat.map((n) => n[2]).sort();
const head = (path) => readFileSync(join(fixtureDir("vending-python"), "head", path), "utf8");


test("every expectation names a path that is both in the diff and in head/", () => {
  for (const want of expect) {
    assert.ok(changed.includes(want.path), `${want.id} expects ${want.path}, which is not in the diff`);
    assert.ok(existsSync(join(fixtureDir("vending-python"), "head", want.path)), `${want.id}: head/${want.path} is missing`);
  }
});



// A clean checkout has no `out/`, and it is the live sweep directory besides: the test's files go to a temp dir
// that is removed afterwards.
const scratch = mkdtempSync(join(tmpdir(), "eval-python-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

// One assistant turn, so `answered` reads true and nothing else distracts.

test("metrics reads a stream without a language branch: turns, usage, calls and findings", () => {
  const events = join(scratch, "events.jsonl");
  const findings = join(scratch, "findings.jsonl");
  const usage = { input: 100, output: 20 };
  writeFileSync(
    events,
    [
      { type: "message_end", message: { role: "assistant", usage } },
      // the turn_end repeats the same usage record; it must be counted once
      { type: "turn_end", message: { usage } },
      { type: "tool_execution_start", toolName: "read", args: { path: "vending/payouts.py" } },
      { type: "tool_execution_start", toolName: "report_finding", args: { id: "payouts" } },
      { type: "message_end", message: { role: "assistant", usage: { input: 120, output: 30 } } },
      { type: "turn_end", message: { usage: { input: 120, output: 30 } } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n",
  );
  writeFileSync(findings, JSON.stringify({ name: "payouts", path: "vending/payouts.py", line: 3, severity: "high", confidence: 9, body: "b" }) + "\n");

  const m = metrics(events, findings, 10);
  assert.equal(m.answered, true, "an assistant message without an error is an answer");
  assert.equal(m.turns, 2);
  assert.equal(m.outputTokens, 50, "the turn_end duplicate is not counted twice");
  assert.equal(m.findings, 1, "what was filed, not what was said");
  assert.equal(m.reports, 1);
  assert.notEqual(m.outcome, "skipped", "a run that answered is scored");
});
