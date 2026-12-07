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
    // Reviewed at this commit and finished: never again for the same SHA.
    done(repo, pr, sha) {
      const row = rows[key(repo, pr)];
      return Boolean(row && row.sha === sha && row.state === "done");
    },
    start(repo, pr, sha) {
      rows[key(repo, pr)] = { sha, state: "running", at: new Date().toISOString() };
      save();
    },
    // Nothing was attempted: the service could not resolve a model for this repository. The row remembers the model it
    // was blocked on, so the poll after it is quiet until the configuration actually changes.
    block(repo, pr, sha, reason, key) {
      rows[key(repo, pr)] = { sha, state: "blocked", reason, key, at: new Date().toISOString() };
      save();
    },
    blocked(repo, pr) {
      const row = rows[key(repo, pr)];
      return row && row.state === "blocked" ? row : null;
    },
    dryAt(repo, pr, sha) {
      const row = rows[key(repo, pr)];
      return Boolean(row && row.state === "dry" && row.sha === sha);
    },
    // Reviewed without posting: the commit is still unreviewed, so a later real run picks it up.
    dry(repo, pr, sha) {
      rows[key(repo, pr)] = { sha, state: "dry", at: new Date().toISOString() };
      save();
    },
    finish(repo, pr, sha, outcome) {
      rows[key(repo, pr)] = { sha, state: "done", outcome, at: new Date().toISOString() };
      save();
    },
    // Busy or unreachable: keep the SHA un-reviewed so the next poll tries again.
    retry(repo, pr, sha, reason) {
      rows[key(repo, pr)] = { sha, state: "retry", reason, at: new Date().toISOString() };
      save();
    },
    all() {
      return rows;
    },
  };
}
