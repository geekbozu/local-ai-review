// The loop: poll every repository, review one pull request at a time, remember what was done.
//
// One worker, because one model box serves one request at a time. That is a property of the hardware, not a preference:
// two reviews at once do not halve the wall time, they corrupt both.

import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadSettings, configFingerprint } from "./settings.mjs";
import { github } from "./github.mjs";
import { ledger as openLedger } from "./ledger.mjs";
import { decide } from "./poll.mjs";
import { queueDecision } from "./queue.mjs";
import { worker } from "./worker.mjs";
import { admin } from "./admin.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// `data` has no default because it is not configuration: the entrypoint below passes the mount, and a test passes its own
// directory. There is no environment variable and no flag, so nothing in a deployment can point the state anywhere else.
// What the GitHub client was built from. A value it holds and this does not is a setting the running client never sees, which is
// how `allowAnyInstallation` was applied on the next container rather than on the next poll.
export function sameGithubClient(previous, settings) {
  return (
    settings.app.id === previous.app.id &&
    settings.app.keyFile === previous.app.keyFile &&
    String(settings.owners) === String(previous.owners) &&
    Boolean(settings.allowAnyInstallation) === Boolean(previous.allowAnyInstallation)
  );
}

// `data` is where the state lives - the mount, and the only sane deployment value. It is a parameter rather than configuration
// because the entrypoint below passes it and a test passes its own directory: no environment variable, no flag.
export async function main({ log = console.error, once = false, data = "/data" } = {}) {
  // Read once to fail early on a bad file, then kept current: the admin API edits the file and the loop picks it up on the
  // next tick, so adding a repository does not mean restarting the service.
  let settings = loadSettings(data);
  const runs = join(settings.workdir, "runs");
  mkdirSync(runs, { recursive: true });

  // The agent is a non-root uid and file modes are what stand between it and these files: set them here rather than
  // trusting a README step. service.json holds every backend key, app.pem the App's private key, the ledger the repository
  // list and every failure reason.
  for (const name of ["service.json", settings.app.keyFile, "ledger.json"]) {
    const path = name.startsWith("/") ? name : join(settings.workdir, name);
    try {
      chmodSync(path, 0o600);
    } catch {}
  }

  const ledger = openLedger(join(settings.workdir, "ledger.json"));
  let gh = github({ appId: settings.app.id, keyFile: settings.app.keyFile, owners: settings.owners, allowAnyInstallation: settings.allowAnyInstallation, log });
  const tokenFor = (repo) => gh.tokenFor(repo);
  let run = worker({ settings, tokenFor, loginFor: () => gh.botLogin() });

  // What a change to service.json takes effect on. Anything holding the old settings is rebuilt; the ledger is not,
  // because the work it records is not a setting.
  const reload = () => {
    const previous = settings;
    settings = loadSettings(data);
    // Rebuild the client only when what it holds changed. It caches one installation token per installation, and rebuilding
    // it every tick minted a new token every tick - one needless API call per poll, per installation, forever.
    if (!gh || !sameGithubClient(previous, settings)) gh = github({ appId: settings.app.id, keyFile: settings.app.keyFile, owners: settings.owners, allowAnyInstallation: settings.allowAnyInstallation, log });
    run = worker({ settings, tokenFor, loginFor: () => gh.botLogin(), log });
    return settings;
  };

  // One review at a time, whichever way it was asked for: a poll, or the admin API. Two reviews on one model box do not
  // halve the wall time, they corrupt both, and they write the same ledger row.
  let busy = false;
  // What the worker is on, so a mention that arrives during its own review is answered by that review rather than queued, and a
  // mention for anything else waits instead of being dropped. A mention used to return "busy" and lose the request: the cursor
  // had already advanced, so nothing retried it.
  let current = null;
  const pending = [];


  // The listing cache: the last pulls array per repository and the validator GitHub gave for it. A 304 means the listing has
  // not changed, which says nothing about whether a review is owed - the ledger says that - so decide() runs either way,
  // against the cached array. The two were once conflated, and a 304 skipped the work it had nothing to do with.
  const etags = new Map();
  const listings = new Map();
  // The newest comment already acted on, per pull request.
  const mentionCursor = new Map();

  // One review, whichever way it was asked for: a poll, or the admin API. Nothing about the work changes, so a forced
  // review is a real test of the path rather than a second implementation of it.
  const reviewNow = async (item) => {
    if (busy) return { ok: false, outcome: "busy", reason: "a review is already running" };
    busy = true;
    current = item;
    try {
      return await reviewOne(item);
    } finally {
      busy = false;
      current = null;
    }
  };

  // One tick's worth of queued mentions. The commit is part of the identity: a mention for a newer commit than the one being
  // reviewed is new work, and a mention for the commit already under review needs nothing.
  const enqueue = (item) => {
    const decision = queueDecision({ current, pending, item });
    if (decision === "already-running") {
      log(`[poll] ${item.repo}#${item.pr}: asked for a review of the commit already under review`);
      return;
    }
    if (decision === "already-queued") return;
    pending.push(item);
    log(`[poll] ${item.repo}#${item.pr}: queued a requested review until the worker is free`);
  };

  const reviewOne = async (item) => {
    log(`[review] ${item.repo}#${item.pr} at ${item.sha ? item.sha.slice(0, 8) : "?"} — ${item.title || "forced"}`);
    ledger.start(item.repo, item.pr, item.sha || "");
    const result = await run.review(item);
    // The commit that was fetched and reviewed, which is not always the one the listing named: a force-push between the
    // poll and the fetch would otherwise record one sha as reviewed and post the comments on another.
    const reviewed = result?.sha || item.sha;
    if (result.superseded) {
      // The head moved between the listing and the clone: nothing was reviewed, and the next poll queues the commit that is now
      // current. The row is dropped rather than left running, so the skip does not look like work in progress.
      ledger.forget(item.repo, item.pr);
      log(`[review] ${item.repo}#${item.pr}: superseded by ${String(result.sha).slice(0, 8)} before it started, skipped`);
      return { ok: false, outcome: "superseded", reason: `the head moved to ${result.sha}` };
    }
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

  // The boundary is the fence around the agent, and the fence reports whether it can be established: review.mjs refuses
  // when it cannot. This only says which one was asked for.
  if (settings.boundary === "gvisor") log("[start] boundary: gVisor (runsc) around the agent");
  else if (settings.boundary === "bwrap") log("[start] boundary: bubblewrap inside this container");
  else throw new Error(`boundary must be "gvisor" or "bwrap"; got ${JSON.stringify(settings.boundary)}`);

  // A listening server keeps the process alive; --once is one tick and an exit, so no API in that mode.
  if (settings.admin.port && !once) admin({ getSettings: () => settings, dir: settings.workdir, reload, ledger, force, log });

  // A comment that mentions the bot, from somebody the deployment trusts, is a request. Only comments newer than the last
  // review of that pull request count, so one comment cannot start two reviews; `since` keeps the call cheap.
  const requested = async ({ repo, pulls }) => {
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
      // The cursor is the newest comment this service has acted on, not the ledger's write time: `at` moves when the
      // review finishes, which is after the request was written, so reusing it hid the request comment from every later
      // fetch and a request whose review failed could never re-trigger itself.
      const since = mentionCursor.get(`${repo}#${pull.number}`) || null;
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
      mentionCursor.set(`${repo}#${pull.number}`, mention.created_at || new Date().toISOString());
      // A mention is a force, and the same policy applies: what has already been reviewed and how old the pull request is
      // are exactly what the request overrides, while draft, fork and author still decide whether it may be reviewed at all.
      const { queue: eligible } = decide({
        repo,
        pulls: [pull],
        ledger: { done: () => false, dryAt: () => false, blocked: () => null },
        trust: settings.trust,
        maxAgeMinutes: Infinity,
        dryRun: false,
      });
      if (!eligible.length) {
        log(`[poll] ${repo}#${pull.number}: ${mention.user?.login} asked, but that pull request is not eligible for review`);
        continue;
      }
      asked.push({
        ...eligible[0],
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
        listed = await gh.openPulls(repo, etags.get(repo) || null);
      } catch (err) {
        // A 401 is not transient: the App key or the clock is wrong, and every later poll would fail the same way.
        if (/\b401\b/.test(String(err.message))) throw err;
        log(`[poll] ${repo}: ${err.message}`);
        continue;
      }

      let pulls;
      if (listed.notModified) {
        pulls = listings.get(repo);
        if (!pulls) {
          // An etag we have no body for: drop it and look properly next tick rather than skipping in the dark.
          etags.delete(repo);
          log(`[poll] ${repo}: unchanged, but no cached listing to work from`);
          continue;
        }
      } else {
        pulls = listed.pulls;
        listings.set(repo, pulls);
        etags.set(repo, listed.etag);
      }

      const asked = await requested({ repo, pulls });
      for (const item of asked) {
        try {
          if (busy) {
            enqueue(item);
            continue;
          }
          await reviewNow(item);
        } catch (err) {
          ledger.retry(item.repo, item.pr, item.sha, `request failed: ${String(err.message || err).slice(0, 200)}`);
          log(`[review] ${item.repo}#${item.pr} requested review failed: ${err.message}`);
        }
      }
      const requestedPrs = new Set(asked.map((i) => i.pr));

      const { queue, skipped } = decide({
        repo,
        pulls: pulls.filter((p) => !requestedPrs.has(p.number)),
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
        if (!ledger.due(repo, item.pr, item.sha)) {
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
  // A queued mention is answered before this tick's listing is even read: it was asked for while the worker was busy.
  const drainPending = async () => {
    while (!busy && pending.length) {
      const item = pending.shift();
      try {
        await reviewNow(item);
      } catch (err) {
        ledger.retry(item.repo, item.pr, item.sha, `request failed: ${String(err.message || err).slice(0, 200)}`);
        log(`[review] ${item.repo}#${item.pr} queued review failed: ${err.message}`);
      }
    }
  };

  for (;;) {
    await drainPending();
    try {
      await once$();
    } catch (err) {
      log(`[loop] ${err.message}`);
      if (/\b401\b/.test(String(err.message))) throw err;
    }
    // A mention that arrived while this tick was reviewing is answered now, not after the poll interval.
    await drainPending();
    await sleep(settings.pollSeconds * 1000);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main({ once: process.argv.includes("--once") }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
