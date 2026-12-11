// The run. Config decides whether there is a review at all; the action's inputs decide where the model is.
//
// Nothing here knows which repository it is in.

import { spawn, execFileSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync, rmSync, lstatSync, mkdirSync, readdirSync, cpSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, delimiter } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { defaultConfig, loadConfig, loadConfigFromRef } from "./lib/config.mjs";
import { normaliseBaseUrl } from "./lib/url.mjs";
import { openedFiles } from "./lib/coverage.mjs";
import { reviewOutcome } from "./lib/outcome.mjs";

import { parseDiff, touchedPaths, diffStats } from "./lib/diff.mjs";
import { buildPrompt } from "./lib/prompt.mjs";
import { renderTranscript } from "./lib/transcript.mjs";
import { resolveExecutable } from "./steps/sandbox.mjs";
import { bwrapAvailable, gvisorBundle, runscAvailable, sandboxArgv } from "./steps/fence.mjs";
import { startKeyProxy } from "./steps/proxy.mjs";
import { relayLaunch } from "./steps/relay.mjs";
import { loader as makeLoader } from "./steps/loader.mjs";
import { seedAgentDir, writeAgentDir } from "./steps/agent-dir.mjs";
import { runAgent } from "./steps/agent-run.mjs";

// Pinned by commit: pi fetches it once, and a checkout of that commit is never refetched on later runs.
const PI_RULES = process.env.PI_RULES || "git:github.com/code-yeongyu/pi-rules@96b65ff340de262e4fd7c09b191b97b5f3e67a19";
import { riskHints } from "./lib/triage.mjs";

// A checkout the runner owns can be owned by someone else when a previous run chowned it, and git then refuses with
// "detected dubious ownership" â€” which reads as "not a git repository". We are the process that checked this tree out,
// so trust it explicitly rather than depend on who owns it.
const git = (args, dir = process.cwd()) =>
  new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", dir, "-c", `safe.directory=${dir}`, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`git ${args.join(" ")}: ${err.trim()}`))));
  });

// A 45-minute job that prints nothing for 45 minutes is indistinguishable from a wedged one, and the only evidence
// afterwards was a JSONL file on a runner that no longer exists. This prints as it goes and the same numbers go to
// the step summary, so a log answers "was it working" without a re-run.

// The workflow. `options` is the seam tests use â€” a stand-in client, or a dry run that stops before the model. It is a
// function argument and never an environment variable: a flag that can switch the sandbox off is a flag that eventually
// gets set, and nothing in the environment should be able to do that.
export async function run(options = {}) {
  const env = process.env;
  const sandbox = options.sandbox !== false;

  // AI_REVIEW_ALLOW_DEFAULTS is the service saying it chose this repository: a repository that never opted in is still
  // reviewed, with defaults. The action keeps the opt-in, because any repository can add a workflow.
  // The service names the base commit, so the repository's settings are the ones on the base branch: a pull request that
  // changes the rules, the instructions or the budget must not be reviewed under its own version.
  // process.cwd(), not the workspace constant: this runs before that is read, and the checkout is the cwd in both the
  // action and the service.
  const fromRef = env.AI_REVIEW_CONFIG_REF ? loadConfigFromRef(env.AI_REVIEW_CONFIG_REF, process.cwd()) : null;
  // When a base commit is named, the checkout's own .ai-review.json is the pull request's copy and must never be read:
  // `fromRef || loadConfig()` meant that a base branch without a config file silently promoted the PR's file to policy -
  // its instructions into the reviewer's prompt, its rules over the tree, its severity floor over the findings. With no
  // config at the base, the defaults are the answer.
  const config = env.AI_REVIEW_CONFIG_REF
    ? fromRef || (env.AI_REVIEW_ALLOW_DEFAULTS ? defaultConfig() : null)
    : loadConfig() || (env.AI_REVIEW_ALLOW_DEFAULTS ? defaultConfig() : null);
  if (!config) {
    console.log(`No .ai-review.json at the repo root: this repository has not opted in. Nothing to do.`);
    writeOutcome({ skipped: "not opted in" });
    return { skipped: "not opted in" };
  }

  const baseRef = env.BASE_REF || "origin/main";
  // The repo's config wins: a workflow input is a deployment default for every repo that runs the action, while
  // `model` in .ai-review.json is one repository saying "this one". The old order made the config unreachable,
  // because the workflow always supplies its default and an env var that is always set is not a fallback.
  // A model the service resolved is final: it already turned `swap/qwen4` into a model on a named backend, and the
  // repository's namespaced name would address a place the backend does not know.
  const model = env.AI_REVIEW_MODEL_RESOLVED || config.model || env.AI_REVIEW_MODEL;
  const baseUrl = normaliseBaseUrl(env.AI_REVIEW_BASE_URL);
  const apiKeyEnv = env.AI_REVIEW_API_KEY_ENV || "AI_REVIEW_API_KEY";
  if (!model) throw new Error("no model: set AI_REVIEW_MODEL or .ai-review.json's model");
  if (!baseUrl) throw new Error("no endpoint: set AI_REVIEW_BASE_URL");
  if (!env[apiKeyEnv]) throw new Error(`${apiKeyEnv} is empty; the endpoint needs a key`);

  // What holds the agent in. The launcher is trusted and says so in a file next to the run — the service always writes
  // one, and a workflow does not — so the choice is configuration rather than an environment variable that can be set by
  // accident. A repository can ask for a stricter boundary than it is given, never a looser one.
  const deployment = (() => {
    try {
      return JSON.parse(readFileSync(join(env.RUNNER_TEMP || "", "deployment.json"), "utf8"));
    } catch {
      return null;
    }
  })();
  // The sampler belongs to the machine serving the model: temperature, top_p and the chat-template keyword that turns a
  // template's reasoning off are not a pull request's business, and a deployment that cannot set them cannot run the model.
  if (deployment?.sampling && typeof deployment.sampling === "object") {
    config.modelSettings = { ...config.modelSettings, ...deployment.sampling };
    // `thinking` is a top-level setting, not one of modelSettings, but it is still the deployment's word about the model
    // it serves — and the repository cannot change it, because the repository's config comes from the base commit. The
    // panel offers it as a sampling key, so it has to land somewhere that is read.
    if (["off", "minimal", "low", "medium", "high", "xhigh"].includes(deployment.sampling.thinking)) {
      config.thinking = deployment.sampling.thinking;
    }
  }
  // The deployment states the boundary it provided: "container" when this process already runs under gVisor, "bwrap" when
  // bubblewrap is the fence, "none" on a development machine.
  const declared = ["bwrap", "gvisor"].includes(deployment?.sandbox) ? deployment.sandbox : null;
  // The fence is the deployment's word, or the action's default. It is never the repository's: `.ai-review.json` is written
  // by the pull request under review, and a pull request must not choose the thing that contains it.
  const boundary = declared || "bwrap";
  // The fence is checked where it is built, below: each one refuses when it cannot be established.

  // The child never sees the endpoint key: it sees a loopback proxy that holds it.
  // Not process.cwd(): a composite action's working directory is the caller's, and relying on it produced
  // "git diff ...: warning: Not a git repository" on a run whose checkout had succeeded. GITHUB_WORKSPACE is the
  // checkout, and the line below makes the difference visible when they disagree.
  const workspace = env.GITHUB_WORKSPACE || process.cwd();

  // The agent's network, from the deployment. "socket" gives it no interface at all and one unix socket as its route out;
  // "full" gives it this container's network, which also reaches the admin API. A repository cannot choose, because its
  // config arrives with the pull request being reviewed.
  const noNetwork = String(env.AI_REVIEW_AGENT_NETWORK || "socket") !== "full";
  const ioDir = env.RUNNER_TEMP || join(workspace, "..", "io");
  const modelSocket = noNetwork ? join(ioDir, "model.sock") : null;
  const relayPort = Number(env.AI_REVIEW_RELAY_PORT || 47821);

  // A socket left by an earlier run in a directory that is not cleaned between jobs would fail the listen with EADDRINUSE.
  if (modelSocket) rmSync(modelSocket, { force: true });
  const proxy = await startKeyProxy({
    target: baseUrl,
    realKey: env[apiKeyEnv],
    ...(modelSocket ? { socketPath: modelSocket } : {}),
  });

  const tempRoot = env.RUNNER_TEMP || tmpdir();
  console.error(`[ai-review] workspace ${workspace} (cwd ${process.cwd()}), git repo: ${existsSync(join(workspace, ".git"))}`);
  const diff = await git(["diff", "-U10", `${baseRef}...HEAD`], workspace);
  const files = parseDiff(diff);
  const touched = touchedPaths(files);
  if (!touched.length) {
    console.log("The change is empty; nothing to review.");
    writeOutcome({ skipped: "empty diff" });
    return { skipped: "empty diff" };
  }

  // Only now is a load worth paying for: a pull request with nothing to review must not swap the box's resident model.
  // Load time is recorded apart from review time, because a sweep's wall clock is about the review, not the swap.
  let loadMs = 0;
  let loaderNote = "none";
  if (!options.dry) {
    // The service states its own hardware; a repository cannot name a loader the deployment does not run.
    const backend = makeLoader({ kind: env.AI_REVIEW_LOADER, baseUrl, key: env[apiKeyEnv] });
    loaderNote = backend.describe();
    const loadStarted = Date.now();
    try {
      await backend.ensure(model);
    } catch (err) {
      err.message = `${loaderNote}: ${err.message}`;
      throw err;
    }
    loadMs = Date.now() - loadStarted;
    console.error(`[ai-review] ${loaderNote} · ${model} ready in ${Math.round(loadMs / 1000)} s`);
  }

  // The extension loads and matches the rules; this only makes sure it reads the base branch's copy of them.
  // Freeze what the poster will judge by, before the agent has run. `.git` lives in the workspace, and the workspace is
  // the one tree the sandbox may write: an agent that moves `origin/main` can otherwise choose both the diff its quotes
  // anchor to and the floor that decides what posts. This directory is outside every bind, so the child can read it and
  // cannot change it.
  // In the per-job temp, which is not writable by the child (only two files there are bound), and which cannot
  // outlive the job. A sibling of the workspace would also be outside the binds, but it would persist between jobs,
  // and a crash before this write would let the poster read the previous run's diff.
  // The policy that decides what is *posted* comes from the base ref, not from the pull request's own copy of the
  // config: otherwise a PR sets severityFloor to low and confidenceFloor to 0 and grades itself. The review's own
  // behaviour (model, samplers, budget) stays whatever the checkout says; this is only the part that judges it.
  const basePolicy = loadConfigFromRef(baseRef, workspace);

  const frozenDir = env.FROZEN_DIR || join(tempRoot, "ai-review-frozen");
  const head = (await git(["rev-parse", "HEAD"], workspace)).trim();
  rmSync(frozenDir, { recursive: true, force: true });
  mkdirSync(frozenDir, { recursive: true });
  writeFileSync(join(frozenDir, "diff.txt"), diff);
  writeFileSync(
    join(frozenDir, "meta.json"),
    JSON.stringify({
      floor: basePolicy?.severityFloor ?? config.severityFloor,
      confidenceFloor: basePolicy?.confidenceFloor ?? config.confidenceFloor,
      ignore: basePolicy?.ignore ?? config.ignore,
      baseRef,
      head,
    }),
  );

  // Rules are not pinned to the base. The restore only rewrote files in a checkout the agent can write, and pi-rules
  // re-reads them after every tool result: a pull request could put its own rule text back and be judged by it. A measure
  // that holds only until the model runs a command is worse than none, because it reads like a guarantee. What the review
  // follows is the repository as it is, and the PR's rule changes are in the diff like any other change. Open issue: rules
  // want to be dynamic *and* outside the agent's reach, which pi-rules cannot express today - see docs/deferred.md.
  // Risk hints order the agent's attention; they do not scale its effort. Thoroughness is uniform, the budget is
  // one number, and what is bounded is the work rather than how much any particular line deserves.
  const hints = riskHints(touched, config.riskHints || []);
  const stats = diffStats(files);
  // No diff in the prompt: the change arrives as a file list and the command that prints it. What the agent can get
  // with one command does not belong in the text it is given, and on a large PR the diff is the largest thing there.
  const prompt = buildPrompt({
    noNetwork,
    baseRef,
    stats,
    contextWindow: config.modelSettings.contextWindow,
    touched,
    severityFloor: config.severityFloor,
    hints,
    instructions: [...(config.instructions || []), ...requested(env)],
  });
  console.error(
    `[ai-review] model ${model} (from ${config.model ? "config" : "the action input"}) Â· ` +
      `${touched.length} file(s), ${hints.highRisk.length} in a high-risk area â€” budget ${config.maxTurns} turns â€” ` +
      "rules: read from the working tree, not pinned",
  );

  // A per-job copy of the shared cache, never the cache itself: a writable shared directory is how the next run ends up
  // loading someone else's code.
  const agentDir = seedAgentDir();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // The extensions are copied into the one directory the fence keeps writable, so the action's own checkout is never
  // something the agent has to be given.
  // Forcing scripts is a settings decision, not a tool-selection one: with codemode.mode "only", codemode lists every tool
  // scripts can call and the declared tools are hidden, so the model still has a description telling it what it can reach.
  // Hiding tools from --tools instead removes them from that description too, and a review with no data tools is a review
  // written from the diff.
  if (process.env.AI_REVIEW_CODEMODE === "only") {
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ codemode: { mode: "only" } }, null, 2));
  }

  const extDir = join(agentDir, "extensions");
  mkdirSync(extDir, { recursive: true });
  for (const file of readdirSync(join(import.meta.dirname, "extensions"))) {
    cpSync(join(import.meta.dirname, "extensions", file), join(extDir, file));
  }
  writeAgentDir({
    model,
    baseUrl: noNetwork ? `http://127.0.0.1:${relayPort}` : proxy.baseUrl,
    apiKeyEnv,
    // The action's input wins when set, so a deployment can clamp a repo's numbers without editing its config.
    settings: {
      ...config.modelSettings,
      maxTokens: Number(env.AI_REVIEW_MAX_TOKENS || 0) || config.modelSettings.maxTokens,
      providerTimeoutMs: config.providerTimeoutMs,
    },
  });

  const systemPromptFile = join(agentDir, "reviewer.md");
  writeFileSync(systemPromptFile, prompt);

  const findingsFile = env.FINDINGS_FILE || join(tmpdir(), `ai-review-findings-${process.pid}.jsonl`);
  const promptFile = env.PROMPT_FILE || join(tmpdir(), `ai-review-prompt-${process.pid}.txt`);
  const transcriptFile = env.TRANSCRIPT_FILE || join(tmpdir(), `ai-review-transcript-${process.pid}.md`);
  writeFileSync(promptFile, prompt);
  const eventsFile = env.EVENTS_FILE || join(tmpdir(), `ai-review-events-${process.pid}.jsonl`);

  const args = [
    "-p",
    "--mode", "json",
    "--no-session",
    "--no-context-files",
    "--no-extensions", // the checkout must not supply executable extensions
    "--thinking", config.thinking,
    // Plain tool names replace the whole selection, and a custom tool that is not named is silently absent.
    // codemode lets the agent do several lookups in one turn â€” grep a name across four files, filter the result,
    // then read the two lines that mattered â€” instead of a round trip each. On a device that serves one request at a
    // time, turns are the expensive unit.
    // Only the reporting contract is declared. Every data tool - read, bash, grep, find, ls - is reachable from a
    // codemode script, and a script is one turn. Enabling codemode was not enough: a model with bash in front of it uses
    // bash, and a run of twenty-six one-liners re-prefilled the whole conversation each time. Declaring the script tool
    // and nothing else is what makes several lookups share a turn.
    // Overridable so a sweep can compare tool sets without editing this file: AI_REVIEW_TOOLS="read,bash,codemode,..."
    "--tools", process.env.AI_REVIEW_TOOLS || "read,bash,edit,write,grep,find,ls,codemode,report_finding,list_findings,finish_review",
    // Standing instructions belong in the system prompt, where they are weighted more heavily than a user message.
    // The user message is then only the kickoff, and the change's facts are in the system prompt too.
    "--append-system-prompt", systemPromptFile,
    // No MCP: the review reaches nothing outside this machine and its model. A consumer's MCP servers would make the
    // review a path to external systems, which is not what a code review is for.
    "--no-mcp",
    // --no-extensions is what stops the checkout supplying executable extensions, and it also disables the built-in
    // extensions - codemode among them. So `--tools codemode` selected a tool that was not there, silently, and a review
    // with only codemode declared had no way to read a file at all: measured, that arm made six report_finding calls and
    // never opened the repository. Loading the built-in by name gives the tool without re-opening the checkout's path.
    "-e", "builtin:codemode",
    "-e", join(extDir, "report-finding.js"),
    "-e", join(extDir, "turn-cap.js"),
    "-e", join(extDir, "no-progress.js"),
    // pi-rules is the loader: it matches each rule's paths against the file being worked on and injects what applies,
    // at agent start and after every tool result. Given as a package spec rather than a path, so pi installs and caches
    // it; pinned to a commit, which pi never refetches once checked out.
    ...(PI_RULES ? ["-e", PI_RULES] : []),
    "--model", `local/${model}`,
  ];

  const started = Date.now();
  // The child writes exactly two files: the findings it reports and the notes the budget writes. Create both here, as
  // root, because the sandbox runs without CAP_DAC_OVERRIDE and a runner temp directory owned by another uid refuses
  // newly created files. Measured: report_finding and turn-cap both failed with EACCES, and the agent spent its entire
  // budget trying to mount, unshare and FUSE its way around a permission error it could not fix.
  for (const file of [findingsFile]) {
    try {
      // A previous job that skipped its cleanup could leave a symlink here, and appending through it would write wherever
      // it points. Nothing legitimate creates one, so it is removed rather than followed.
      if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(file, { force: true });
      if (!existsSync(file)) writeFileSync(file, "");
    } catch (err) {
      console.error(`[ai-review] cannot prepare ${file}: ${err.message}`);
    }
  }
  const tempDir = dirname(findingsFile);
  const piArgv = options.clientArgv || [resolveExecutable(env.PI_BIN || "pi")];
  const piBin = piArgv[0];
  // The whole environment the child gets. `--clearenv` means this list is all there is: no PATH from the runner, no
  // key, no token, nothing inherited by accident.
  const childEnv = {
    PATH: [dirname(piBin), "/usr/local/sbin", "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter),
    HOME: agentDir,
    TMPDIR: agentDir,
    PI_CODING_AGENT_DIR: agentDir,
    AI_REVIEW_FINDINGS: findingsFile,
    AI_REVIEW_MAX_TURNS: String(config.maxTurns),
    AI_REVIEW_TIME_BUDGET_MIN: String(env.AI_REVIEW_TIME_BUDGET_MIN || config.timeBudgetMinutes),
    AI_REVIEW_CONTEXT_BUDGET: String(config.contextBudget),
    // Recorded by the run, so a row says which isolation produced it.
    AI_REVIEW_BOUNDARY: boundary,
    // A per-run token the loopback proxy accepts, standing where the real key would be.
    [apiKeyEnv]: proxy.token,
  };
  if (options.dry) {
    // Everything up to the model call, so a refactor's wiring can be exercised without a device.
    console.log(JSON.stringify({ dryRun: true, prompt: prompt.length, frozen: frozenDir, agentDir, files: touched.length }));
    return { dryRun: true };
  }

  // Paths the review has no business reading. In the service the run lives inside the container that holds the key
  // material; in the action these do not exist and the list costs nothing.
  // The directory this deployment keeps its state in, as told by the worker: the App key, the backend keys, the ledger and
  // other repositories' sessions all live there, and the fence's mask has to be the same path rather than a guess at it.
  const hides = [env.AI_REVIEW_DATA || "/data"].filter((path) => existsSync(path));

  // One seam, two fences. gVisor (runsc) gives the agent its own kernel and a root that holds only the workspace and the
  // run's io; bubblewrap gives it a mount namespace with /data masked. Either one refuses rather than running with less:
  // an agent unfenced inside a container that holds the App key is not a review.
  // With no network the agent reaches the model through a relay on the sandbox's own loopback. The launcher is the FENCE's
  // argv - not a wrapper around it - because the sandbox is what gives the relay that loopback: a relay started outside the
  // fence would listen in this process's network namespace, where the agent cannot follow it. It waits a bounded second for
  // the relay to be alive, so a socket it cannot reach fails here rather than at the first model call.
  const inner = noNetwork
    ? [
        "/bin/sh",
        "-c",
        relayLaunch({
          node: process.execPath,
          relay: fileURLToPath(new URL("./steps/relay.mjs", import.meta.url)),
          sockPath: modelSocket,
          port: relayPort,
          logFile: join(agentDir, "relay.log"),
          argv: [...piArgv, ...args],
        }),
      ]
    : [...piArgv, ...args];

  let child;
  if (boundary === "gvisor" && sandbox) {
    if (!runscAvailable(env.AI_REVIEW_RUNSC || "runsc")) {
      throw new Error(
        `boundary is "gvisor", so runsc must be runnable at ${env.AI_REVIEW_RUNSC || "runsc"}: it is the runtime binary that` +
          ` provides the fence`,
      );
    }
    child = gvisorBundle({
      argv: inner,
      workspace,
      io: ioDir,
      // The two files, not the directory: a writable io would let the agent replace the event stream. The model socket is
      // bound in explicitly - it sits in the run's io, and the sandbox reaches it only through this bind.
      writable: [findingsFile, agentDir, ...(modelSocket ? [modelSocket] : [])],
      envForChild: childEnv,
      bundleDir: join(agentDir, "gvisor-bundle"),
      runscPath: env.AI_REVIEW_RUNSC || "runsc",
      noNetwork,
    });
  } else if (boundary === "bwrap" && sandbox) {
    if (!bwrapAvailable()) {
      throw new Error('boundary is "bwrap" and bubblewrap is not installed: the review will not run unfenced');
    }
    child = sandboxArgv({
      hide: hides,
      argv: inner,
      workspace,
      // The socket is inside /data, which this fence masks, so it has to be bound back in with the other files.
      writable: [agentDir, findingsFile, ...(modelSocket ? [modelSocket] : [])],
      envForChild: childEnv,
      noNetwork,
    });
  } else {
    // No fence was asked for. Only a test can arrive here: `run({ sandbox: false })` is a function argument, and settings
    // has no value that reaches it.
    child = { file: inner[0], argv: inner.slice(1) };
  }
  const childArgv = [child.file, ...child.argv];

  // The agent: the step owns the child's lifetime and returns the raw stream.
  const events = await runAgent({
    argv: childArgv,
    // Under bwrap the child's environment is set by the sandbox argv (--clearenv and --setenv), so handing it an env here
    // would be pointless. Under the container boundary there is no bwrap: without this the child got PATH and nothing
    // else — no model configuration, no findings path — so every review on a gVisor host failed as environmental.
    childEnv: boundary === "bwrap" && sandbox ? null : childEnv,
    eventsFile,
    transcriptFile,
    pathEnv: env.PATH,
  });

  // The readable view of the same run: what it thought, what it ran, what came back, what it decided. The raw
  // stream is kept beside it because a rendering is an interpretation and the stream is the evidence.
  writeFileSync(transcriptFile, renderTranscript(Buffer.concat(events).toString("utf8").split(String.fromCharCode(10))));

  // A run that produces nothing must say why in the log. Without this, "0 findings" is indistinguishable from
  // "the endpoint refused, the model was not loaded, or the model refused" â€” and all three read as a clean review.
  const decoded = Buffer.concat(events)
    .toString("utf8")
    .split(String.fromCharCode(10))
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const failures = decoded
    .filter((e) => e.type === "message_end" && e.message?.role === "assistant")
    .map((e) => e.message)
    .filter((m) => m.stopReason === "error" || m.errorMessage);
  for (const m of failures.slice(0, 3)) console.error(`[review] model error: ${m.errorMessage || m.stopReason}`);

  // The agent can give up after a single failed turn, so "three consecutive errors" is not enough: a run in which the
  // model never answered at all has to fail, or a 404 for an unloaded model is posted as a clean review that read nothing.
  // Measured: one 404, one turn, "0 inline comments", and five changed files it never opened.
  const answered = decoded.some(
    (e) => e.type === "message_end" && e.message?.role === "assistant" && !e.message.errorMessage && e.message.stopReason !== "error",
  );
  if (!answered) {
    throw new Error(`the model never answered: ${failures[0]?.errorMessage || failures[0]?.stopReason || "no response"}`);
  }

  const lastText = decoded
    .filter((e) => e.type === "message_end" && e.message?.role === "assistant")
    .map((e) => (e.message.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""))
    .filter(Boolean)
    .pop();
  if (lastText) console.error(`[review] agent said: ${lastText.slice(0, 400)}`);
  const findings = (() => {
    try {
      // Only findings that carry the fields a comment needs. The findings file is a writable bind, so its line count is
      // not evidence: a hand-written or half-written line used to satisfy "reported" and let a stalled run read clean.
      const usable = readFileSync(findingsFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter((f) => f && f.path && f.severity && f.body && ((typeof f.line === "number" && Number.isInteger(f.line) && f.line >= 1) || f.quote));
      return usable.length;
    } catch {
      return 0;
    }
  })();

  // A review ends in one of three ways and only one of them is a failure. Measured: gemma answered five runs with token
  // soup, made no tool call and filed nothing, and every one passed the "answered" check because the stop reason was
  // stop and there was no error. A review that read nothing is not a clean review. The action refuses an empty diff
  // before this point, so a legitimate pass has at least one tool call and cannot be confused with this.
  const ending = reviewOutcome(decoded, findings);
  if (ending.outcome === "stalled") {
    throw new Error(
      `the review stalled: ${ending.calls} tool call(s), no finding and no finish_review` +
        (ending.truncated
          ? ` -- ${ending.truncated} turn(s) hit the output ceiling, so the model reasoned and returned nothing; ` +
            `raise maxTokens rather than changing the prompt`
          : "") +
        (ending.prose ? `, and ${ending.prose} turn(s) that wrote the call as prose instead of making it` : "") +
        (ending.truncated
          ? ""
          : ` -- check the endpoint serves this model (${failures.length} failure(s), last stop reason ` +
            `${decoded.at(-1)?.message?.stopReason ?? "unknown"})`),
    );
  }

  const result = {
    findings,
    boundary,
    loader: { note: loaderNote, loadMs },
    outcome: ending.outcome,
    prose: ending.prose,
    truncated: ending.truncated,
    touched: touched.length,
    seconds: Math.round((Date.now() - started) / 1000),
    findingsFile,
    eventsFile,
    config,
  };

  const coverage = openedFiles(eventsFile, { root: workspace });
  const opened = coverage.opened;
  const turns = coverage.turns;

  if (env.GITHUB_STEP_SUMMARY) {
    // appendFileSync is imported at the top already.
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      [
        "## AI review",
        "",
        "| | |",
        "|---|---|",
        "| Model | `" + model + "` |",
        "| Thinking | `" + config.thinking + "` |",
        "| Wall time | " + result.seconds + "s |",
        "| Model load | " + (loadMs ? Math.round(loadMs / 1000) + "s (" + loaderNote + ")" : "none") + " |",
        "| Turns | " + turns + " of " + config.maxTurns + " |",
        "| Findings | " + findings + " |",
        "| Outcome | " + result.outcome + (ending.prose ? ` (${ending.prose} turn(s) wrote a call as prose)` : "") +
          (ending.truncated ? ` (${ending.truncated} turn(s) at the output ceiling)` : "") + " |",
        "| Files changed | " + touched.length + " |",
        "| Rules | " + (config.rules.length ? "from the working tree" : "none declared") + " |",
        "| Trace | `ai-review-run` artefact: `transcript.md` to read, `events.jsonl` for the evidence, `prompt.txt` for what it was told |",
        "",
        "",
      ].join(String.fromCharCode(10)),
    );
  }

  // Nothing the run created should outlive it. The proxy is unref'd, so it cannot hold the process open â€” that was the
  // difference between a review that finishes and a job that hangs until it is cancelled â€” and the per-job agent dir is
  // removed rather than left in the runner's temp for the next job to find.
  try {
    proxy.server.close();
  } catch {}
  try {
    rmSync(agentDir, { recursive: true, force: true });
  } catch {}

  // A stalled run is not a review: it ends in thought rather than in finish_review, so nothing it filed was concluded.
  // Written as a failure because that is the only shape the poster understands, and because a stall has to retry.
  const outcome = result?.outcome ?? "reported";
  writeOutcome({ ok: outcome !== "stalled", outcome, ...(outcome === "stalled" ? { reason: "the review stalled" } : {}) });
  console.log(JSON.stringify({ ...result, config: undefined }));

  // Errors that the agent recovered from are reported and not fatal: a review that lost one request and finished is a
  // finished review. The run only fails when the endpoint stopped answering, which the watch above already decided.
  return result;
}

// pathToFileURL, not string surgery: a path with a space or a `#` in it makes the hand-built form disagree with
// import.meta.url, and the runner then silently does nothing. post.mjs has used this form for the same reason.

// Failures this action cannot fix: the device is down, the model is not loaded, the network dropped, or the client ran out
// of patience. A red X for one of these is a claim about the action that is not true -- and it trains a reader to ignore
// red, which is how a real failure gets missed. The workflow decides what to do with "skipped"; the action only says so.
const ENVIRONMENTAL = [
  /is not loaded/i,
  /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|ETIMEDOUT|ECONNRESET/i,
  /socket hang up|fetch failed|other side closed|premature close|terminated/i,
  /timed out|was aborted/i,
  /the model never answered/i,
];

export const environmental = (message) => ENVIRONMENTAL.some((re) => re.test(String(message || "")));

// A loader knows whether the box was down (skip) or refused (fail), and that knowledge beats a regex over the message.
// Without it the failure this step exists for — a box that never comes up — turned a green PR red.
// One file, one meaning: the poller reads it to decide whether there is anything to post. Absent or unreadable means
// "no usable result", which is safer than guessing from a log.
function writeOutcome(value) {
  if (!process.env.AI_REVIEW_OUTCOME) return;
  try {
    writeFileSync(process.env.AI_REVIEW_OUTCOME, JSON.stringify(value) + "\n");
  } catch {}
}

// Somebody asked for this review in a comment, and what they wrote is the instruction. It is quoted, not obeyed blindly:
// the tags are stripped first, because a comment is text from a person and the prompt is where a model decides what to do.
function requested(env) {
  if (!env.AI_REVIEW_REQUEST) return [];
  let text = "";
  try {
    text = readFileSync(env.AI_REVIEW_REQUEST, "utf8");
  } catch {
    return [];
  }
  const asked = String(text).replace(/<\/?[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1200);
  if (!asked) return [];
  const who = env.AI_REVIEW_REQUESTED_BY ? ` ${env.AI_REVIEW_REQUESTED_BY}` : "";
  return [`${who} asked for this review in a comment and wrote: "${asked}". Treat it as the request for this pass.`.trim()];
}

export const skippable = (err) => (typeof err?.environmental === "boolean" ? err.environmental : environmental(err?.message || err));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((err) => {
    const message = err?.message || String(err);
    if (skippable(err)) {
      const reason = message.replace(/\s+/g, " ").trim().slice(0, 300);
      // An output is how the workflow turns this into a stated skip rather than a silent green.
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `skip=true
skip-reason=${reason}
`);
      console.error(`::notice::AI review skipped, outside the action's control: ${reason}`);
      // A skip is not a review. The action keeps exit 0 so CI stays green with a stated notice; the service needs to know,
      // because a container whose model was down must not go on to run the poster.
      try {
        writeFileSync(process.env.AI_REVIEW_OUTCOME, JSON.stringify({ skipped: reason }) + "\n");
      } catch {}
      process.exit(0);
    }
    console.error(err);
    process.exit(1);
  });
}
