// One review, inside this container.
//
// Stage, review, post, clean — in that order, and the clean happens whatever else did. Each review clones the repository
// into its own folder and deletes the folder afterwards: nothing outlives a review but the log. Measured on this
// repository: 1.1 s and 774 KB per clone.
//
// The review is a child process of this service, not a sibling container. Three boundaries, all of them inside the
// service container, and the deployment names the one it is providing: `none` (a trusted machine, no fence), `bwrap` (the
// default: bubblewrap around the agent), `container` (the service container itself runs under gVisor, so nothing inside
// needs a second fence). That is the same three-way choice the action makes, and the same code makes it.
//
// Review and post are two processes, because the review must not hold a posting credential. A model that never answers
// makes review.mjs exit 0 as a skip (that is how the action keeps a dead box from failing CI), so a skip has to be read
// from the outcome file rather than inferred from an exit code — the poster runs only when the outcome says a review
// happened, and it is the only process given a GitHub token.

import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { resolveModel } from "./backends.mjs";
import { saveSession } from "./sessions.mjs";
import { loadConfigFromRef } from "../lib/config.mjs";

const REVIEW = fileURLToPath(new URL("../review.mjs", import.meta.url));
const POST = fileURLToPath(new URL("../post.mjs", import.meta.url));

const git = (args, opts = {}) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

// A fetch runs no repository content: hooks are off, external and file transports are refused, and no submodule is
// initialised. That is the whole hardening a checkout needs before an agent is let near it.
const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.ext=never", "-c", "protocol.file=never"];

// The token travels in a header, not in the remote URL: a URL with a credential in it is written into .git/config and into
// any error message git prints.
const authHeader = (token) => `http.extraHeader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

// The review process, and what it is told. Pulled out so the boundary and the resolved backend are asserted in a test
// rather than discovered on a box.
// The backend's sampling settings, for the model it serves. A deployment owns the hardware: temperature, top_p, and the
// chat template keyword that turns Qwen's reasoning off are properties of the server, not of a pull request.
export function deploymentFile({ settings, resolved }) {
  // The boundary the deployment declared is what the review follows: under gVisor there is no fence to add inside, under
  // bwrap there is, and a machine you trust says so on purpose.
  return JSON.stringify({ sandbox: settings.boundary, sampling: resolved?.backend?.sampling ?? null });
}

// The review, as a child of this process. What holds the agent in is the boundary the deployment started this container
// with: gVisor by default (no fence inside, unprivileged on the host), bubblewrap inside a plain container as the fallback.
// The agent runs as a uid either way - under gVisor that uid is what keeps it out of /proc/1 and the key material.
export function reviewCommand({ settings, staged, item, resolved, boundary, aiUid }) {
  const env = {
    ...process.env,
    // Resolved by the service from its own backends, so nothing here is configured twice.
    ...resolved.env,
    AI_REVIEW_MODEL_RESOLVED: resolved.model,
    AI_REVIEW_ALLOW_DEFAULTS: "1",
    // The repository's own settings come from the base commit, so a pull request cannot change the rules it is reviewed
    // against, the instructions it is given, or the budget it may spend.
    AI_REVIEW_CONFIG_REF: staged.base,
    // How the service learns what happened. review.mjs writes it last, and only it can say "skipped".
    AI_REVIEW_OUTCOME: join(staged.io, "outcome.json"),
    ...(item.request ? { AI_REVIEW_REQUEST: join(staged.io, "request.md"), AI_REVIEW_REQUESTED_BY: String(item.request.author || "") } : {}),
    GITHUB_REPOSITORY: item.repo,
    PR_NUMBER: String(item.pr),
    GITHUB_SHA: staged.head,
    BASE_REF: staged.base,
    GITHUB_WORKSPACE: staged.work,
    RUNNER_TEMP: staged.io,
    FINDINGS_FILE: join(staged.io, "findings.jsonl"),
    EVENTS_FILE: join(staged.io, "events.jsonl"),
    NOTES_FILE: join(staged.io, "notes.txt"),
    PROMPT_FILE: join(staged.io, "prompt.txt"),
    TRANSCRIPT_FILE: join(staged.io, "transcript.md"),
    FROZEN_DIR: join(staged.io, "frozen"),
    PI_CODING_AGENT_DIR: join(staged.io, "pi-cache"),
    ...(settings.timeBudgetMinutes ? { AI_REVIEW_TIME_BUDGET_MIN: String(settings.timeBudgetMinutes) } : {}),
    // The agent's uid, for the one place that needs it: review.mjs spawns `pi` as this uid while this process stays root.
    // Dropping the whole review process to that uid put its own environment - the real endpoint key - within reach at
    // /proc/<parent>/environ, which bypassed the loopback proxy the key is supposed to stay behind.
    ...(aiUid ? { AI_REVIEW_AGENT_UID: String(aiUid) } : {}),
  };
  delete env.GITHUB_TOKEN; // the poster's, not the review's
  delete env.AI_REVIEW_ADMIN_TOKEN; // and never the admin's
  return { argv: [process.execPath, REVIEW], env, cwd: staged.work, aiUid };
}

// The poster. It reads the frozen outputs and needs no checkout, and it is the only process given a token.
export function postCommand({ staged, item, token, login }) {
  return {
    argv: [process.execPath, POST],
    env: {
      ...process.env,
      GITHUB_TOKEN: token,
      // The bot's own login, so the poster does not have to guess it from an installation token. `/app` wants the App JWT
      // and an installation token gets 401 there: the poster's identity was silently null, which killed de-duplication and
      // let the anchor match a comment somebody else wrote.
      ...(login ? { AI_REVIEW_BOT_LOGIN: login } : {}),
      GITHUB_REPOSITORY: item.repo,
      PR_NUMBER: String(item.pr),
      GITHUB_SHA: staged.head,
      GITHUB_WORKSPACE: staged.work,
      RUNNER_TEMP: staged.io,
      FINDINGS_FILE: join(staged.io, "findings.jsonl"),
      EVENTS_FILE: join(staged.io, "events.jsonl"),
      FROZEN_DIR: join(staged.root, "frozen"),
    },
    cwd: staged.io,
  };
}

// What review.mjs's outcome permits. A skip is not a review and must not reach the poster: a dead model exits 0 with a
// notice, and treating that as success is a false clean review on a real pull request.
export function reviewResult({ settings, outcome }) {
  if (!outcome || typeof outcome !== "object") return { failure: "the review wrote no outcome, so nothing is posted" };
  if (outcome.skipped) return { skip: String(outcome.skipped).slice(0, 300) };
  if (!outcome.ok) return { failure: `the review reported: ${String(outcome.reason || "no result").slice(0, 300)}` };
  if (settings.dryRun) return { dry: true };
  return { post: true };
}

// The child's output goes to this process's output as it arrives, as well as into the run's log file. A review takes
// minutes and says what it is doing while it does it: capturing it until the end turns a working review into silence.
const runChild = (file, argv, options) =>
  new Promise((resolve, reject) => {
    const child = execFile(file, argv, { ...options, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve(stdout);
    });
    child.stdout?.on("data", (chunk) => process.stdout.write(chunk));
    child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
  });

export function worker({ settings, tokenFor, loginFor = async () => null, log = console.error, spawn = runChild }) {
  const { workdir } = settings;
  // A review that never ends holds the queue, and the repository controls maxTurns and its own time budget. The bound is
  // the poller's.
  const timeout = Number(settings.reviewTimeoutMinutes || 0) * 60000 || undefined;
  const run = async ({ argv, env, cwd, aiUid }) => {
    try {
      // Runs as root; review.mjs drops the uid for `pi` alone, so everything this process holds - the endpoint key in its
      // environment, the frozen policy - stays out of a same-uid child's /proc.
      return await spawn(argv[0], argv.slice(1), { env, cwd, timeout, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" });
    } catch (err) {
      // `execFile`'s timeout kills the docker client, not the container: the client dies, the review keeps running, and the
      // container is forever. Nothing else can stop it, so this does.
      if (err?.killed || err?.signal) {
        try {
          execFileSync("docker", ["ps", "-q", "--filter", "label=ai-review-worker"], { encoding: "utf8" })
            .split("\n")
            .filter(Boolean)
            .forEach((id) => execFileSync("docker", ["rm", "-f", id], { stdio: "ignore" }));
        } catch {}
      }
      throw err;
    }
  };

  const stage = async ({ repo, pr, base = "main" }) => {
    const token = await tokenFor(repo);
    const root = join(workdir, "runs", `${repo.replace("/", "__")}-${pr}`);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, "io"), { recursive: true });
    const work = join(root, "work");

    // The deployment's own settings for this review, as a file rather than environment: the sandbox is a configuration
    // choice, and a config file cannot be set by accident the way a stray variable can.
    // The sandbox is a deployment fact known before anything else; the sampling needs the resolved backend and is added
    // below once that is known.
    writeFileSync(join(root, "io", "deployment.json"), JSON.stringify({ sandbox: settings.sandbox }));
    // Who this run is, for the session viewer: it lists a review in flight from here rather than parsing a folder name.
    writeFileSync(join(root, "io", "run.json"), JSON.stringify({ repo, pr, base }));

    // One clone per review, into the folder that is deleted with it. The token travels in a header and the remote is
    // stored without one, so the checkout the agent is given holds no credential and can still run git: a blobless clone
    // would fetch on demand, which needs exactly the credential that is deliberately absent inside the fence.
    // shortcut: a full clone per review; a large repository would want something incremental, and this is the only place
    // that would change.
    git([...GIT_SAFE, "-c", authHeader(token), "clone", "-q", "--no-checkout", `https://github.com/${repo}.git`, work]);
    git(["-C", work, ...GIT_SAFE, "-c", authHeader(token), "fetch", "-q", "origin", `+refs/pull/${pr}/head:refs/pull/${pr}/head`]);
    const head = git(["-C", work, "rev-parse", `refs/pull/${pr}/head`]).trim();
    git(["-C", work, ...GIT_SAFE, "checkout", "-q", "--detach", head]);

    // The clone brings every branch as a remote-tracking ref, which is where the review finds `origin/<base>` and its
    // merge base.
    return { root, work, io: join(root, "io"), base: `origin/${base}`, head };
  };

  // The repository's own settings, read from the base commit: a pull request that changes its own review policy is
  // exactly the thing this must not follow.
  const configAtBase = (staged) => {
    try {
      return JSON.parse(git(["-C", staged.work, ...GIT_SAFE, "show", `${staged.base}:.ai-review.json`]));
    } catch {
      return null; // no config, or not JSON: the review itself decides what that means
    }
  };

  // The posting policy, frozen from the base commit *before* the agent runs and written outside both of its mounts
  // (<root> is not mounted; only <root>/work and <root>/io are). Re-deriving it after the run read refs inside the
  // checkout the agent can write, so a PR could move origin/main and choose its own floor, ignore list and diff.
  const freeze = (staged) => {
    const config = loadConfigFromRef(staged.base, staged.work) || {};
    const dir = join(staged.root, "frozen");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify({
        floor: config.severityFloor || "low",
        ignore: config.ignore || [],
        confidenceFloor: config.confidenceFloor ?? 7,
      }),
    );
    writeFileSync(join(dir, "diff.txt"), git(["-C", staged.work, ...GIT_SAFE, "diff", "-U10", `${staged.base}...HEAD`], { maxBuffer: 64 * 1024 * 1024 }));
    return dir;
  };

  return {
    async review(item) {
      const staged = await stage({ repo: item.repo, pr: item.pr, base: item.base || "main" });
      let sessionOutcome = "failed";
      const keep = (text) => {
        try {
          mkdirSync(join(workdir, "logs"), { recursive: true });
          const name = `${item.repo.replace("/", "__")}-${item.pr}-${staged.head.slice(0, 8)}`;
          writeFileSync(join(workdir, "logs", `${name}.log`), text);
          // The findings are the only record of what the model said, and a failed post must not delete them.
          copyFileSync(join(staged.io, "findings.jsonl"), join(workdir, "logs", `${name}.findings.jsonl`));
        } catch {}
      };

      // Declared out here because the finally needs it: a const declared inside the try is not in scope there, and the
      // ReferenceError that produced turned every review into a failure after the model had already done the work.
      let resolvedModel = null;
      try {
        // Resolved before the review runs: a model that names a backend the deployment does not have is a service-side
        // mistake, and the pull request must not see a review that never happened.
        const resolved = resolveModel({ settings, model: configAtBase(staged)?.model ?? settings.model });
        resolvedModel = resolved.ok ? resolved.model : null;
        if (resolved.ok) writeFileSync(join(staged.io, "deployment.json"), deploymentFile({ settings, resolved }));
        if (!resolved.ok) return { ok: false, blocked: resolved.reason, root: staged.root, sha: staged.head };

        // The comment that asked for this review, verbatim: it is the instruction, and the review reads it as one.
        if (item.request) {
          writeFileSync(join(staged.io, "request.md"), String(item.request.body || "").slice(0, 8000));
        }
        mkdirSync(join(staged.io, "frozen"), { recursive: true });
        // Frozen once, before the agent can touch anything.
        freeze(staged);
        // Everything the agent must write belongs to it, and nothing else does.
        const aiUid = settings.boundary === "container" ? Number(settings.agentUid) : 0;
        if (aiUid) {
          // The agent is a different user, so it cannot be handed files by chown from here; the shared group is the channel.
          // Only what it must write is group-writable - findings, notes, its own pi cache. outcome.json decides post-or-not,
          // events.jsonl feeds the posted turn count and the frozen policy holds the severity floor: those stay readable
          // by the group and writable only by this process, so under the container boundary they cannot be forged.
          for (const [path, mode, dir] of [
            [join(staged.io, "findings.jsonl"), 0o660, false],
            [join(staged.io, "notes.txt"), 0o660, false],
            [join(staged.io, "pi-cache"), 0o770, true],
          ]) {
            try {
              mkdirSync(path, { recursive: true });
              if (!dir) writeFileSync(path, "", { flag: "a" });
              execFileSync("chmod", [dir ? "-R" : "-f", mode.toString(8), path], { stdio: "ignore" });
              execFileSync("chgrp", ["-R", "review", path], { stdio: "ignore" });
            } catch {}
          }
        }

        let out;
        try {
          out = await run(reviewCommand({ settings, staged, item, resolved, aiUid }));
        } catch (err) {
          const text = String(err.stdout || "") + String(err.stderr || "");
          keep(text);
          return { ok: false, root: staged.root, sha: staged.head, failure: `the review did not finish: ${String(err.message || err).slice(0, 300)}` };
        }
        keep(String(out || ""));

        let outcome = null;
        try {
          outcome = JSON.parse(readFileSync(join(staged.io, "outcome.json"), "utf8"));
        } catch {
          return { ok: false, root: staged.root, sha: staged.head, failure: "the review wrote no outcome, so nothing is posted" };
        }
        const verdict = reviewResult({ settings, outcome });
        if (verdict.skip) {
          sessionOutcome = "skipped";
          return { ok: false, root: staged.root, sha: staged.head, skip: verdict.skip };
        }
        if (verdict.failure) return { ok: false, root: staged.root, sha: staged.head, failure: verdict.failure };
        // A dry run stops here: the findings and the log are kept, nothing is posted, the ledger records "dry".
        if (verdict.dry) {
          sessionOutcome = "dry";
          return { ok: true, dry: true, root: staged.root, sha: staged.head };
        }

        const token = await tokenFor(item.repo);
        try {
          await run(postCommand({ staged, item, token, login: await loginFor() }));
        } catch (err) {
          const text = String(err.stdout || "") + String(err.stderr || "");
          keep(`[review ok, post failed]\n${text}`);
          return { ok: false, root: staged.root, sha: staged.head, failure: `the post failed: ${String(err.message || err).slice(0, 300)}` };
        }
        sessionOutcome = "reviewed";
        return { ok: true, root: staged.root, sha: staged.head };
      } finally {
        // The trace outlives the folder: the turns, the tool calls and what came back are what answers a question about
        // this review later. /data/sessions holds it; the clone itself is not worth keeping.
        saveSession({ workdir, settings, item, staged, outcome: sessionOutcome, model: resolvedModel });
        rmSync(staged.root, { recursive: true, force: true });
      }
    },
  };
}
