// One review, in its own container — and the poster in a second one.
//
// Stage, review, post, clean — in that order, and the clean happens whatever else did. The checkout is a local clone of a
// bare mirror, so a PR costs a fetch and a shared-object checkout rather than a full clone of the repository.
//
// Two containers, because the review container must not hold a posting credential. A model that never answers makes
// review.mjs exit 0 as a skip (that is how the action keeps a dead box from failing CI), and with `review.mjs && post.mjs`
// in one container that skip ran the poster: an empty findings file, a `clean` anchor row, and a commit marked reviewed
// that was never reviewed. The outcome file is what the poller reads instead, and the token only exists in the second
// container.

import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveModel } from "./backends.mjs";
import { loadConfigFromRef } from "../lib/config.mjs";

const git = (args, opts = {}) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

// The mirror is fetched, never checked out: repo content is untrusted, and a hook or a filter would run outside the
// container. Hooks off and no submodules is the whole hardening this needs.
const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.ext=never", "-c", "protocol.file=never"];

// The token travels in a header, not in the remote URL: a URL with a credential in it is written into the mirror's config
// and into any error message git prints.
const authHeader = (token) => `http.extraHeader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

// What the review container is asked to do. Pulled out so the two host-dependent facts — the runtime and the host path
// a sibling container must be given — are asserted in a test rather than discovered on a box.
export function reviewArgv({ settings, staged, item, resolved, source = process.env.AI_REVIEW_SOURCE || "/app" }) {
  const hostPath = settings.dataHostPath || settings.workdir;
  const asHost = (p) => p.split(settings.workdir).join(hostPath);
  const env = [
    // Resolved by the service from its own backends, so nothing here has to be configured twice. The review asks for
    // `AI_REVIEW_MODEL_RESOLVED` first: the repository's config may name a namespaced model, and a prefix would address a
    // place the backend does not know.
    ...Object.entries(resolved.env).map(([k, v]) => `${k}=${v}`),
    `AI_REVIEW_MODEL_RESOLVED=${resolved.model}`,
    "AI_REVIEW_ALLOW_DEFAULTS=1",
    // Where the repository's own settings are read from: the base commit, so a pull request cannot change the rules it is
    // reviewed against, the instructions it is given, or the budget it may spend.
    `AI_REVIEW_CONFIG_REF=${staged.base}`,
    // How the poller learns what happened. review.mjs writes it last, and only it can say "skipped".
    "AI_REVIEW_OUTCOME=/io/outcome.json",
    `GITHUB_REPOSITORY=${item.repo}`,
    `PR_NUMBER=${item.pr}`,
    `GITHUB_SHA=${staged.head}`,
    `BASE_REF=${staged.base}`,
    "GITHUB_WORKSPACE=/work",
    "RUNNER_TEMP=/io",
    "FINDINGS_FILE=/io/findings.jsonl",
    "EVENTS_FILE=/io/events.jsonl",
    "NOTES_FILE=/io/notes.txt",
    "PROMPT_FILE=/io/prompt.txt",
    "TRANSCRIPT_FILE=/io/transcript.md",
    "FROZEN_DIR=/io/frozen",
    "PI_CODING_AGENT_DIR=/io/pi-cache",
    ...(settings.timeBudgetMinutes ? [`AI_REVIEW_TIME_BUDGET_MIN=${settings.timeBudgetMinutes}`] : []),
    ...(settings.runtime === "runsc" ? ["AI_REVIEW_BOUNDARY=container"] : []),
  ];

  return [
    "run", "--rm",
    "--label", "ai-review-worker",
    // bubblewrap inside a container needs these; under gVisor they are unnecessary and left out.
    ...(settings.runtime === "runsc"
      ? ["--runtime", "runsc"]
      : ["--cap-add", "SYS_ADMIN", "--cap-add", "SYS_PTRACE", "--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined"]),
    "-v", `${asHost(staged.work)}:/work`,
    "-v", `${asHost(staged.io)}:/io`,
    "-v", `${source}:/action:ro`,
    "-w", "/work",
    ...env.flatMap((e) => ["-e", e]),
    settings.image,
    "sh", "-c", "mkdir -p /io && node /action/src/review.mjs",
  ];
}

// The poster, on its own. It reads the freed outputs in /io and needs no checkout: the diff and the policy it is judged
// against were frozen from the base commit. This is the only container that is given a GitHub token.
export function postArgv({ settings, staged, item, token, source = process.env.AI_REVIEW_SOURCE || "/app" }) {
  const hostPath = settings.dataHostPath || settings.workdir;
  const asHost = (p) => p.split(settings.workdir).join(hostPath);
  const env = [
    `GITHUB_TOKEN=${token}`,
    `GITHUB_REPOSITORY=${item.repo}`,
    `PR_NUMBER=${item.pr}`,
    `GITHUB_SHA=${staged.head}`,
    `GITHUB_WORKSPACE=/work`,
    "RUNNER_TEMP=/io",
    "FINDINGS_FILE=/io/findings.jsonl",
    "EVENTS_FILE=/io/events.jsonl",
    "FROZEN_DIR=/io/frozen",
  ];
  return [
    "run", "--rm",
    "--label", "ai-review-poster",
    ...(settings.runtime === "runsc" ? ["--runtime", "runsc"] : []),
    "-v", `${asHost(staged.work)}:/work:ro`,
    "-v", `${asHost(staged.io)}:/io`,
    "-v", `${source}:/action:ro`,
    "-w", "/io",
    ...env.flatMap((e) => ["-e", e]),
    settings.image,
    "node", "/action/src/post.mjs",
  ];
}

// Docker runs must not block the event loop: a review takes minutes, and the admin API serves the page from the same
// process. With execFileSync the whole service was unresponsive for the entire review — measured: /health hung.
// The PR ref is fetched for exactly one review and then has no reader. Left alone, every PR a repository ever receives
// keeps its objects in the mirror forever: a ref deleted here, unreachable objects reclaimed right after, and reflogs
// expired first because they are what keeps an object alive after its ref is gone. The clone is hardlinked, so this runs
// after the run folder is deleted or it would be reclaiming objects the checkout still points at.
export function pruneMirror(mirror, pr) {
  try {
    git(["-C", mirror, ...GIT_SAFE, "update-ref", "-d", `refs/pull/${pr}/head`]);
    git(["-C", mirror, ...GIT_SAFE, "reflog", "expire", "--expire=now", "--all"]);
    git(["-C", mirror, ...GIT_SAFE, "gc", "--prune=now", "--quiet"]);
    return true;
  } catch {
    return false; // a mirror that is busy or already gone is not worth failing a review over
  }
}

// Same signature as execFileSync(file, argv, options), so the one seam the worker already had still means what it says.
const runDocker = (file, argv, options) =>
  new Promise((resolve, reject) => {
    execFile(file, argv, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve(stdout);
    });
  });

// What review.mjs's outcome permits. A skip is not a review and must not reach the poster: a container whose model was
// down exits 0 with a notice, and `review.mjs && post.mjs` used to run the poster on exactly that, writing a clean
// anchor row and marking the commit reviewed.
export function reviewResult({ settings, outcome }) {
  if (!outcome || typeof outcome !== "object") return { failure: "the review wrote no outcome, so nothing is posted" };
  if (outcome.skipped) return { skip: String(outcome.skipped).slice(0, 300) };
  if (!outcome.ok) {
    return { failure: `the review reported: ${String(outcome.reason || "no result").slice(0, 300)}` };
  }
  if (settings.dryRun) return { dry: true };
  return { post: true };
}

export function worker({ settings, tokenFor, log = console.error, runContainer = runDocker }) {
  const { workdir } = settings;
  // A review that never ends blocks the only worker there is. The bound is the poller's, not the repository's: a PR that
  // sets maxTurns to a million must not be able to hold the queue.
  const timeout = Number(settings.reviewTimeoutMinutes || 0) * 60000 || undefined;
  const run = (argv) => runContainer("docker", argv, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });

  const mirrorFor = async (repo) => {
    const dir = join(workdir, "mirrors", repo.replace("/", "__") + ".git");
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      git(["init", "-q", "--bare", dir]);
      git(["-C", dir, ...GIT_SAFE, "remote", "add", "origin", `https://github.com/${repo}.git`]);
    }
    return dir;
  };

  const stage = async ({ repo, pr, base = "main" }) => {
    const token = await tokenFor(repo);
    const mirror = await mirrorFor(repo);
    git([
      "-C", mirror, ...GIT_SAFE, "-c", authHeader(token),
      "fetch", "-q", "--prune", "origin",
      `+refs/heads/${base}:refs/heads/${base}`,
      `+refs/pull/${pr}/head:refs/pull/${pr}/head`,
    ]);
    // The review diffs `<baseRef>...HEAD`, so the base has to be reachable as a remote-tracking ref from inside the
    // checkout, which is how the action finds it on a runner.
    const head = git(["-C", mirror, "rev-parse", `refs/pull/${pr}/head`]).trim();
    git(["-C", mirror, "update-ref", `refs/remotes/origin/${base}`, `refs/heads/${base}`]);

    const root = join(workdir, "runs", `${repo.replace("/", "__")}-${pr}-${head.slice(0, 8)}`);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, "io"), { recursive: true });
    // --local shares objects with the mirror instead of copying them, and the checkout carries its own .git, so the
    // review container needs nothing but /work and /io.
    git([...GIT_SAFE, "clone", "-q", "--local", "--no-checkout", mirror, join(root, "work")]);
    git(["-C", join(root, "work"), ...GIT_SAFE, "checkout", "-q", "--detach", head]);

    return { root, work: join(root, "work"), io: join(root, "io"), base: `origin/${base}`, head, mirror };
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

  // The review container writes the frozen policy, and in container mode that file is inside a writable bind: the agent
  // could raise its own floor. Both files are cheap to produce from the base commit, so the poller produces them again
  // after the review and the poster never reads the agent's copy.
  const refreeze = (staged) => {
    const config = loadConfigFromRef(staged.base, staged.work) || {};
    const dir = join(staged.io, "frozen");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify({
        floor: config.severityFloor || "low",
        ignore: config.ignore || [],
        confidenceFloor: config.confidenceFloor ?? 7,
      }),
    );
    writeFileSync(join(staged.io, "diff.txt"), git(["-C", staged.work, ...GIT_SAFE, "diff", "-U10", `${staged.base}...HEAD`], { maxBuffer: 64 * 1024 * 1024 }));
    return dir;
  };

  return {
    async review(item) {
      const staged = await stage({ repo: item.repo, pr: item.pr, base: item.base || "main" });
      const keep = (text) => {
        try {
          mkdirSync(join(workdir, "logs"), { recursive: true });
          const name = `${item.repo.replace("/", "__")}-${item.pr}-${staged.head.slice(0, 8)}`;
          writeFileSync(join(workdir, "logs", `${name}.log`), text);
          // The findings are the only record of what the model said, and a failed post must not delete them.
          copyFileSync(join(staged.io, "findings.jsonl"), join(workdir, "logs", `${name}.findings.jsonl`));
        } catch {}
      };

      try {
        // Resolved before any container runs: a model that names a backend the deployment does not have is a
        // service-side mistake, and the pull request must not see a review that never happened.
        const resolved = resolveModel({ settings, model: configAtBase(staged)?.model ?? settings.model });
        if (!resolved.ok) return { ok: false, blocked: resolved.reason, root: staged.root, sha: staged.head };

        mkdirSync(join(staged.io, "frozen"), { recursive: true });
        let out;
        try {
          out = await run(reviewArgv({ settings, staged, item, resolved }));
        } catch (err) {
          const text = String(err.stdout || "") + String(err.stderr || "");
          keep(text);
          return { ok: false, root: staged.root, sha: staged.head, failure: `the review did not finish: ${String(err.message || err).slice(0, 300)}` };
        }
        keep(String(out || ""));

        // review.mjs says what happened. A skip is not a review, and it must not reach the poster.
        let outcome = null;
        try {
          outcome = JSON.parse(readFileSync(join(staged.io, "outcome.json"), "utf8"));
        } catch {
          return { ok: false, root: staged.root, sha: staged.head, failure: "the review wrote no outcome, so nothing is posted" };
        }
        const verdict = reviewResult({ settings, outcome });
        if (verdict.skip) return { ok: false, root: staged.root, sha: staged.head, skip: verdict.skip };
        if (verdict.failure) return { ok: false, root: staged.root, sha: staged.head, failure: verdict.failure };
        // A dry run stops here: the findings and the log are kept, nothing is posted, the ledger records "dry".
        if (verdict.dry) return { ok: true, dry: true, root: staged.root, sha: staged.head };

        refreeze(staged);
        const token = await tokenFor(item.repo);
        try {
          await run(postArgv({ settings, staged, item, token }));
        } catch (err) {
          const text = String(err.stdout || "") + String(err.stderr || "");
          keep(`[review ok, post failed]\n${text}`);
          return { ok: false, root: staged.root, sha: staged.head, failure: `the post failed: ${String(err.message || err).slice(0, 300)}` };
        }
        return { ok: true, root: staged.root, sha: staged.head };
      } finally {
        rmSync(staged.root, { recursive: true, force: true });
        // After the checkout is gone, so the objects being reclaimed are not ones this review still uses.
        pruneMirror(staged.mirror, item.pr);
      }
    },
  };
}
