#!/usr/bin/env node
// A sweep: run the review against a fixture, with a matrix of settings, without GitHub.
//
// This is the dumb half. It writes a config, runs the container, and records what happened. It does not lock (whatever
// calls it owns that), does not load models (the action's loader does, from the config it writes) and does not score
// findings against expectations (tools/report.mjs prints them beside the defects for a reader to judge).
//
//   node tools/sweep.mjs --fixture vending-supabase --base origin/main \
//     --settings tools/eval/settings/qwen4.json --runs 3 --loader llama-swap --out out/qwen4.jsonl
//
// Requires AI_REVIEW_BASE_URL and AI_REVIEW_API_KEY in the environment, and Docker.

import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { metrics } from "./eval/metrics.mjs";

const here = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const repo = join(here, "..");
const host = (p) => p.split("\\").join("/");

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const fixture = arg("fixture");
const base = arg("base", "origin/main");
const settingsFile = arg("settings");
const runs = Number(arg("runs", "1"));
const out = resolve(arg("out", "out/sweep.jsonl"));
const image = arg("image", "ai-review-eval");
const loader = arg("loader", "none");
const only = arg("only");

if (!fixture) {
  console.error("--fixture <name> is required: a real repository's diff moves between sweeps and cannot be compared");
  process.exit(2);
}
if (!settingsFile) {
  console.error("--settings <file.json> is required: an array of { name, config }");
  process.exit(2);
}
if (!Number.isInteger(runs) || runs < 1) {
  console.error("--runs must be an integer of 1 or more");
  process.exit(2);
}
// The key is optional: a keyless endpoint is a documented deployment, and a sweep that refused one could not measure it.
for (const key of ["AI_REVIEW_BASE_URL"]) {
  if (!process.env[key]) {
    console.error(`${key} must be set: the container needs an endpoint to talk to`);
    process.exit(2);
  }
}
if (!["none", "tiiny", "llama-swap"].includes(loader)) {
  console.error(`--loader must be one of none, tiiny, llama-swap; got ${loader}`);
  process.exit(2);
}

const all = JSON.parse(readFileSync(settingsFile, "utf8"));
const combos = only ? all.filter((c) => c.name.toLowerCase().includes(only.toLowerCase())) : all;
if (!combos.length) {
  console.error(`no combo matches --only ${only}; ${settingsFile} has: ${all.map((c) => c.name).join(", ")}`);
  process.exit(2);
}

// The endpoint this sweep talks to. The lock lives in the caller, but a container label has to be here: a killed sweep
// leaves its container running, and that container keeps asking the box for a review. Scoped per endpoint so a sweep of
// one box never removes another box's container.
const endpoint = String(process.env.AI_REVIEW_BASE_URL).replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/[^\w.-]/g, "_");

const pruneOrphans = () => {
  try {
    const ids = execFileSync("docker", ["ps", "-aq", "--filter", "label=ai-review-eval", "--filter", `label=ai-review-endpoint=${endpoint}`], { encoding: "utf8" })
      .split(String.fromCharCode(10))
      .filter(Boolean);
    if (ids.length) {
      execFileSync("docker", ["rm", "-f", ...ids], { stdio: "ignore" });
      console.error(`pruned ${ids.length} orphan container(s) for ${endpoint}`);
    }
  } catch {}
};

// A row is only as good as its evidence. A digest of the files the review executes, keyed repo-relative so the same tree
// hashes the same from any working directory, plus whether the tree was dirty — a sweep usually runs uncommitted code.
const hashTree = (dirs) => {
  const hash = createHash("sha256");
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

const buildFixture = (name) => {
  const dir = join(here, "eval", "fixtures", name);
  const work = mkdtempSync(join(tmpdir(), "fixture-"));
  const git = (...args) => execFileSync("git", ["-C", work, ...args], { stdio: "ignore" });
  cpSync(join(dir, "base"), work, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "eval@example.com");
  git("config", "user.name", "eval");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  cpSync(join(dir, "head"), work, { recursive: true });
  git("add", "-A");
  git("commit", "-qm", "change");
  return work;
};

mkdirSync(dirname(out), { recursive: true });
execFileSync("docker", ["build", "-q", "-t", image, join(here, "eval")], { stdio: "inherit" });
pruneOrphans();

const rows = [];
for (const combo of combos) {
  for (let run = 1; run <= runs; run += 1) {
    const target = buildFixture(fixture);
    // Sibling of the work tree, never inside it: anything under /work is a file the agent can read, and a run found its
    // predecessor's transcript there and concluded the change had already been reviewed.
    const io = join(dirname(target), `.io-${basename(target)}`);
    mkdirSync(io, { recursive: true });

    // The exact config the container gets, computed once and used for both the file and the row: the settings file used
    // to set a budget that the row recorded differently, so a row named a limit the run did not have.
    const effective = {
      severityFloor: "low",
      maxTurns: combo.maxTurns || 20,
      contextBudget: combo.contextBudget || 32000,
      providerTimeoutMs: combo.providerTimeoutMs || 900000,
      ...combo.config,
    };
    writeFileSync(join(target, ".ai-review.json"), JSON.stringify(effective, null, 2));

    const started = Date.now();
    let failure = null;
    let containerLog = "";
    try {
      const run = spawnSync("docker", [
        "run", "--rm",
        "--label", "ai-review-eval",
        "--label", `ai-review-endpoint=${endpoint}`,
        // bubblewrap needs mount and pid namespaces, which Docker's default capabilities forbid. Narrower than
        // --privileged, and it is what makes a sweep exercise the sandboxed path rather than a bypass.
        "--cap-add", "SYS_ADMIN", "--cap-add", "SYS_PTRACE",
        "--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined",
        "-v", `${host(target)}:/work`,
        "-v", `${host(io)}:/io`,
        "-v", `${host(repo)}:/action:ro`,
        "-w", "/work",
        "-e", `AI_REVIEW_BASE_URL=${process.env.AI_REVIEW_BASE_URL}`,
        ...(process.env.AI_REVIEW_API_KEY ? ["-e", `AI_REVIEW_API_KEY=${process.env.AI_REVIEW_API_KEY}`] : []),
        "-e", `AI_REVIEW_BASE_REF=${base}`,
        // The loader is the deployment's, and this container is the deployment: `--loader tiiny` used to be written into the
        // fixture's config as a repository key, which the review no longer reads, so the sweep measured a backend it never made
        // ready.
        "-e", `AI_REVIEW_LOADER=${loader}`,
        "-e", "AI_REVIEW_WORKSPACE=/work",
        "-e", "AI_REVIEW_IO=/io",
        "-e", "AI_REVIEW_FINDINGS=/io/findings.jsonl",
        "-e", "AI_REVIEW_EVENTS=/io/events.jsonl",
        "-e", "AI_REVIEW_PROMPT=/io/prompt.txt",
        "-e", "AI_REVIEW_TRANSCRIPT=/io/transcript.md",
        "-e", "PI_CODING_AGENT_DIR=/io/pi-cache",
        image,
        "sh", "-c", "mkdir -p /io && node /action/src/review.mjs",
      ], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
      // A skip exits 0, so `execFileSync` would drop stderr — which is where the reason is written. `run` is the
      // spawnSync result; reading `out` here silently stored the sweep's own output path instead.
      containerLog = String(run.stdout || "") + String(run.stderr || "");
      if (run.status !== 0) {
        failure = String(run.stderr || run.stdout || `docker exited ${run.status}`).trim().split(String.fromCharCode(10)).slice(-4).join(" | ");
      }
    } catch (err) {
      // A failed spawn is a row, not the end of the sweep: the reason is the most useful thing a sweep can print.
      failure = String(err.message || err);
    }

    // A skip exits 0, so nothing in the row explains it. The container log is the only record of why.
    try {
      writeFileSync(join(io, "container.log"), containerLog);
    } catch {}
    const skipReason = /AI review skipped, outside the action.s control: (.*)/.exec(containerLog)?.[1]?.slice(0, 300);

    // The evidence the row is scored from lived in tmpdir and a reboot ate it: 290 of 311 rows became unscoreable.
    const evidence = join(dirname(out), "evidence", String(started), `${(combo.name || "unnamed").replace(/[^\w.]+/g, "-")}-r${run}`);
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
      fixture,
      loader,
      action: execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
      src: srcHash,
      dirty: dirty.length,
      // Which prompt produced this row: the prompt lives in the working tree, so an uncommitted variant has no identity.
      prompt: createHash("sha256").update(readFileSync(join(repo, "src", "lib", "prompt.mjs"))).digest("hex").slice(0, 12),
      limits: {
        contextBudget: effective.contextBudget,
        maxTokens: effective.modelSettings?.maxTokens,
        contextWindow: effective.modelSettings?.contextWindow,
        thinking: effective.thinking,
        enableThinking: effective.modelSettings?.chatTemplateKwargs?.enable_thinking,
        providerTimeoutMs: effective.providerTimeoutMs,
        maxTurns: effective.maxTurns,
      },
      combo: combo.name || "unnamed",
      run,
      ...(failure ? { error: failure.slice(0, 400) } : {}),
      // A skipped run has no error; its reason is the point.
      ...(skipReason ? { skipReason } : {}),
      ...metrics(join(io, "events.jsonl"), join(io, "findings.jsonl"), Math.round((Date.now() - started) / 1000)),
    };
    rows.push(row);
    writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    console.log(
      `${row.combo.padEnd(34)} r${run}  ${String(row.turns).padStart(3)} turns  ${String(row.seconds).padStart(4)}s  ` +
        `kept ${String(row.findings).padStart(2)}  ${String(row.outcome ?? "-").padEnd(8)}  ${row.outputTokens ?? "?"} tok  ` +
        (row.error ? `ERROR ${row.error.slice(0, 90)}` : row.outcome === "skipped" ? "SKIPPED (environment)" : ""),
    );
  }
}

console.log("\ncombo                               runs  turns  secs  kept  outcome");
for (const combo of combos) {
  const mine = rows.filter((r) => r.combo === (combo.name || "unnamed"));
  if (!mine.length) continue;
  const avg = (k) => (mine.reduce((n, r) => n + r[k], 0) / mine.length).toFixed(1);
  const ends = ["reported", "clean", "stalled", "skipped"].map((o) => mine.filter((r) => r.outcome === o).length).join("/");
  console.log(`${(combo.name || "unnamed").padEnd(34)} ${String(mine.length).padStart(4)}  ${avg("turns").padStart(5)}  ${avg("seconds").padStart(4)}  ${avg("findings").padStart(4)}  ${ends}`);
}
console.log(`\nrows: ${out}\nreport: node tools/report.mjs --out ${out}`);
