// The loop: poll every repository, review one pull request at a time, remember what was done.
//
// One worker, because one model box serves one request at a time. That is a property of the hardware, not a preference:
// two reviews at once do not halve the wall time, they corrupt both.

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { loadSettings, configFingerprint } from "./settings.mjs";
import { github } from "./github.mjs";
import { ledger as openLedger } from "./ledger.mjs";
import { decide } from "./poll.mjs";
import { worker } from "./worker.mjs";
import { admin } from "./admin.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function main({ log = console.error, once = false } = {}) {
  // Read once to fail early on a bad file, then kept current: the admin API edits the file and the loop picks it up on the
  // next tick, so adding a repository does not mean restarting the service.
  let settings = loadSettings();
  const runs = join(settings.workdir, "runs");
  mkdirSync(runs, { recursive: true });


  const ledger = openLedger(join(settings.workdir, "ledger.json"));
  let gh = github({ appId: settings.app.id, keyFile: settings.app.keyFile, owners: settings.owners, log });
  const tokenFor = (repo) => gh.tokenFor(repo);
  let run = worker({ settings, tokenFor, log });

  // What a change to service.json takes effect on. Anything holding the old settings is rebuilt; the ledger is not,
  // because the work it records is not a setting.
  const reload = () => {
    settings = loadSettings();
    gh = github({ appId: settings.app.id, keyFile: settings.app.keyFile, owners: settings.owners, log });
    run = worker({ settings, tokenFor, log });
    return settings;
  };

  // One review at a time, whichever way it was asked for: a poll, or the admin API. Two reviews on one model box do not
  // halve the wall time, they corrupt both, and they write the same ledger row.
  let busy = false;

  // A docker run --rm container outlives the CLI that started it, so a killed poller leaves a review running with a
  // token in its environment, writing into a folder the next start deletes. Nothing is legitimately running this early.
  try {
    const strays = execFileSync("docker", ["ps", "-q", "--filter", "label=ai-review-worker"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    if (strays.length) {
      execFileSync("docker", ["rm", "-f", ...strays], { stdio: "ignore" });
      log(`[start] stopped ${strays.length} review container${strays.length === 1 ? "" : "s"} left by an earlier process`);
    }
  } catch {}

  // ETag per repository, so a poll that finds nothing new costs no rate limit.
  const etags = new Map();

  // One review, whichever way it was asked for: a poll, or the admin API. Nothing about the work changes, so a forced
  // review is a real test of the path rather than a second implementation of it.
  const reviewNow = async (item) => {
    if (busy) return { ok: false, outcome: "busy", reason: "a review is already running" };
    busy = true;
    try {
      return await reviewOne(item);
    } finally {
      busy = false;
    }
  };

  const reviewOne = async (item) => {
    log(`[review] ${item.repo}#${item.pr} at ${item.sha ? item.sha.slice(0, 8) : "?"} — ${item.title || "forced"}`);
    ledger.start(item.repo, item.pr, item.sha || "");
    const result = await run.review(item);
    // The commit that was fetched and reviewed, which is not always the one the listing named: a force-push between the
    // poll and the fetch would otherwise record one sha as reviewed and post the comments on another.
    const reviewed = result?.sha || item.sha;
    if (result.blocked) {
      // The pull request never learns about this one: it is the service's own configuration that is wrong.
      ledger.block(item.repo, item.pr, reviewed, result.blocked, configKey());
      log(`[review] ${item.repo}#${item.pr} not attempted: ${result.blocked}`);
      return { ok: false, outcome: "blocked", reason: result.blocked };
    }
    if (result.ok && result.dry) {
      ledger.dry(item.repo, item.pr, reviewed);
      log(`[review] ${item.repo}#${item.pr} reviewed but not posted (dry run)`);
      return { ok: true, outcome: "dry" };
    }
    if (result.ok) {
      ledger.finish(item.repo, item.pr, reviewed, "reviewed");
      log(`[review] ${item.repo}#${item.pr} posted`);
      return { ok: true, outcome: "reviewed" };
    }
    if (result.skip) {
      // The box is busy or locked: the commit stays unreviewed, and the next poll tries again.
      ledger.retry(item.repo, item.pr, reviewed, result.skip);
      log(`[review] ${item.repo}#${item.pr} not reviewed: ${result.skip}`);
      return { ok: false, outcome: "retry", reason: result.skip };
    }
    ledger.retry(item.repo, item.pr, reviewed, result.failure || "failed");
    log(`[review] ${item.repo}#${item.pr} failed: ${result.failure}`);
    return { ok: false, outcome: "failed", reason: result.failure };
  };

  // A forced review looks the PR up by number, because the caller should not have to know the commit. It bypasses what
  // has already been reviewed, and nothing else: draft, fork, author and age are still the deployment's policy.
  const force = async ({ repo, pr }) => {
    const listed = await gh.openPulls(repo, null);
    if (listed.notModified) return { ok: false, outcome: "unknown", reason: "GitHub returned no list" };
    const pull = listed.pulls.find((p) => p.number === pr);
    if (!pull) throw new Error(`${repo}#${pr} is not an open pull request`);
    // A ledger that answers nothing lets decide() apply the trust rule while ignoring what was already reviewed.
    const nothingDone = { done: () => false, blocked: () => null };
    const { queue, skipped } = decide({
      repo,
      pulls: [pull],
      ledger: nothingDone,
      trust: settings.trust,
      maxAgeMinutes: settings.maxAgeMinutes,
      dryRun: false,
    });
    if (!queue.length) return { ok: false, outcome: "skipped", reason: skipped[0]?.reason || "not eligible" };
    return reviewNow(queue[0]);
  };

  // What a block was decided under. Unchanged config, unchanged answer: a blocked row is skipped rather than cloned again
  // every poll, and fixing the setting is what retries it.
  const configKey = () => configFingerprint(settings);

  // One poller owns a volume. Two of them review the same commit twice, race the ledger and delete each other's folders:
  // measured, a second instance swept a live review's checkout out from under it. The lock is a pid and a time, because a
  // container cannot see another container's processes; an entry older than any possible review is stale and is taken
  // over, which is what makes `--restart` work after a crash.
  const staleMs = (Number(settings.reviewTimeoutMinutes || 0) + 10) * 60000;
  const lock = join(settings.workdir, "service.lock");
  let held = null;
  try {
    held = JSON.parse(readFileSync(lock, "utf8"));
  } catch {
    // absent or unreadable: nothing holds it
  }
  if (held && Number.isFinite(held.at) && Date.now() - held.at < staleMs) {
    throw new Error(
      `another poller owns ${settings.workdir} (started ${new Date(held.at).toISOString()}); two of them on one volume` +
        ` review the same commit twice. Stop it first, or delete ${lock} if it is not running.`,
    );
  }
  if (held) log(`[start] taking over a stale lock from ${new Date(held.at).toISOString()}`);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  process.once("exit", () => {
    try {
      if (JSON.parse(readFileSync(lock, "utf8")).pid === process.pid) rmSync(lock, { force: true });
    } catch {}
  });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => process.exit(0));

  // Leftovers are swept by age: a folder younger than the longest a review can run may belong to one running right now.
  let swept = 0;
  for (const entry of readdirSync(runs)) {
    const path = join(runs, entry);
    try {
      if (Date.now() - statSync(path).mtimeMs < staleMs) continue;
      rmSync(path, { recursive: true, force: true });
      swept += 1;
    } catch {}
  }
  if (swept) log(`[start] removed ${swept} run folder${swept === 1 ? "" : "s"} left by an earlier process`);

  // A listening server keeps the process alive; --once is one tick and an exit, so no API in that mode.
  if (settings.admin.port && !once) admin({ getSettings: () => settings, dir: settings.workdir, reload, ledger, force, log });

  const once$ = async () => {
    try {
      reload();
    } catch (err) {
      log(`[config] ${err.message}; keeping the last good configuration`);
    }
    for (const repo of settings.repos) {
      let listed;
      try {
        // A 304 would skip decide() entirely, and a row waiting to be retried would wait forever while its PR never
        // changes again. Unfinished work means the list is worth re-reading.
        const unfinished = Object.entries(ledger.all()).some(([k, v]) => k.startsWith(`${repo}#`) && v.state !== "done");
        listed = await gh.openPulls(repo, unfinished ? null : etags.get(repo) || null);
      } catch (err) {
        // A 401 is not transient: the App key or the clock is wrong, and every later poll would fail the same way.
        if (/\b401\b/.test(String(err.message))) throw err;
        log(`[poll] ${repo}: ${err.message}`);
        continue;
      }
      if (listed.notModified) continue;
      etags.set(repo, listed.etag);

      const { queue, skipped } = decide({
        repo,
        pulls: listed.pulls,
        ledger,
        trust: settings.trust,
        maxAgeMinutes: settings.maxAgeMinutes,
        dryRun: settings.dryRun,
      });
      for (const s of skipped) log(`[poll] skipping ${repo}#${s.number}: ${s.reason}`);
      for (const item of queue) {
        const blocked = ledger.blocked(repo, item.pr);
        if (blocked && blocked.key === configKey()) {
          log(`[poll] skipping ${repo}#${item.pr}: blocked on the same configuration (${blocked.reason})`);
          continue;
        }
        try {
          await reviewNow(item);
        } catch (err) {
          // A failed fetch or a full disk is one pull request's problem: the rest of the queue and the other
          // repositories still get their turn, and the row does not stay "running" forever.
          ledger.retry(item.repo, item.pr, item.sha, `unexpected: ${String(err.message || err).slice(0, 300)}`);
          log(`[review] ${item.repo}#${item.pr} failed unexpectedly: ${err.message}`);
        }
      }
    }
  };

  if (once) return once$();
  for (;;) {
    try {
      await once$();
    } catch (err) {
      log(`[loop] ${err.message}`);
      if (/\b401\b/.test(String(err.message))) throw err;
    }
    await sleep(settings.pollSeconds * 1000);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main({ once: process.argv.includes("--once") }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
