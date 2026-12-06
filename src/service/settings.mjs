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
  image: "ai-review:local",
  runtime: null, // null = Docker's default runtime (bwrap provides the boundary)
  workdir: "/data",
  app: { id: null, keyFile: "/data/app.pem" },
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
  if (!Array.isArray(s.trust.authors) || s.trust.authors.some((a) => typeof a !== "string" || !a.trim())) {
    throw new Error(`${file}: trust.authors must be an array of logins`);
  }
  // A runtime the daemon does not have fails at `docker run`, one container per PR, which is the worst way to find out.
  s.runtime = s.runtime || null;
}
