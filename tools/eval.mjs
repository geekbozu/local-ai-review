#!/usr/bin/env node
// A local sweep: run the review against a real repository, with a matrix of sampler settings, without GitHub.
//
// The GitHub loop costs a queue, a checkout, an artifact round-trip and a 90-minute timeout per data point. This runs the
// same code — inside a container with bubblewrap, git and node, so it is the sandboxed path and not a bypass — and reads
// its numbers from the event stream the review already writes.
//
//   node tools/eval.mjs --repo ../HonorAuditions --base origin/main \
//     --settings tools/eval/models.json --runs 2 --out out/eval.jsonl
//
// `samplers.json` is an array of { "name": "…", "config": { … } }: a whole .ai-review.json per combo, written into
// the fixture the harness just built. No environment override exists in the action, and none is needed here.
// Requires a reachable endpoint: AI_REVIEW_BASE_URL and AI_REVIEW_API_KEY in the environment, and Docker.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, mkdtempSync, existsSync, cpSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { device } from "./eval/device.mjs";
import { reviewOutcome } from "../src/lib/outcome.mjs";

const host = (p) => p.split("\\").join("/");

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const fixture = arg("fixture", null);

const base = arg("base", "origin/main");
const settingsFile = arg("settings");
const runs = Number(arg("runs", "1"));
// A sweep of zero runs exits 0 having measured nothing, and "NaN" (from --runs abc) silently does the same.
if (!Number.isInteger(runs) || runs < 1) {
  console.error("--runs must be an integer of 1 or more");
  process.exit(2);
}
const out = resolve(arg("out", "out/eval.jsonl"));
const image = arg("image", "ai-review-eval");

if (!fixture) {
  console.error("--fixture <name> is required: a real repository's diff moves between sweeps and cannot be compared");
  process.exit(2);
}
if (!settingsFile) {
  console.error("--settings <file.json> is required: an array of { name, modelSettings }");
  process.exit(2);
}
for (const key of ["AI_REVIEW_BASE_URL", "AI_REVIEW_API_KEY"]) {
  if (!process.env[key]) {
    console.error(`${key} must be set: the container needs an endpoint to talk to`);
    process.exit(2);
  }
}

const all = JSON.parse(readFileSync(settingsFile, "utf8"));
// The pile of models to test only grows, so a sweep can be narrowed: --only glm runs just those rows.
const only = arg("only", null);
const combos = only ? all.filter((c) => c.name.toLowerCase().includes(only.toLowerCase())) : all;
if (!combos.length) {
  console.error(`no combo matches --only ${only}; ${settingsFile} has: ${all.map((c) => c.name).join(", ")}`);
  process.exit(2);
}

// A model box serves one request at a time and drops its prefix cache between unrelated requests, so two sweeps against
// the SAME endpoint do not halve the wall time: they corrupt both. Two endpoints are independent hardware, so the lock is
// per endpoint rather than global — a tiiny sweep and a llama-swap sweep run side by side without touching each other.
const endpoint = String(process.env.AI_REVIEW_BASE_URL || "none").replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/[^\w.-]/g, "_");
const lock = join(process.cwd(), "out", `eval-${endpoint}.lock`);
mkdirSync(dirname(lock), { recursive: true });
try {
  writeFileSync(lock, String(process.pid), { flag: "wx" });
} catch {
  console.error(`${lock} exists — a sweep of ${endpoint} is already running (or exited badly; delete the file to continue)`);
  process.exit(3);
}
// A killed sweep leaves its `docker run` container alive, and that container keeps asking the model box for a review:
// five of them once. Labelled per endpoint, and pruned before a sweep starts, so an orphan cannot quietly compete for the
// device — and a sweep of one endpoint never kills the containers of another.
const pruneOrphans = () => {
  try {
    const ids = execFileSync("docker", ["ps", "-aq", "--filter", "label=ai-review-eval", "--filter", `label=ai-review-endpoint=${endpoint}`], { encoding: "utf8" })
      .split(String.fromCharCode(10))
      .filter(Boolean);
    if (ids.length) {
      execFileSync("docker", ["rm", "-f", ...ids], { stdio: "ignore" });
      console.error(`pruned ${ids.length} container(s) left by an earlier sweep of ${endpoint}`);
    }
  } catch {}
};

const releaseLock = () => {
  try {
    execFileSync("rm", ["-f", lock]);
  } catch {}
};
process.on("exit", releaseLock);
process.on("SIGINT", () => process.exit(130));

// A fixture is `base/` and `head/` plus `expect.json`: the harness commits base, then head, so every run sees the same
// diff and can be scored against the defects that are known to be in it. A real repository is fine for smoke tests and
// useless for comparison — its diff moves between sweeps.
const buildFixture = (name) => {
  const dir = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "eval", "fixtures", name);
  const work = mkdtempSync(join(tmpdir(), "fixture-"));
  const copy = (from, to) =>
    execFileSync("cp", ["-a", `${from}/.`, to], { stdio: "ignore" }) ??
    null;
  const git = (...args) => execFileSync("git", ["-C", work, ...args], { stdio: "ignore" });
  copy(join(dir, "base"), work);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "eval@example.com");
  git("config", "user.name", "eval");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  copy(join(dir, "head"), work);
  git("add", "-A");
  git("commit", "-qm", "change");
  return { work, expect: JSON.parse(readFileSync(join(dir, "expect.json"), "utf8")) };
};

const expectations = fixture ? JSON.parse(readFileSync(join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "eval", "fixtures", fixture, "expect.json"), "utf8")) : [];
const here = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const repo = join(here, "..");

// A row's `action` is the commit, and a sweep almost always runs on a working tree that is not that commit — the prompt
// or an extension under test is usually uncommitted, which is the whole point of testing it. Measured cost of not saying
// so: a full table of rows could not be attributed to the code that produced them, and 290 of 311 could not be re-scored
// at all. So the row carries a hash of the files the review executes, and a sweep that runs dirty says it out loud.
const hashTree = (dirs) => {
  const hash = createHash("sha256");
  // The key is repo-relative and built during the walk, never sliced off an absolute path: slicing made the digest
  // depend on how `repo` was spelled, so the same tree hashed differently from a worktree or a relative cwd.
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, `${prefix}/${name}/`);
      else hash.update(`${prefix}/${name}`).update(readFileSync(p));
    }
  };
  for (const d of dirs) walk(join(repo, d), `${d}/`);
  return hash.digest("hex").slice(0, 12);
};
const srcHash = hashTree(["src"]);
const dirty = (() => {
  try {
    return execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).split(String.fromCharCode(10)).filter(Boolean);
  } catch {
    return [];
  }
})();
if (dirty.length) console.error(`running on a dirty tree (${dirty.length} path(s)); rows record src ${srcHash}`);
mkdirSync(dirname(out), { recursive: true });

execFileSync("docker", ["build", "-q", "-t", image, join(here, "eval")], { stdio: "inherit" });

// The numbers come from the event stream, never from what was posted: the poster's floors, markers and caps are policy,
// and a sweep is asking what the *model* did.
const metrics = (eventsPath, findingsPath, seconds) => {
  const lines = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8").split("\n") : [];
  const tools = {};
  const calls = [];
  const decoded = [];
  let turns = 0;
  let answered = false;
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
  }
  const hit = [];
  const scored = existsSync(findingsPath)
    ? readFileSync(findingsPath, "utf8").split(String.fromCharCode(10)).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    : [];

  // One predicate decides whether a finding answers an expectation, and both `hit` and the extras set use it. They used
  // to disagree: extras ignored the comment-quote rule, so a finding that quoted the comment describing a defect instead
  // of the code counted toward neither list and vanished from every metric but the raw count.
  //
  // A code defect cannot be "found" by quoting the comment that talks about it — measured on the oracle output, where the
  // .single() expectation was satisfied by a finding quoting the misleading comment rather than the code.
  const isComment = (q) =>
    String(q || "")
      .split("\n")
      .filter((l) => l.trim())
      .every((l) => /^\s*(\/\/|#|--|\*)/.test(l));
  const answers = (want, f) => {
    const tokens = want.any || [want.quote || ""];
    return (
      String(f.path || "").includes(want.path) &&
      (!want.codeDefect || !isComment(f.quote)) &&
      tokens.some((t) => `${f.quote || ""}${f.body || ""}`.toLowerCase().includes(t.toLowerCase()))
    );
  };

  const matched = new Set();
  let duplicates = 0;
  for (const want of expectations) {
    const claimed = scored.filter((f) => answers(want, f));
    if (claimed.length) hit.push(want.id);
    for (const f of claimed) matched.add(f);
    // Findings beyond the first that answers one expectation are restatements of it. Counting extras here instead (as
    // scored.length - hit.length did) labelled fiction as restatement and missed a finding that answered two
    // expectations on one path.
    duplicates += Math.max(0, claimed.length - 1);
  }

  const { outcome: ending, prose, truncated } = reviewOutcome(decoded, scored.length);
  // A run where the environment failed is not a model result. Measured: llama-swap answered one run with
  // "server is shutting down" and zero assistant messages, and it entered the sweep as `stalled, found 0/6` — a broken
  // container scored as a model that found nothing. It is excluded from the table rather than ranked last.
  const outcome = answered ? ending : "skipped";

  return {
    seconds,
    turns,
    answered,
    // How the run ended, not only what it kept: a zero needs a reason, or it is read as a clean pass.
    outcome,
    prose,
    // Turns cut off at maxTokens. A stalled row with this set is a budget problem, not a prompt problem.
    truncated,
    // What the model actually filed, as opposed to what it claimed in prose.
    findings: scored.length,
    reports: tools.report_finding || 0,
    withdraws: tools.withdraw_finding || 0,
    updates: tools.update_finding || 0,
    lists: tools.list_findings || 0,
    bash: tools.bash || 0,
    distinct: new Set(calls).size,
    calls: calls.length,
    ...(expectations.length ? { found: hit.length, of: expectations.length, missing: expectations.map((e) => e.id).filter((id) => !hit.includes(id)) } : {}),
    ...(expectations.length
      ? {
          extras: scored.filter((f) => !matched.has(f)).map((f) => ({ severity: f.severity, path: f.path, quote: f.quote, body: f.body })),
          // Findings beyond the number of defects they cover: restatement is a different failure from fiction, and the
          // extras list cannot see it. Measured: one run kept 8 findings for 5 defects with zero extras.
          restated: duplicates,
        }
      : {}),
  };
};

pruneOrphans();

// Any OpenAI-compatible endpoint works; only a device that keeps one model resident needs to be told which to load. That
// is an adapter, chosen with --device, and the default does nothing.
const box = device({ kind: arg("device", "none"), baseUrl: process.env.AI_REVIEW_BASE_URL, key: process.env.AI_REVIEW_API_KEY });

const rows = [];
for (const combo of combos) {
  await box.ensure(combo.config.model);
  for (let run = 1; run <= runs; run += 1) {
    // Per run, so a run cannot be polluted by the previous one's working tree.
    const built = fixture ? buildFixture(fixture) : null;
    const target = built.work;
    // Sibling of the work tree, never inside it: the agent can read anything under /work.
    const io = join(dirname(target), `.io-${basename(target)}`);
    mkdirSync(io, { recursive: true });
    // "deviceDefaults": true means "whatever this box runs when nobody configures it" — the row worth measuring first,
    // and one that cannot be transcribed wrong because it is read from the device.
    const settings = combo.config.deviceDefaults
      ? { ...combo.config, modelSettings: { ...(await box.defaults()), ...(combo.config.modelSettings || {}) }, deviceDefaults: undefined }
      : combo.config;
    // Read once: the config file and the row must describe the same client patience.
    const providerTimeoutMs = combo.providerTimeoutMs || 900000;

    // The exact config the run gets, computed once and used for both the file and the row. They disagreed: the settings
    // file sets contextBudget inside `config`, which is spread last, so the fixture ran at 64000 while the row recorded
    // the 32000 fallback. A row that names a limit the run did not have is worse than a row with no limit at all.
    const effective = {
      rules: [],
      severityFloor: "low",
      maxTurns: combo.maxTurns || 20,
      // A deployment fact, and the one this box needs: without it a run grows to the whole 131k window, and every
      // later turn pays a four-minute prefill until the device cuts the request at ten minutes. It is not a default
      // — the action ships 0 — but every deployment that runs on this hardware has to say it.
      contextBudget: combo.contextBudget || 32000,
      // The client's own patience is a hardware fact, not a default: at 300 s a slow model's first turn is
      // aborted mid-stream and the row reads as a model failure. Measured on GLM under a 1.9k-token prompt:
      // 'Request timed out.: This operation was aborted' after 849 s of work.
      providerTimeoutMs,
      ...settings,
    };
    writeFileSync(join(target, ".ai-review.json"), JSON.stringify(effective, null, 2));
    const started = Date.now();
    let failure = null;
    try { execFileSync(
      "docker",
      [
        "run", "--rm",
        "--label", "ai-review-eval",
        "--label", `ai-review-endpoint=${endpoint}`,
        // bubblewrap needs mount and pid namespaces, which Docker's default capability set forbids. Narrower than
        // --privileged, and it is what makes a sweep test the sandboxed path rather than a bypass.
        "--cap-add", "SYS_ADMIN", "--cap-add", "SYS_PTRACE",
        "--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined",
        // Two mounts, and the second one is the point: the agent's cwd is /work, so anything the harness writes inside it
        // is a file the agent can read. A run found its predecessor's transcript there — `events.jsonl` carries the last
        // review of the same diff — and concluded "the change was already reviewed by someone else (or I am in a
        // simulation)" before reporting nothing. Output goes to a sibling directory instead.
        "-v", `${host(target)}:/work`,
        "-v", `${host(io)}:/io`,
        "-v", `${host(join(here, ".."))}:/action:ro`,
        "-w", "/work",
        "-e", `AI_REVIEW_BASE_URL=${process.env.AI_REVIEW_BASE_URL}`,
        "-e", `AI_REVIEW_API_KEY=${process.env.AI_REVIEW_API_KEY}`,
        "-e", `BASE_REF=${base}`,
        "-e", "GITHUB_WORKSPACE=/work",
        "-e", "RUNNER_TEMP=/io",
        "-e", "FINDINGS_FILE=/io/findings.jsonl",
        "-e", "EVENTS_FILE=/io/events.jsonl",
        "-e", "NOTES_FILE=/io/notes.txt",
        "-e", "PROMPT_FILE=/io/prompt.txt",
        "-e", "TRANSCRIPT_FILE=/io/transcript.md",
        "-e", "PI_CODING_AGENT_DIR=/io/pi-cache",
        image,
        "sh", "-c", "mkdir -p /io && node /action/src/review.mjs",
      ],
      { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
    );
    } catch (err) {
      // A failed run is a row, not the end of the sweep: the reason is the most useful thing a sweep can print.
      failure = String(err.stderr || err.stdout || err.message).trim().split(String.fromCharCode(10)).slice(-4).join(" | ");
    }
    // The evidence a row is scored from is events.jsonl and findings.jsonl in the io directory, and that directory lived
    // in tmpdir: one reboot and the row is a number nobody can re-examine. It is copied out before the next run starts.
    const evidence = join(dirname(out), "evidence", `${started}`, `${(combo.name || "unnamed").replace(/[^\w.]+/g, "-")}-r${run}`);
    try {
      mkdirSync(dirname(evidence), { recursive: true });
      cpSync(io, evidence, { recursive: true });
    } catch (err) {
      console.error(`could not keep the evidence for this row: ${err.message}`);
    }
    const row = {
      at: new Date().toISOString(),
      sweep: `${process.pid}@${started}`,
      evidence: evidence.slice(dirname(out).length + 1),
      // Which fixture, because `found 4 of 6` is meaningless without it and a sweep file's name is not a record.
      fixture: fixture || null,
      action: execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
      // What actually ran, which the commit cannot say when the tree is dirty.
      src: srcHash,
      dirty: dirty.length,
      // Which prompt produced this row, and on which sampler. Without these, an A/B result is a filename and a memory:
      // the prompt lives in the working tree, so an uncommitted variant has no other identity.
      prompt: createHash("sha256").update(readFileSync(join(here, "..", "src", "lib", "prompt.mjs"))).digest("hex").slice(0, 12),
      // The settings that decide how much room a turn has, named on every row. Without them a row is not a measurement:
      // "stalled after 3 turns" means one thing at 16k output tokens and another at 32k, and the same run reads as a
      // capability result either way.
      limits: {
        contextBudget: effective.contextBudget,
        maxTokens: effective.modelSettings?.maxTokens,
        contextWindow: effective.modelSettings?.contextWindow,
        thinking: effective.thinking,
        enableThinking: effective.modelSettings?.chatTemplateKwargs?.enable_thinking,
        providerTimeoutMs,
        maxTurns: effective.maxTurns,
      },
      samplers: Object.fromEntries(
        ["temperature", "topP", "topK", "minP", "presencePenalty", "repeatPenalty", "thinkingFormat", "reasoning"].map((k) => [
          k,
          combo.config.modelSettings?.[k],
        ]),
      ),
      combo: combo.name || "unnamed",
      run,
      work: target,
      ...(failure ? { error: failure.slice(0, 400) } : {}),
      ...metrics(join(io, "events.jsonl"), join(io, "findings.jsonl"), Math.round((Date.now() - started) / 1000)),
    };
    rows.push(row);
    writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    console.log(
      `${row.combo.padEnd(18)} r${run}  ${String(row.turns).padStart(3)} turns  ${String(row.seconds).padStart(4)}s  ` +
        `ctx ${row.limits.contextBudget} mt ${row.limits.maxTokens} think ${row.limits.thinking}  ` +
        `rep ${row.reports} wd ${row.withdraws} upd ${row.updates} list ${row.lists}  ` +
        `kept ${row.findings}  ${row.outcome}${row.prose ? `/${row.prose} prose` : ""}${row.truncated ? `/${row.truncated} len` : ""}  distinct ${row.distinct}/${row.calls}  ` +
        (expectations.length ? `found ${row.found}/${row.of}  ` : "") + `${row.error ? `ERROR ${row.error.slice(0, 90)}` : row.outcome === "skipped" ? "SKIPPED (environment)" : row.answered ? "" : "NO ANSWER"}`,
    );
  }
}

// The summary a sweep exists for: which combination finished, and which one kept anything.
console.log("\ncombo              runs  avg turns  avg secs  kept  rep/cln/stall  distinct/total");
for (const combo of combos) {
  const mine = rows.filter((r) => r.combo === (combo.name || "unnamed"));
  if (!mine.length) continue;
  const avg = (k) => (mine.reduce((n, r) => n + r[k], 0) / mine.length).toFixed(1);
  const ends = ["reported", "clean", "stalled", "skipped"].map((o) => mine.filter((r) => r.outcome === o).length);
  console.log(
    `${(combo.name || "unnamed").padEnd(18)} ${String(mine.length).padStart(4)}  ${avg("turns").padStart(9)}  ` +
      `${avg("seconds").padStart(8)}  ${avg("findings").padStart(4)}  ${ends.join("/").padEnd(13)}  ` +
      `${(mine.reduce((n, r) => n + r.distinct, 0) / mine.length).toFixed(0)}/${(mine.reduce((n, r) => n + r.calls, 0) / mine.length).toFixed(0)}`,
  );
}
console.log(`\nrows: ${out}`);
