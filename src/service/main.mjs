// The loop: poll every repository, review one pull request at a time, remember what was done.
//
// One worker, because one model box serves one request at a time. That is a property of the hardware, not a preference:
// two reviews at once do not halve the wall time, they corrupt both.

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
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
  let run = worker({ settings, tokenFor, loginFor: () => gh.botLogin(), log });

  // What a change to service.json takes effect on. Anything holding the old settings is rebuilt; the ledger is not,
  // because the work it records is not a setting.
  const reload = () => {
    settings = loadSettings();
    gh = github({ appId: settings.app.id, keyFile: settings.app.keyFile, owners: settings.owners, log });
    run = worker({ settings, tokenFor, loginFor: () => gh.botLogin(), log });
    return settings;
  };

  // One review at a time, whichever way it was asked for: a poll, or the admin API. Two reviews on one model box do not
  // halve the wall time, they corrupt both, and they write the same ledger row.
  let busy = false;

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
  // has already been reviewed and how old the pull request is — those are the two reasons a review would otherwise not
  // happen, and "force" that refuses them is not force. Draft, fork and author are still policy: asking for a review of
  // somebody else's fork does not make it yours.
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
      maxAgeMinutes: Infinity,
      dryRun: false,
    });
    if (!queue.length) return { ok: false, outcome: "skipped", reason: skipped[0]?.reason || "not eligible" };
    return reviewNow(queue[0]);
  };

  // What a block was decided under. Unchanged config, unchanged answer: a blocked row is skipped rather than cloned again
  // every poll, and fixing the setting is what retries it.
  const configKey = () => configFingerprint(settings);

  // The review container's network has to exist before the first review, or `docker run --network` fails. Creating it here
  // keeps the deployment to one container: the operator does not have to remember a second command.
  try {
    const exists = (() => {
      try {
        execFileSync("docker", ["network", "inspect", settings.network], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    })();
    if (!exists) {
      // `enable_icc=false` is the lever that actually works: it denies container-to-container traffic at the bridge, so the
      // review cannot reach the poller's admin port even when the platform routes freely between bridges (Docker Desktop
      // does; a Linux daemon does not). The host is not a container, so the published UI port still works, and egress to the
      // model still works - ICC blocks peers, not the gateway.
      execFileSync("docker", ["network", "create", "-o", "com.docker.network.bridge.enable_icc=false", settings.network], { stdio: "ignore" });
      log(`[start] created the review network ${settings.network} with inter-container traffic denied`);
    } else {
      const icc = execFileSync("docker", ["network", "inspect", settings.network, "--format", "{{index .Options \"com.docker.network.bridge.enable_icc\"}}"], { encoding: "utf8" }).trim();
      if (icc !== "false") {
        log(
          `[start] ${settings.network} allows inter-container traffic, so a review can reach this admin port. ` +
            `Recreate it: docker network rm ${settings.network} && docker network create -o ` +
            `com.docker.network.bridge.enable_icc=false ${settings.network}`,
        );
      }
    }

    // Put this container on that network too, rather than asking the operator to. The property only holds when the poller
    // and the review share a bridge with ICC off, and a deployment should not have to know that: `docker network connect`
    // does it from inside, using the container id the runtime already sets as the hostname.
    const self = process.env.HOSTNAME || "";
    if (self) {
      try {
        execFileSync("docker", ["network", "connect", settings.network, self], { stdio: "ignore" });
        log(`[start] joined ${settings.network}, so reviews on it cannot reach this port`);
      } catch (err) {
        // Already attached is the normal case on a restart; anything else is worth saying out loud.
        if (!/already exists in network|already connected/i.test(String(err.stderr || err.message))) {
          log(`[start] could not join ${settings.network}: ${String(err.stderr || err.message).trim().slice(0, 160)}`);
        }
      }
    }
  } catch (err) {
    log(`[start] could not prepare the review network ${settings.network}: ${err.message}`);
  }

  // A listening server keeps the process alive; --once is one tick and an exit, so no API in that mode.
  if (settings.admin.port && !once) admin({ getSettings: () => settings, dir: settings.workdir, reload, ledger, force, log });

  // A comment that mentions the bot, from somebody the deployment trusts, is a request. Only comments newer than the last
  // review of that pull request count, so one comment cannot start two reviews; `since` keeps the call cheap.
  const requested = async ({ repo, pulls, listed }) => {
    let login;
    try {
      login = await gh.botLogin();
    } catch (err) {
      log(`[poll] ${repo}: cannot name the bot, so mentions are ignored this tick: ${err.message}`);
      return [];
    }
    const trusted = settings.trust.authors.map((a) => a.toLowerCase());
    const asked = [];
    for (const pull of pulls) {
      const row = ledger.all()[`${repo}#${pull.number}`];
      const since = row?.at || null;
      // Nothing new has been said on a pull request nobody touched since its last review.
      if (since && pull.updated_at && Date.parse(pull.updated_at) <= Date.parse(since)) continue;
      let comments;
      try {
        comments = await gh.issueComments(repo, pull.number, since);
      } catch (err) {
        log(`[poll] ${repo}#${pull.number}: cannot read comments: ${err.message}`);
        continue;
      }
      const mention = [...comments]
        .reverse()
        .find((c) => {
          const text = String(c.body || "").toLowerCase();
          const by = String(c.user?.login || "").toLowerCase();
          if (!text.includes(`@${login.toLowerCase()}`)) return false;
          // The trust list decides who may ask. An empty list means the repository's own people: never a fork.
          if (trusted.length) return trusted.includes(by);
          return !settings.trust.sameRepo || pull.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();
        });
      if (!mention) continue;
      asked.push({
        repo,
        pr: pull.number,
        sha: pull.head.sha,
        title: pull.title || "",
        author: pull.user?.login || "",
        base: pull.base?.ref || "main",
        request: { body: String(mention.body || ""), author: mention.user?.login || "", url: mention.html_url || "" },
      });
      log(`[poll] ${repo}#${pull.number}: ${mention.user?.login} asked for a review in a comment`);
    }
    return asked;
  };

  // Incremented per tick; the queue is walked from a different point each time.
  let tick = 0;

  const once$ = async () => {
    tick += 1;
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

      const asked = await requested({ repo, pulls: listed.pulls, listed });
      for (const item of asked) {
        try {
          await reviewNow(item);
        } catch (err) {
          ledger.retry(item.repo, item.pr, item.sha, `request failed: ${String(err.message || err).slice(0, 200)}`);
          log(`[review] ${item.repo}#${item.pr} requested review failed: ${err.message}`);
        }
      }
      const requestedPrs = new Set(asked.map((i) => i.pr));

      const { queue, skipped } = decide({
        repo,
        pulls: listed.pulls.filter((p) => !requestedPrs.has(p.number)),
        ledger,
        trust: settings.trust,
        maxAgeMinutes: settings.maxAgeMinutes,
        dryRun: settings.dryRun,
      });
      for (const s of skipped) log(`[poll] skipping ${repo}#${s.number}: ${s.reason}`);
      // Round robin over what is pending: the queue's own order is the listing's, so a permanently failing pull request at
      // the front used to be retried first on every tick while the ones behind it waited.
      const rotation = queue.length ? tick % queue.length : 0;
      const ordered = [...queue.slice(rotation), ...queue.slice(0, rotation)];
      for (const item of ordered) {
        if (!ledger.due(repo, item.pr)) {
          log(`[poll] ${repo}#${item.pr}: waiting out a retry backoff`);
          continue;
        }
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
