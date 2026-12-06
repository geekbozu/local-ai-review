// The loop: poll every repository, review one pull request at a time, remember what was done.
//
// One worker, because one model box serves one request at a time. That is a property of the hardware, not a preference:
// two reviews at once do not halve the wall time, they corrupt both.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "./settings.mjs";
import { github } from "./github.mjs";
import { ledger as openLedger } from "./ledger.mjs";
import { decide } from "./poll.mjs";
import { worker } from "./worker.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function main({ log = console.error, once = false } = {}) {
  const settings = loadSettings();
  mkdirSync(join(settings.workdir, "runs"), { recursive: true });
  mkdirSync(join(settings.workdir, "mirrors"), { recursive: true });

  const gh = github({ appId: settings.app.id, keyFile: settings.app.keyFile, log });
  const ledger = openLedger(join(settings.workdir, "ledger.json"));
  const run = worker({ settings, tokenFor: (repo) => gh.tokenFor(repo), log });

  // ETag per repository, so a poll that finds nothing new costs no rate limit.
  const etags = new Map();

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
        log(`[review] ${item.repo}#${item.pr} at ${item.sha.slice(0, 8)} — ${item.title}`);
        ledger.start(item.repo, item.pr, item.sha);
        const result = await run.review(item);
        if (result.ok) {
          ledger.finish(item.repo, item.pr, item.sha, "reviewed");
          log(`[review] ${item.repo}#${item.pr} posted`);
        } else if (result.skip) {
          // The box is busy or locked: the commit stays unreviewed, and the next poll tries again.
          ledger.retry(item.repo, item.pr, item.sha, result.skip);
          log(`[review] ${item.repo}#${item.pr} not reviewed: ${result.skip}`);
        } else {
          ledger.retry(item.repo, item.pr, item.sha, result.failure || "failed");
          log(`[review] ${item.repo}#${item.pr} failed: ${result.failure}`);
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
