import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/review.mjs";

// The workflow's wiring, exercised for real. Written after a refactor dropped imports that no test touched: a
// twenty-second review failed on a board with `ReferenceError: mkdirSync is not defined` while 58 tests passed, because
// nothing executed `run()`.
//
// Everything here goes through `run(options)`. Env is used for *paths* only — there is deliberately no environment
// variable that can switch the sandbox off or swap the client, because such a flag is a flag that eventually gets set.

const NL = String.fromCharCode(10);

const tempRepo = () => {
  const repo = mkdtempSync(join(tmpdir(), "ai-review-"));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(repo, ".ai-review.json"), JSON.stringify({ rules: [], model: "test/model" }));
  writeFileSync(join(repo, "a.txt"), "one" + NL);
  git("add", "-A");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo, "changed.txt"), "two" + NL);
  git("add", "-A");
  git("commit", "-qm", "change");
  return repo;
};

// Paths come from the environment in production; here they point at a temporary repository, and are restored afterwards.
const withRepo = async (repo, fn) => {
  const keys = [
    "GITHUB_WORKSPACE",
    "RUNNER_TEMP",
    "BASE_REF",
    "FINDINGS_FILE",
    "EVENTS_FILE",
    "NOTES_FILE",
    "PROMPT_FILE",
    "TRANSCRIPT_FILE",
    "PI_CODING_AGENT_DIR",
    "AI_REVIEW_BASE_URL",
    "AI_REVIEW_API_KEY",
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const cwd = process.cwd();
  Object.assign(process.env, {
    GITHUB_WORKSPACE: repo,
    RUNNER_TEMP: repo,
    BASE_REF: "origin/main",
    FINDINGS_FILE: join(repo, "findings.jsonl"),
    EVENTS_FILE: join(repo, "events.jsonl"),
    NOTES_FILE: join(repo, "notes.txt"),
    PROMPT_FILE: join(repo, "prompt.txt"),
    TRANSCRIPT_FILE: join(repo, "transcript.md"),
    PI_CODING_AGENT_DIR: join(repo, ".pi-cache"),
    AI_REVIEW_BASE_URL: "http://127.0.0.1:9/v1",
    AI_REVIEW_API_KEY: "test",
  });
  process.chdir(repo);
  try {
    return await fn();
  } finally {
    process.chdir(cwd);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

test("the review workflow wires up end to end", async () => {
  const repo = tempRepo();
  const result = await withRepo(repo, () => run({ dry: true }));

  assert.equal(result.dryRun, true, "the workflow reached the point before the model call");
  assert.ok(existsSync(join(repo, "ai-review-frozen", "meta.json")), "the frozen policy the poster reads was written");
});

// The half a dry run cannot reach: the spawn, the event stream, the findings file, the report. Three import bugs and a
// dangling reference reached a board tonight because nothing executed this path.
test("a whole review runs against a stand-in client", async () => {
  const repo = tempRepo();
  const result = await withRepo(repo, () =>
    run({
      sandbox: false,
      clientArgv: [process.execPath, join(import.meta.dirname, "fixtures", "fake-pi.mjs")],
    }),
  );

  assert.equal(result.findings, 1, "the finding the client reported reached the summary");
  assert.equal(result.touched, 1, "the diff was read");
  assert.ok(existsSync(join(repo, "transcript.md")), "a transcript was rendered");
});

// Measured: `finish_review` was registered by the extension and left out of the client's `--tools` list, and pi treats an
// unnamed custom tool as absent. A real run then spent 26 turns discovering that the tool it was told to call did not
// exist, and the sweep built on it measured nothing. The two lists are checked against each other here.
test("every tool the findings extension registers is offered to the client", () => {
  const root = join(import.meta.dirname, "..");
  const extension = readFileSync(join(root, "src", "extensions", "report-finding.js"), "utf8");
  const registered = [...extension.matchAll(/name: "([a-z_]+)",\s*\n\s*label:/g)].map((m) => m[1]);
  assert.ok(registered.length >= 3, `expected the finding tools, parsed ${JSON.stringify(registered)}`);

  const workflow = readFileSync(join(root, "src", "review.mjs"), "utf8");
  const offered = workflow.match(/"--tools",\s*"([^"]+)"/)[1].split(",");
  for (const name of registered) assert.ok(offered.includes(name), `${name} is registered but not offered to the client`);

  // The other direction, which is the same defect with the opposite sign: a name left in --tools after its tool was
  // deleted is a promise to the client that nothing can keep.
  const builtin = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "codemode"]);
  for (const name of offered) {
    if (builtin.has(name)) continue;
    assert.ok(registered.includes(name), `${name} is offered to the client but no extension registers it`);
  }
});

// The same class of failure one level down: every file in src/extensions/ is copied into the agent's directory, but the
// `-e` list is hand-written and an extension that is copied and not named is loaded by nothing. New behaviour added as a
// file would then be absent from every run with no error anywhere.
test("every extension file is loaded by the client", () => {
  const root = join(import.meta.dirname, "..");
  const files = readdirSync(join(root, "src", "extensions")).filter((f) => f.endsWith(".js"));
  assert.ok(files.length, "expected the extension directory to hold files");

  const workflow = readFileSync(join(root, "src", "review.mjs"), "utf8");
  for (const file of files) {
    assert.ok(workflow.includes(`join(extDir, "${file}")`), `src/extensions/${file} is copied but never registered with -e`);
  }
});

// Measured on gemma: five runs answered with token soup, made no tool call and filed nothing, and passed as a clean
// review because stopReason was "stop" and nothing errored.
test("a model that reads nothing and reports nothing fails the run", async () => {
  const repo = tempRepo();
  await assert.rejects(
    () =>
      withRepo(repo, () =>
        run({
          sandbox: false,
          clientArgv: [process.execPath, join(import.meta.dirname, "fixtures", "fake-pi.mjs"), "silent"],
        }),
      ),
    /the review stalled/,
  );
});

// The other half of the same measurement: a client that read the change and then ended its turn, which must stop being
// counted as a clean review now that finish_review exists.
test("a model that reads and stops without finishing stalls the run", async () => {
  const repo = tempRepo();
  await assert.rejects(
    () =>
      withRepo(repo, () =>
        run({
          sandbox: false,
          clientArgv: [process.execPath, join(import.meta.dirname, "fixtures", "fake-pi.mjs"), "read-then-stop"],
        }),
      ),
    /no finding and no finish_review/,
  );
});

// Measured on a real board: a model that was not loaded answered 404, and the run went red even though nothing in the action
// was wrong. A consumer needs to be able to say "skipped" for that, and "failed" for a missing sandbox or a bad config.
test("only failures the action cannot fix are environmental", async () => {
  const { environmental } = await import("../src/review.mjs");
  const environmentalMessages = [
    '404: {"message":"\\"Qwen/Qwen3.6-35B-A3B\\" is not loaded."}',
    "fetch failed",
    "Request timed out.: This operation was aborted",
    "socket hang up",
    "the model never answered: 404",
  ];
  const ours = [
    "the model read nothing and reported nothing: no tool call was made",
    "bubblewrap is not installed on this runner",
    ".ai-review.json: severityFloor must be one of",
    "no endpoint: set AI_REVIEW_BASE_URL",
  ];
  for (const m of environmentalMessages) assert.equal(environmental(m), true, m);
  for (const m of ours) assert.equal(environmental(m), false, m);
});

// The shipped prompt lost its confidence field entirely when a severityFloor sentence was spliced into the wrong line:
// "severity," appeared twice and the reporting contract had no confidence bullet at all. The model was never told the
// field it is gated on. This asserts the contract is whole, not that it is worded any particular way.
test("the reporting contract names every field a finding is filed with", async () => {
  const { buildPrompt } = await import("../src/lib/prompt.mjs");
  const prompt = buildPrompt({ touched: ["a.ts"], baseRef: "origin/main", severityFloor: "medium" });
  const block = prompt.slice(prompt.indexOf("## Reporting"), prompt.indexOf("## When you are finished"));
  for (const field of ["name:", "path:", "line:", "severity:", "confidence:", "body:"]) {
    assert.ok(block.includes(field), `the reporting block must name ${field}`);
  }
  assert.ok(block.includes("nothing below medium is posted"), "the configured floor reaches the model");
  assert.equal((block.match(/severity:/g) || []).length, 1, "severity is described once, not twice");
});

// Two mechanisms, because the hosts differ: a plain Docker runner has bwrap; a gVisor host cannot run it. Which one
// applies is named in config, and "container" has to be declared by whatever started the process — a review must never
// decide for itself that the runtime it cannot see is a boundary.
test("sandbox: container refuses to run unless the caller declares the runtime is the boundary", async () => {
  const repo = tempRepo();
  writeFileSync(join(repo, ".ai-review.json"), JSON.stringify({ rules: [], model: "test/model", sandbox: "container" }));
  execFileSync("git", ["-C", repo, "commit", "-qam", "container"], { stdio: "ignore" });
  const saved = process.env.AI_REVIEW_BOUNDARY;
  delete process.env.AI_REVIEW_BOUNDARY;
  try {
    await assert.rejects(
      () => withRepo(repo, () => run({ sandbox: false, clientArgv: [process.execPath, join(import.meta.dirname, "fixtures", "fake-pi.mjs")] })),
      /AI_REVIEW_BOUNDARY=container/,
    );
  } finally {
    if (saved !== undefined) process.env.AI_REVIEW_BOUNDARY = saved;
  }
});

test("sandbox: container runs with the caller's declaration, and records which boundary produced the review", async () => {
  const repo = tempRepo();
  writeFileSync(join(repo, ".ai-review.json"), JSON.stringify({ rules: [], model: "test/model", sandbox: "container" }));
  execFileSync("git", ["-C", repo, "commit", "-qam", "container"], { stdio: "ignore" });
  const saved = process.env.AI_REVIEW_BOUNDARY;
  process.env.AI_REVIEW_BOUNDARY = "container";
  try {
    const result = await withRepo(repo, () =>
      run({ sandbox: false, clientArgv: [process.execPath, join(import.meta.dirname, "fixtures", "fake-pi.mjs")] }),
    );
    assert.equal(result.boundary, "container", "the run says what held the agent in");
  } finally {
    if (saved === undefined) delete process.env.AI_REVIEW_BOUNDARY;
    else process.env.AI_REVIEW_BOUNDARY = saved;
  }
});
