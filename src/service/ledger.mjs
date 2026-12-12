// What has already been reviewed.
//
// One row per (repository, pull request): the commit that was reviewed and how it ended. A row written before the review
// starts says "in flight", so a crash mid-review does not silently lose the PR — it is retried, because the state that
// was written is not "done".
//
// A JSON file rather than sqlite: there is one worker, the file is a few hundred rows, and a half-written one is
// recoverable by hand. `writeFileSync` to a temp path and rename keeps it readable after a crash.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const key = (repo, pr) => `${repo}#${pr}`;

export function ledger(file) {
  const load = () => {
    if (!existsSync(file)) return {};
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      // A corrupt ledger must not stop reviews: it is a cache of decisions, and the markers on GitHub are the real record.
      return {};
    }
  };

  let rows = load();
  const save = () => {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(rows, null, 2) + "\n");
    renameSync(tmp, file);
  };

  return {
    get(repo, pr) {
      return rows[key(repo, pr)] || null;
    },
    // Two commits can be called "the commit" here, and they are not the same one: the listing's head, which is what the poll
    // decides on, and the commit that was actually fetched and reviewed, which is what the row records - they differ when a
    // force-push lands between the poll and the fetch. Every gate below compares the *listed* head (`head`, falling back to
    // `sha` for rows written before it existed), so a stale listing cannot make a reviewed commit look unreviewed or the other
    // way round. `sha` stays the record of what was read.
    // Reviewed at this commit and finished: never again for the same SHA.
    done(repo, pr, sha) {
      const row = rows[key(repo, pr)];
      return Boolean(row && row.state === "done" && (row.sha === sha || row.head === sha));
    },
    start(repo, pr, sha) {
      // The attempt count survives another attempt at the same commit, or the ladder resets to one every time and a failing
      // pull request is retried forever at the first interval. A *new* commit starts its own ladder: `retry` tries to express
      // that by comparing shas, but this overwrote the sha first, so a force-push inherited the old count and never reset.
      const previous = rows[key(repo, pr)];
      const attempts = (previous?.head ?? previous?.sha) === sha ? Number(previous.attempts || 0) : 0;
      rows[key(repo, pr)] = { sha, head: sha, state: "running", attempts, at: new Date().toISOString() };
      save();
    },
    // Nothing was attempted: the service could not resolve a model for this repository. The row remembers the model it
    // was blocked on, so the poll after it is quiet until the configuration actually changes.
    block(repo, pr, sha, reason, fingerprint) {
      rows[key(repo, pr)] = { sha, head: rows[key(repo, pr)]?.head, state: "blocked", reason, key: fingerprint, at: new Date().toISOString() };
      save();
    },
    blocked(repo, pr) {
      const row = rows[key(repo, pr)];
      return row && row.state === "blocked" ? row : null;
    },
    dryAt(repo, pr, sha) {
      const row = rows[key(repo, pr)];
      return Boolean(row && row.state === "dry" && (row.sha === sha || row.head === sha));
    },
    // Reviewed without posting: the commit is still unreviewed, so a later real run picks it up.
    dry(repo, pr, sha) {
      rows[key(repo, pr)] = { sha, head: rows[key(repo, pr)]?.head, state: "dry", at: new Date().toISOString() };
      save();
    },
    finish(repo, pr, sha, outcome) {
      rows[key(repo, pr)] = { sha, head: rows[key(repo, pr)]?.head, state: "done", outcome, at: new Date().toISOString() };
      save();
    },
    // Busy or unreachable: keep the SHA un-reviewed so the next poll tries again.
    // A failure waits longer every time and eventually stops. Without this, one reliably failing pull request is retried
    // every poll for the whole of maxAgeMinutes, holding the single worker between attempts.
    retry(repo, pr, sha, reason) {
      const previous = rows[key(repo, pr)] || {};
      const attempts = Number(previous.sha === sha ? previous.attempts || 0 : 0) + 1;
      // 2, 5, 15, 60, 240 minutes, then repeat at 240: long enough that a wedged pull request costs a handful of attempts a
      // day instead of one every poll, short enough that a model box back from an outage is picked up the same morning.
      const minutes = [2, 5, 15, 60, 240][Math.min(attempts - 1, 4)];
      const state = attempts >= 8 ? "failed" : "retry";
      rows[key(repo, pr)] = {
        sha,
        head: rows[key(repo, pr)]?.head,
        state,
        reason,
        attempts,
        at: new Date().toISOString(),
        nextAt: state === "failed" ? null : new Date(Date.now() + minutes * 60000).toISOString(),
      };
      save();
    },

    // A row that is waiting out its backoff, or has given up, is not work to do this tick - unless the commit changed. A row
    // that exhausted its attempts was skipped forever, force-push included, so the ladder's own reset could never run: the
    // attempt count belongs to a commit, and a new commit is new work.
    due(repo, pr, sha) {
      const row = rows[key(repo, pr)];
      if (!row) return true;
      const sameCommit = (row.head ?? row.sha) === sha;
      // A row that exhausted its attempts is done with *that commit*, force-push or not: a new one is new work.
      if (row.state === "failed") return !sameCommit;
      // And a backoff belongs to the commit that failed: a push that lands while the old commit is waiting does not wait out its
      // delay. The cap still bounds a static commit, and a new commit re-arms it - that is per push, not per pull request, and it
      // is what "the attempt count belongs to a commit" means.
      if (row.state === "retry" && sameCommit && row.nextAt && Date.parse(row.nextAt) > Date.now()) return false;
      return true;
    },
    // The row was started before the clone, and a stale entry never runs: forget it rather than leave a "running" row for a review
    // that was skipped, so the next poll queues the current head with a fresh ladder.
    forget(repo, pr) {
      delete rows[key(repo, pr)];
      save();
    },
    all() {
      return rows;
    },
  };
}
