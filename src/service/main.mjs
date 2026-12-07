// The loop: poll every repository, review one pull request at a time, remember what was done.
//
// One worker, because one model box serves one request at a time. That is a property of the hardware, not a preference:
// two reviews at once do not halve the wall time, they corrupt both.

import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "./settings.mjs";
import { github } from "./github.mjs";
import { ledger as openLedger } from "./ledger.mjs";
import { decide } from "./poll.mjs";
import { worker } from "./worker.mjs";
import { admin } from "./admin.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function main({ log = console.error, once = false } = {}) {
  const settings = loadSettings();
  const runs = join(settings.workdir, "runs");
  mkdirSync(runs, { recursive: true });
  mkdirSync(join(settings.workdir, "mirrors"), { recursive: true });

  // There is one worker, so at start nothing is in flight: anything left in runs/ is a folder a killed poller never got
  // to clean up, and the review container that was using it is gone too. Swept before the first poll rather than by age,
  // because a clock is not evidence about who is using a directory.
  let swept = 0;
  for (const entry of readdirSync(runs)) {
    rmSync(join(runs, entry), { recursive: true, force: true });
    swept += 1;
  }
  if (swept) log(`[start] removed ${swept} run folder${swept === 1 ? "" : "s"} left by an earlier process`);

  const gh = github({ appId: settings.app.id, keyFile: settings.app.keyFile, owners: settings.owners, log });
  const ledger = openLedger(join(settings.workdir, "ledger.json"));
  const run = worker({ settings, tokenFor: (repo) => gh.tokenFor(repo), log });

  // ETag per repository, so a poll that finds nothing new costs no rate limit.
  const etags = new Map();

  // One review, whichever way it was asked for: a poll, or the admin API. Nothing about the work changes, so a forced
  // review is a real test of the path rather than a second implementation of it.
  const reviewNow = async (item) => {
    log(`[review] ${item.repo}#${item.pr} at ${item.sha ? item.sha.slice(0, 8) : "?"} — ${item.title || "forced"}`);
    ledger.start(item.repo, item.pr, item.sha || "");
    const result = await run.review(item);
    if (result.blocked) {
      // The pull request never learns about this one: it is the service's own configuration that is wrong.
      ledger.block(item.repo, item.pr, item.sha, result.blocked, configKey());
      log(`[review] ${item.repo}#${item.pr} not attempted: ${result.blocked}`);
      return { ok: false, outcome: "blocked", reason: result.blocked };
    }
    if (result.ok && result.dry) {
      ledger.dry(item.repo, item.pr, item.sha);
      log(`[review] ${item.repo}#${item.pr} reviewed but not posted (dry run)`);
      return { ok: true, outcome: "dry" };
    }
    if (result.ok) {
      ledger.finish(item.repo, item.pr, item.sha, "reviewed");
      log(`[review] ${item.repo}#${item.pr} posted`);
      return { ok: true, outcome: "reviewed" };
    }
    if (result.skip) {
      // The box is busy or locked: the commit stays unreviewed, and the next poll tries again.
      ledger.retry(item.repo, item.pr, item.sha, result.skip);
      log(`[review] ${item.repo}#${item.pr} not reviewed: ${result.skip}`);
      return { ok: false, outcome: "retry", reason: result.skip };
    }
    ledger.retry(item.repo, item.pr, item.sha, result.failure || "failed");
    log(`[review] ${item.repo}#${item.pr} failed: ${result.failure}`);
    return { ok: false, outcome: "failed", reason: result.failure };
  };

  // A forced review looks the PR up by number, because the caller should not have to know the commit.
  const force = async ({ repo, pr }) => {
    const listed = await gh.openPulls(repo, null);
    if (listed.notModified) return { ok: false, outcome: "unknown", reason: "GitHub returned no list" };
    const pull = listed.pulls.find((p) => p.number === pr);
    if (!pull) throw new Error(`${repo}#${pr} is not an open pull request`);
    return reviewNow({
      repo,
      pr,
      sha: pull.head.sha,
      title: pull.title || "",
      author: pull.user?.login || "",
    });
  };

  // What a block was decided under. Unchanged config, unchanged answer: a blocked row is skipped rather than cloned again
  // every poll, and fixing the setting is what retries it.
  const configKey = () => JSON.stringify([settings.backends, settings.model, settings.defaultBackend]);

  // A listening server keeps the process alive; --once is one tick and an exit, so no API in that mode.
  if (settings.admin.port && !once) admin({ settings, ledger, force, log });

  const once$ = async () => {
    for (const repo of settings.repos) {
      let listed;
      try {
        listed = await gh.openPulls(repo, etags.get(repo) || null);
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
      });
      for (const s of skipped) log(`[poll] skipping ${repo}#${s.number}: ${s.reason}`);
      for (const item of queue) {
        const blocked = ledger.blocked(repo, item.pr);
        if (blocked && blocked.key === configKey()) {
          log(`[poll] skipping ${repo}#${item.pr}: blocked on the same configuration (${blocked.reason})`);
          continue;
        }
        await reviewNow(item);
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
