// Service settings.
//
// Deliberately not `.ai-review.json`: that file is written by the pull request under review, and this decides *whether*
// a pull request is reviewed at all. A PR that could widen its own allowlist would be reviewing itself in.

import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export const DEFAULTS = {
  repos: [], // owner/name, the repositories this service watches
  pollSeconds: 120,
  // Cards and boxes go quiet at their own pace; a PR older than this is dropped rather than reviewed late.
  maxAgeMinutes: 720,
  // Where models live. A backend owns its address and its key, so neither a repository nor the deployment has to repeat
  // them: a model name carries the backend in front of it (`swap/qwen4`), and `defaultBackend` answers for a bare one.
  // type is the discrete kind the loader knows: llama-swap | tiiny | none.
  backends: {},
  defaultBackend: null,
  // The model this deployment reviews with, namespaced or bare. A repository can still name its own in .ai-review.json.
  model: null,
  // The agent trace, kept after a review so "why did it say that" has an answer a week later. Age first, then count.
  sessions: { days: 30, max: 100 },
  // Review, but do not post. The findings land in /data/logs with the transcript, and the ledger records "dry" so the
  // same commit is still reviewed for real later.
  dryRun: false,
  // A container that never exits blocks the only worker there is, and a PR controls maxTurns and its own time budget.
  // The bound is the poller's: 0 means no bound, which is only sane when a person is watching.
  reviewTimeoutMinutes: 120,
  // A review is not allowed to hold the queue forever. SmallTide spends 60-90 s per turn on this repository and the turn
  // cap alone permits ninety minutes; measured: a two-file review was still reading at 13 turns and 11 minutes when it
  // was stopped by hand. 0 leaves it to the review's own default.
  timeBudgetMinutes: 0,
  // What network the agent gets. "socket" gives it no interface at all and one unix socket as its only route out, which is
  // also what keeps the admin API unreachable from code written by a stranger. "full" shares this container's network, which
  // reaches the admin API too, and exists for a deployment whose repositories need to install things during a review.
  agentNetwork: "socket",
  // The runsc binary. It is usually mounted from the host, so its path is the deployment's to name rather than a version
  // baked into the image that would have to match this host's kernel.
  runscPath: "runsc",
  // The fence around the agent. gVisor is the technology; runsc is its runtime binary, and the service invokes it for the
  // one process that runs a pull request's code.
  //   gvisor  runsc gives the agent a user-space kernel and a bundle that mounts only the workspace and the run's io: no
  //           /data in its world to mask, no capability to grant, its own network. Needs runsc on the host.
  //   bwrap   bubblewrap inside this container. Needs SYS_ADMIN, SYS_PTRACE and unconfined seccomp; works everywhere
  //           those are permitted, which is the common case for a service container.
  //   There is no third value: an unfenced review is a capability, not a tolerance, and the dev seam for it is a function
  //   argument the deployment cannot reach.
  boundary: "gvisor",
  // Where the ledger, the run folders, sessions and logs live. Not a setting: it is the directory this process loaded
  // service.json from, because a second answer can disagree with the mount, and the fence masks exactly one path.
  workdir: "/data",

  // Admin API: liveness, the configuration, and a way to force one review. A port needs a token (`AI_REVIEW_ADMIN_TOKEN`),
  // because "the network is the auth" holds for a peer on the network and fails for a process inside this container.
  admin: { port: null, token: null },
  app: { id: null, keyFile: "/data/app.pem" },
  // Accounts whose installation this service will serve: your user and your orgs. Empty means any installation, which is
  // what GitHub offers by default and what most deployments should narrow.
  owners: [],
  // Serves every installation that installs the App. Explicit because the default - serve who I named - is the safe one.
  allowAnyInstallation: false,
  trust: { sameRepo: true, authors: [] },
};

// The caller decides where the state is: the entrypoint passes the mounted volume, a test passes its own directory. No
// environment variable, no flag, nothing a deployment can use to point the state away from the fence's mask.
export function loadSettings(dir = "/data") {
  const file = join(dir, "service.json");
  if (!existsSync(file)) throw new Error(`no service settings at ${file}`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err.message}`);
  }
  // The one place it is decided: where this file was found.
  return { ...validateSettings(raw, file), workdir: dir };
}

// Defaults, then the file, then the nested objects merged field by field. Exported because the admin API validates an
// edit before it writes it: the same rules decide whether a file is loadable and whether a write is allowed.
export function validateSettings(raw, label = "service.json") {
  // One directory, one answer. A key that moved the state elsewhere would be a key that also moved it out from behind the
  // fence's mask, and the service would be holding the App key in a directory the agent can read.
  if (raw.workdir !== undefined) {
    throw new Error(`${label}: workdir is not a setting; the state lives where service.json does`);
  }
  const settings = {
    ...DEFAULTS,
    ...raw,
    app: { ...DEFAULTS.app, ...(raw.app || {}) },
    trust: { ...DEFAULTS.trust, ...(raw.trust || {}) },
    admin: { ...DEFAULTS.admin, ...(raw.admin || {}) },
    sessions: { ...DEFAULTS.sessions, ...(raw.sessions || {}) },
  };
  validate(settings, label);
  return settings;
}

function validateBackends(s, file) {
  const kinds = ["llama-swap", "tiiny", "none"];
  if (typeof s.backends !== "object" || s.backends === null) throw new Error(`${file}: backends must be an object`);
  for (const [name, backend] of Object.entries(s.backends)) {
    if (!/^[\w.-]+$/.test(name)) throw new Error(`${file}: backend name ${JSON.stringify(name)} must be letters, digits, dot or dash`);
    if (!kinds.includes(backend.type)) {
      throw new Error(`${file}: backends.${name}.type must be one of ${kinds.join(", ")}`);
    }
    if (backend.type !== "none" && !backend.baseUrl) throw new Error(`${file}: backends.${name}.baseUrl is required`);
    if (backend.sampling !== undefined && (typeof backend.sampling !== "object" || backend.sampling === null)) {
      throw new Error(`${file}: backends.${name}.sampling must be an object of model settings`);
    }
  }
  if (s.defaultBackend !== null && !s.backends[s.defaultBackend]) {
    throw new Error(`${file}: defaultBackend ${JSON.stringify(s.defaultBackend)} is not in backends`);
  }
  // A namespaced model whose backend is missing fails the review it names, not the startup: the repository may be the one
  // naming it, and one repository's typo should not stop the poller.
  if (typeof s.model === "string" && s.model.includes("/")) {
    const [prefix] = s.model.split("/");
    if (!s.backends[prefix]) throw new Error(`${file}: model ${JSON.stringify(s.model)} names backend ${JSON.stringify(prefix)}, which is not configured`);
  }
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
  // GitHub has no per-App install allowlist: an App that can be installed anywhere will be installed by strangers. Naming the
  // accounts is the safe value and is therefore required; serving anyone is possible and has to be said in those words.
  if (!s.owners.length && s.allowAnyInstallation !== true) {
    throw new Error(
      `${file}: owners must name at least one account. To serve every installation, which means anyone who can install ` +
        `the App, set allowAnyInstallation: true`,
    );
  }
  if (!Array.isArray(s.trust.authors) || s.trust.authors.some((a) => typeof a !== "string" || !a.trim())) {
    throw new Error(`${file}: trust.authors must be an array of logins`);
  }
  if (typeof s.dryRun !== "boolean") throw new Error(`${file}: dryRun must be true or false`);
  if (!Number.isInteger(s.sessions?.days) || s.sessions.days < 1) throw new Error(`${file}: sessions.days must be an integer of 1 or more`);
  if (!Number.isInteger(s.sessions?.max) || s.sessions.max < 1) throw new Error(`${file}: sessions.max must be an integer of 1 or more`);
  if (!Number.isFinite(s.reviewTimeoutMinutes) || s.reviewTimeoutMinutes < 0) {
    throw new Error(`${file}: reviewTimeoutMinutes must be a number of minutes, 0 for none`);
  }
  if (typeof s.runscPath !== "string" || !s.runscPath.trim()) throw new Error(`${file}: runscPath must name the runsc binary`);
  if (!["socket", "full"].includes(s.agentNetwork)) {
    throw new Error(`${file}: agentNetwork must be "socket" or "full"; got ${JSON.stringify(s.agentNetwork)}`);
  }
  // The App's numeric id, not its slug: a token is minted with it as the JWT issuer, so a null one fails at the first API
  // call as "A JSON web token could not be decoded" instead of here.
  if (!Number.isInteger(s.app.id) || s.app.id <= 0) throw new Error(`${file}: app.id must be the GitHub App's numeric id`);
  // Not "none": an unfenced review is a development seam (`run({ sandbox: false })`), which a deployment cannot reach.
  if (!["gvisor", "bwrap"].includes(s.boundary)) {
    throw new Error(
      `${file}: boundary must be "gvisor" or "bwrap"; got ${JSON.stringify(s.boundary)}`,
    );
  }
  // The token is the environment's, and a port without one is not a port: startup fails rather than serving open.
  s.admin.token = process.env.AI_REVIEW_ADMIN_TOKEN || null;
  if (s.admin.port !== null && !s.admin.token) {
    throw new Error(`${file}: admin.port needs a token; set AI_REVIEW_ADMIN_TOKEN in the environment`);
  }
  if (!Number.isFinite(s.timeBudgetMinutes) || s.timeBudgetMinutes < 0) throw new Error(`${file}: timeBudgetMinutes must be a number of minutes`);
  if (s.admin.port !== null && (!Number.isInteger(s.admin.port) || s.admin.port < 1 || s.admin.port > 65535)) {
    throw new Error(`${file}: admin.port must be null or a TCP port`);
  }
  if (s.model !== null && typeof s.model !== "string") throw new Error(`${file}: model must be a string like "swap/qwen4"`);
  validateBackends(s, file);

}

// What the ledger records about a blocked row, so the poll after it can stay quiet. A hash, because the ledger is
// served by the admin API and the backends in it carry their keys: what matters is that a change happened, not what it
// was.
export function configFingerprint(s) {
  return createHash("sha256").update(JSON.stringify([s.backends, s.model, s.defaultBackend])).digest("hex").slice(0, 16);
}
