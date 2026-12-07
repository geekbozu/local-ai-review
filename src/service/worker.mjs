// One review, in its own container.
//
// Stage, run, clean — in that order, and the clean happens whatever else did. The checkout is a local clone of a bare
// mirror, so a PR costs a fetch and a shared-object checkout rather than a full clone of the repository; the container is
// created for this review and destroyed with it, so there is nothing to prune afterwards except the folder it used.
//
// The host decides the boundary: a machine with bubblewrap runs `sandbox: bwrap` inside a plain container; a machine
// with gVisor passes `--runtime=runsc` and `AI_REVIEW_BOUNDARY=container`, and the review stops running bwrap. Both are
// one config value in the PR's repository, and the run records which one it got.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveModel } from "./backends.mjs";

const git = (args, opts = {}) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

// The mirror is fetched, never checked out: repo content is untrusted, and a hook or a filter would run outside the
// container. Hooks off and no submodules is the whole hardening this needs.
const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.ext=never", "-c", "protocol.file=never"];

// What the review container is asked to do. Pulled out so the two host-dependent facts — the runtime and the host path
// a sibling container must be given — are asserted in a test rather than discovered on a box.
export function reviewArgv({ settings, staged, item, token, resolved, source = process.env.AI_REVIEW_SOURCE || "/app" }) {
  const hostPath = settings.dataHostPath || settings.workdir;
  const asHost = (p) => p.split(settings.workdir).join(hostPath);
  const env = [
    // Resolved by the service from its own backends, so nothing here has to be configured twice. The review asks for
    // `AI_REVIEW_MODEL_RESOLVED` first: the repository's config may name a namespaced model, and a prefix would address a
    // place the backend does not know.
    ...Object.entries(resolved.env).map(([k, v]) => `${k}=${v}`),
    `AI_REVIEW_MODEL_RESOLVED=${resolved.model}`,
    "AI_REVIEW_ALLOW_DEFAULTS=1",
    `GITHUB_TOKEN=${token}`,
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
    // A dry run stops after the review: no review comment, no inline comments, nothing for anyone to dismiss. The
    // findings are in /io either way, which is where the service keeps them.
    "sh", "-c",
    settings.dryRun
      ? "mkdir -p /io && node /action/src/review.mjs"
      : "mkdir -p /io && node /action/src/review.mjs && node /action/src/post.mjs",
  ];
}

export function worker({ settings, tokenFor, log = console.error, runContainer = execFileSync }) {
  const { workdir, image, runtime } = settings;

  const mirrorFor = async (repo, token) => {
    const dir = join(workdir, "mirrors", repo.replace("/", "__") + ".git");
    const url = `https://x-access-token:${token}@github.com/${repo}.git`;
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      git(["init", "-q", "--bare", dir]);
      git(["-C", dir, ...GIT_SAFE, "remote", "add", "origin", url]);
    } else {
      git(["-C", dir, ...GIT_SAFE, "remote", "set-url", "origin", url]);
    }
    return dir;
  };

  const stage = async ({ repo, pr, sha, base = "main" }) => {
    const token = await tokenFor(repo);
    const mirror = await mirrorFor(repo, token);
    git(["-C", mirror, ...GIT_SAFE, "fetch", "-q", "--prune", "origin", `+refs/heads/${base}:refs/heads/${base}`, `+refs/pull/${pr}/head:refs/pull/${pr}/head`]);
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

    return { root, work: join(root, "work"), io: join(root, "io"), base: `origin/${base}`, head };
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

  return {
    async review(item, { base = "main" } = {}) {
      const staged = await stage({ ...item, base });
      // Resolved before anything is fetched for review: a model that names a backend the deployment does not have is a
      // service-side mistake, and the pull request must not see a review that never happened.
      const resolved = resolveModel({ settings, model: configAtBase(staged)?.model ?? settings.model });
      if (!resolved.ok) {
        rmSync(staged.root, { recursive: true, force: true });
        return { ok: false, blocked: resolved.reason, root: staged.root, sha: staged.head };
      }
      const token = await tokenFor(item.repo);
      // The policy the poster must not read from the working tree is frozen by review.mjs against the base ref; these
      // two paths are where it writes them.
      mkdirSync(join(staged.io, "frozen"), { recursive: true });

      const argv = reviewArgv({ settings, staged, item, token, resolved });

      const keep = (text) => {
        try {
          mkdirSync(join(workdir, "logs"), { recursive: true });
          const base = `${item.repo.replace("/", "__")}-${item.pr}-${staged.head.slice(0, 8)}`;
          writeFileSync(join(workdir, "logs", `${base}.log`), text);
          // Nothing was posted, so the findings file is the only record of what the model said.
          if (settings.dryRun) copyFileSync(join(staged.io, "findings.jsonl"), join(workdir, "logs", `${base}.findings.jsonl`));
        } catch {}
      };

      try {
        const out = runContainer("docker", argv, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
        writeFileSync(join(staged.io, "container.log"), String(out || ""));
        keep(String(out || ""));
        return { ok: true, dry: Boolean(settings.dryRun), root: staged.root, sha: staged.head };
      } catch (err) {
        const log = String(err.stdout || "") + String(err.stderr || "");
        writeFileSync(join(staged.io, "container.log"), log);
        keep(log);
        const skip = /AI review skipped, outside the action's control: (.*)/.exec(log)?.[1]?.slice(0, 300) || null;
        return { ok: false, root: staged.root, sha: staged.head, skip, failure: String(err.message || err).slice(0, 400) };
      } finally {
        rmSync(staged.root, { recursive: true, force: true });
      }
    },
  };
}
