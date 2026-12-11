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
    "AI_REVIEW_WORKSPACE",
    "AI_REVIEW_IO",
    "AI_REVIEW_BASE_REF",
    "AI_REVIEW_FINDINGS",
    "AI_REVIEW_EVENTS",
    "AI_REVIEW_PROMPT",
    "AI_REVIEW_TRANSCRIPT",
    "PI_CODING_AGENT_DIR",
    "AI_REVIEW_BASE_URL",
    "AI_REVIEW_API_KEY",
    "AI_REVIEW_AGENT_NETWORK",
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const cwd = process.cwd();
  Object.assign(process.env, {
    AI_REVIEW_WORKSPACE: repo,
    AI_REVIEW_IO: repo,
    AI_REVIEW_BASE_REF: "origin/main",
    AI_REVIEW_FINDINGS: join(repo, "findings.jsonl"),
    AI_REVIEW_EVENTS: join(repo, "events.jsonl"),
    AI_REVIEW_PROMPT: join(repo, "prompt.txt"),
    AI_REVIEW_TRANSCRIPT: join(repo, "transcript.md"),
    PI_CODING_AGENT_DIR: join(repo, ".pi-cache"),
    AI_REVIEW_BASE_URL: "http://127.0.0.1:9/v1",
    AI_REVIEW_API_KEY: "test",
    // These exercise the review's wiring, not the fence: the stand-in client is a local process, so the agent keeps a network
    // here. Socket mode is tested by the fence suite, which needs a real sandbox.
    AI_REVIEW_AGENT_NETWORK: "full",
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

// The composition nothing executed: `run()` in no-network mode builds a shell launcher and starts it. Every test elsewhere
// pinned the network to "full", and the dry run returns before a child exists, so the string `run()` builds was never handed
// to a shell - which is how `&;` shipped. This one lets it through, unfenced, with a stand-in client.
test("a no-network run executes the launcher it builds", { skip: process.platform === "win32" && "no unix sockets on Windows" }, async () => {
  const repo = tempRepo();
  const result = await withRepo(repo, () => {
    process.env.AI_REVIEW_AGENT_NETWORK = "socket";
    return run({
      sandbox: false,
      clientArgv: [process.execPath, join(import.meta.dirname, "fixtures", "fake-pi.mjs")],
    });
  });
  assert.equal(result.findings, 1, "the relay started, the shell exec'd the client, and the review finished");
});

// The tool list, the extension list and the terminating result moved to `test/plan.test.mjs`, where they are asserted as
// the values the product builds rather than as text in three files. The registry check survives here as behaviour: a real
// run has to reach its ending.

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
    "the review stalled: 1 tool call(s), no finding and no finish_review",
    "boundary is \"bwrap\" and bubblewrap is not installed: the review will not run unfenced",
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
// applies is named by whatever started the process, in the deployment file beside the run — a review must never decide for
// itself that the runtime it cannot see is a boundary.

