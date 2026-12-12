// One review, inside this container.
//
// Stage, review, post, clean — in that order, and the clean happens whatever else did. Each review clones the repository
// into its own folder and deletes the folder afterwards: nothing outlives a review but the log.
//
// The review is a child process of this service, fenced by the boundary the deployment names: `gvisor` (runsc around the
// agent, the default) or `bwrap` (bubblewrap inside this container). The same uid runs both: an unprivileged process cannot
// change uid, so what separates them is the sandbox.
//
// Review and post are two processes, because the review must not hold a posting credential. A model that never answers
// makes review.mjs exit 0 as a skip (a dead box is not a broken review), so a skip has to be read
// from the outcome file rather than inferred from an exit code — the poster runs only when the outcome says a review
// happened, and it is the only process given a GitHub token.

import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { resolveModel } from "./backends.mjs";
import { saveSession } from "./sessions.mjs";
import { loadConfigFromRef } from "../lib/config.mjs";

const REVIEW = fileURLToPath(new URL("../review.mjs", import.meta.url));
const POST = fileURLToPath(new URL("../post.mjs", import.meta.url));

// No credential helper and no prompt. The token arrives in a header on the one command that needs it, so there is nothing for
// a helper to store - and on Windows the helper stores what it is offered, which is how `x-access-token` ends up in the
// operator's Credential Manager as an account.
const git = (args, opts = {}) =>
  execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    ...opts,
  });

// A fetch runs no repository content: hooks are off, external and file transports are refused, and no submodule is
// initialised. That is the whole hardening a checkout needs before an agent is let near it.
const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.ext=never", "-c", "protocol.file=never", "-c", "credential.helper="];

// The token travels in a header, not in the remote URL: a URL with a credential in it is written into .git/config and into
// any error message git prints.
const authHeader = (token) => `http.extraHeader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

// The review process, and what it is told. Pulled out so the boundary and the resolved backend are asserted in a test
// rather than discovered on a box.
// The backend's sampling settings, for the model it serves. A deployment owns the hardware: temperature, top_p, and the
// chat template keyword that turns Qwen's reasoning off are properties of the server, not of a pull request.
export function deploymentFile({ settings, resolved }) {
  return JSON.stringify({ sandbox: settings.boundary, sampling: resolved?.backend?.sampling ?? null });
}

// The review, as a child of this process. What holds the agent in is the boundary the deployment started this container
// with: gVisor by default (no fence inside, unprivileged on the host), bubblewrap inside a plain container as the fallback.
// The agent runs as the same uid as this process: an unprivileged process cannot change uid, so what keeps it out of /proc/1 and
// the key material is the fence.
// The posting policy's shape, and the only place it is decided. The poster reads these keys out of `meta.json`, so a test that
// needs a frozen directory calls this rather than writing the object itself - a copy in a fixture cannot fail when the product's
// shape changes, which is the one thing a fixture has to be able to do.
// One log and one findings copy per commit, forever, is a disk that fills: keep the newest, drop what is past the retention the
// deployment already chose for sessions.
export function pruneLogs(workdir, settings = {}) {
  const dir = join(workdir, "logs");
  let names;
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".log") || name.endsWith(".findings.jsonl"));
  } catch {
    return;
  }
  const days = Number(settings.sessions?.days ?? 30);
  const max = Number(settings.sessions?.max ?? 100) * 2;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const kept = [];
  for (const name of names) {
    const path = join(dir, name);
    try {
      const { mtimeMs } = statSync(path);
      if (mtimeMs < cutoff) {
        rmSync(path, { force: true });
        continue;
      }
      kept.push({ path, mtimeMs });
    } catch {}
  }
  kept.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const old of kept.slice(max)) rmSync(old.path, { force: true });
}

// A queued entry is stale when the head has moved since the listing named it. An entry with no sha (a forced review) is never
// stale: it asked for "this pull request", not for a commit.
export const superseded = (item, fetchedHead) => Boolean(item?.sha && fetchedHead && fetchedHead !== item.sha);

export const frozenPolicy = (config = {}) => ({
  floor: config.severityFloor || "low",
  ignore: config.ignore || [],
  confidenceFloor: config.confidenceFloor ?? 7,
});

export function reviewCommand({ settings, staged, item, resolved }) {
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
    AI_REVIEW_BASE_REF: staged.base,
    AI_REVIEW_WORKSPACE: staged.work,
    AI_REVIEW_IO: staged.io,
    AI_REVIEW_FINDINGS: join(staged.io, "findings.jsonl"),
    AI_REVIEW_EVENTS: join(staged.io, "events.jsonl"),
    AI_REVIEW_PROMPT: join(staged.io, "prompt.txt"),
    AI_REVIEW_TRANSCRIPT: join(staged.io, "transcript.md"),
    PI_CODING_AGENT_DIR: join(staged.io, "pi-cache"),
    ...(settings.timeBudgetMinutes ? { AI_REVIEW_TIME_BUDGET_MIN: String(settings.timeBudgetMinutes) } : {}),
    // Where this deployment keeps runsc. Mounted from the host, so the path is configuration rather than a version baked
    // into the image that would have to match the kernel.
    ...(settings.runscPath ? { AI_REVIEW_RUNSC: settings.runscPath } : {}),
    // The agent's network, from the deployment. A repository cannot reach this: its config arrives with the pull request.
    AI_REVIEW_AGENT_NETWORK: settings.agentNetwork || "socket",
    // Where the state lives, so the fence masks that directory instead of assuming /data.
    AI_REVIEW_DATA: settings.workdir || "/data",
  };
  delete env.GITHUB_TOKEN; // the poster's, not the review's
  delete env.AI_REVIEW_ADMIN_TOKEN; // and never the admin's
  return { argv: [process.execPath, REVIEW], env, cwd: staged.work };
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
      AI_REVIEW_WORKSPACE: staged.work,
      AI_REVIEW_IO: staged.io,
      AI_REVIEW_FINDINGS: join(staged.io, "findings.jsonl"),
      AI_REVIEW_EVENTS: join(staged.io, "events.jsonl"),
      AI_REVIEW_FROZEN: join(staged.root, "frozen"),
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

export function worker({ settings, tokenFor, loginFor = async () => null, spawn = runChild }) {
  const { workdir } = settings;
  // A review that never ends holds the queue, and the repository controls maxTurns and its own time budget. The bound is
  // the poller's.
  const timeout = Number(settings.reviewTimeoutMinutes || 0) * 60000 || undefined;
  const run = async ({ argv, env, cwd }) => {
    try {
      // The child is fenced, not a different uid: an unprivileged process cannot change uid, so what keeps the endpoint key
      // and the frozen policy out of the agent's reach is the sandbox - masked /data, its own /proc, and in socket mode no
      // network at all.
      return await spawn(argv[0], argv.slice(1), { env, cwd, timeout, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" });
    } catch (err) {
      // No containers to clean up: the review is a child process, and agent-run kills its own grandchildren.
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
      JSON.stringify(frozenPolicy(config)),
    );
    writeFileSync(join(dir, "diff.txt"), git(["-C", staged.work, ...GIT_SAFE, "diff", "-U10", `${staged.base}...HEAD`], { maxBuffer: 64 * 1024 * 1024 }));
    return dir;
  };

  return {
    async review(item) {
      const staged = await stage({ repo: item.repo, pr: item.pr, base: item.base || "main" });
      // The queue was built from the listing, and a push between the poll and this clone makes that entry stale. The fetched head
      // is the first reliable answer, and a review of a commit that is no longer the head costs the whole budget to produce
      // something obsolete on arrival: skip it, and let the next poll queue the commit that is current.
      if (superseded(item, staged.head)) {
        rmSync(staged.root, { recursive: true, force: true });
        return { ok: false, root: staged.root, sha: staged.head, superseded: item.sha };
      }
      let sessionOutcome = "failed";
      const keep = (text) => {
        try {
          mkdirSync(join(workdir, "logs"), { recursive: true });
          pruneLogs(workdir, settings);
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
        // Frozen once, before the agent can touch anything.
        freeze(staged);
        // Everything the agent must write belongs to it, and nothing else does.
        // The two files the agent appends to must exist before it starts: its extension writes them, and a missing file
        // reads as "nothing filed". The pi cache is a directory and is created as one - mkdirSync on a file path creates a
        // directory that the write then fails on with EISDIR, which is exactly how every finding went missing.
        for (const path of [join(staged.io, "findings.jsonl")]) {
          try {
            writeFileSync(path, "", { flag: "a" });
          } catch {}
        }
        try {
          mkdirSync(join(staged.io, "pi-cache"), { recursive: true });
        } catch {}

        let out;
        try {
          out = await run(reviewCommand({ settings, staged, item, resolved }));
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
