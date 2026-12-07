// Service settings.
//
// Deliberately not `.ai-review.json`: that file is written by the pull request under review, and this decides *whether*
// a pull request is reviewed at all. A PR that could widen its own allowlist would be reviewing itself in.

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const DEFAULTS = {
  repos: [], // owner/name, the repositories this service watches
  pollSeconds: 120,
  // Cards and boxes go quiet at their own pace; a PR older than this is dropped rather than reviewed late.
  maxAgeMinutes: 720,
  // The container the review runs in, and the runtime that holds it. "runsc" is gVisor; omit for the default runtime.
  // The model this deployment reviews with. Passed as AI_REVIEW_MODEL, which is the action input a workflow would
  // otherwise supply; a repository can still override it in .ai-review.json.
  model: null,
  // Review, but do not post. The findings land in /data/logs with the transcript, and the ledger records "dry" so the
  // same commit is still reviewed for real later.
  dryRun: false,
  // A review is not allowed to hold the queue forever. SmallTide spends 60-90 s per turn on this repository and the turn
  // cap alone permits ninety minutes; measured: a two-file review was still reading at 13 turns and 11 minutes when it
  // was stopped by hand. 0 leaves it to the action's own default.
  timeBudgetMinutes: 0,
  image: "ai-review:local",
  runtime: null, // null = Docker's default runtime (bwrap provides the boundary)
  workdir: "/data",
  // The host path to the same directory. The poller runs in a container and starts review containers through the host
  // daemon, so anything it mounts for a sibling has to be named by its host path. Mount /data at the same path in both
  // and this can stay as it is.
  dataHostPath: "/data",
  // Admin API: liveness, the ledger, and a way to force one review. A token is required with a port, because a container
  // has no useful loopback.
  admin: { port: null, token: null },
  app: { id: null, keyFile: "/data/app.pem" },
  // Accounts whose installation this service will serve: your user and your orgs. Empty means any installation, which is
  // what GitHub offers by default and what most deployments should narrow.
  owners: [],
  trust: { sameRepo: true, authors: [] },
};

export function loadSettings(dir = process.env.AI_REVIEW_DATA || "/data") {
  const file = join(dir, "service.json");
  if (!existsSync(file)) throw new Error(`no service settings at ${file}`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err.message}`);
  }
  const settings = {
    ...DEFAULTS,
    ...raw,
    app: { ...DEFAULTS.app, ...(raw.app || {}) },
    trust: { ...DEFAULTS.trust, ...(raw.trust || {}) },
    admin: { ...DEFAULTS.admin, ...(raw.admin || {}) },
  };
  validate(settings, file);
  return settings;
}

function validate(s, file) {
  if (!Array.isArray(s.repos) || !s.repos.length) throw new Error(`${file}: repos must be a non-empty array of owner/name`);
  for (const repo of s.repos) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`${file}: repos entry ${JSON.stringify(repo)} is not owner/name`);
  }
  if (!Number.isInteger(s.pollSeconds) || s.pollSeconds < 10) throw new Error(`${file}: pollSeconds must be an integer of 10 or more`);
  if (!Number.isInteger(s.maxAgeMinutes) || s.maxAgeMinutes < 1) throw new Error(`${file}: maxAgeMinutes must be an integer of 1 or more`);
  if (!s.app.id) throw new Error(`${file}: app.id is required (the GitHub App's numeric id)`);
  if (!Array.isArray(s.owners) || s.owners.some((o) => typeof o !== "string" || !o.trim())) {
    throw new Error(`${file}: owners must be an array of account logins`);
  }
  if (!Array.isArray(s.trust.authors) || s.trust.authors.some((a) => typeof a !== "string" || !a.trim())) {
    throw new Error(`${file}: trust.authors must be an array of logins`);
  }
  if (typeof s.dryRun !== "boolean") throw new Error(`${file}: dryRun must be true or false`);
  if (!Number.isFinite(s.timeBudgetMinutes) || s.timeBudgetMinutes < 0) throw new Error(`${file}: timeBudgetMinutes must be a number of minutes`);
  if (s.admin.port !== null && (!Number.isInteger(s.admin.port) || s.admin.port < 1 || s.admin.port > 65535)) {
    throw new Error(`${file}: admin.port must be null or a TCP port`);
  }
  if (s.admin.port !== null && !s.admin.token) {
    throw new Error(`${file}: admin.port needs admin.token; the port is reachable from the network`);
  }
  // A runtime the daemon does not have fails at `docker run`, one container per PR, which is the worst way to find out.
  s.runtime = s.runtime || null;
}
