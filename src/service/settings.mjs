// Service settings.
//
// Deliberately not `.ai-review.json`: that file is written by the pull request under review, and this decides *whether*
// a pull request is reviewed at all. A PR that could widen its own allowlist would be reviewing itself in.

import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const DEFAULTS = {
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
  // Review, but do not post. The findings land in /data/logs with the transcript, and the ledger records "dry" so the
  // same commit is still reviewed for real later.
  // The agent trace, kept after a review so "why did it say that" has an answer a week later. Age first, then count.
  sessions: { days: 30, max: 100 },
  dryRun: false,
  // A container that never exits blocks the only worker there is, and a PR controls maxTurns and its own time budget.
  // The bound is the poller's: 0 means no bound, which is only sane when a person is watching.
  reviewTimeoutMinutes: 120,
  // A review is not allowed to hold the queue forever. SmallTide spends 60-90 s per turn on this repository and the turn
  // cap alone permits ninety minutes; measured: a two-file review was still reading at 13 turns and 11 minutes when it
  // was stopped by hand. 0 leaves it to the action's own default.
  timeBudgetMinutes: 0,
  // What holds the agent in, inside this container. The deployment names the one it provides:
  //   none       a trusted machine: no fence, and the config has to say so on purpose
  //   bwrap      bubblewrap around the agent (the default, and what the action does on a runner)
  //   container  this container itself runs under gVisor (`docker run --runtime=runsc`), so nothing inner is needed
  sandbox: "bwrap",

  // The review runs in its own container, so the service never holds the checkout and the agent never shares the
  // service's filesystem or its network. `image` is that container: pi, bubblewrap, ripgrep. `runtime: "runsc"` makes
  // gVisor the boundary instead of the container's default runtime.
  image: "ai-review-eval:latest",
  runtime: null,
  // The host path of /data, for the sibling container's mounts, and the host path mounted at /action:ro.
  dataHostPath: null,
  source: null,
  // The review container's network. It must NOT be the poller's: containers on the default bridge reach each other by IP,
  // and the admin port is bound on every interface inside the poller, so a sibling could drive /config, /state and
  // /sessions from pull-request-controlled instructions. Measured, not assumed: a fresh container on the default bridge got
  // {"ok":true,...} from the poller's container IP on :8080. The service creates this network at start if it is missing.
  network: "ai-review-net",
  workdir: "/data",
  // Admin API: liveness, the configuration, and a way to force one review. There is no authentication here on purpose:
  // whoever can reach this port can already read the App key from the volume, so a token would be decoration. Put it
  // behind whatever the network provides — a proxy, a private network — and do not publish the port.
  admin: { port: null },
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
  return validateSettings(raw, file);
}

// Defaults, then the file, then the nested objects merged field by field. Exported because the admin API validates an
// edit before it writes it: the same rules decide whether a file is loadable and whether a write is allowed.
export function validateSettings(raw, label = "service.json") {
  const settings = {
    ...DEFAULTS,
    ...raw,
    app: { ...DEFAULTS.app, ...(raw.app || {}) },
    trust: { ...DEFAULTS.trust, ...(raw.trust || {}) },
    admin: { ...DEFAULTS.admin, ...(raw.admin || {}) },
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
  if (!Array.isArray(s.trust.authors) || s.trust.authors.some((a) => typeof a !== "string" || !a.trim())) {
    throw new Error(`${file}: trust.authors must be an array of logins`);
  }
  if (typeof s.dryRun !== "boolean") throw new Error(`${file}: dryRun must be true or false`);
  if (!Number.isInteger(s.sessions?.days) || s.sessions.days < 1) throw new Error(`${file}: sessions.days must be an integer of 1 or more`);
  if (!Number.isInteger(s.sessions?.max) || s.sessions.max < 1) throw new Error(`${file}: sessions.max must be an integer of 1 or more`);
  if (!Number.isFinite(s.reviewTimeoutMinutes) || s.reviewTimeoutMinutes < 0) {
    throw new Error(`${file}: reviewTimeoutMinutes must be a number of minutes, 0 for none`);
  }
  if (!["none", "bwrap", "container"].includes(s.sandbox)) {
    throw new Error(`${file}: sandbox must be none, bwrap or container`);
  }
  if (typeof s.image !== "string" || !s.image.trim()) throw new Error(`${file}: image is required (the review container's image)`);
  if (s.runtime !== null && !["runsc", "runc"].includes(s.runtime)) throw new Error(`${file}: runtime must be null, "runc" or "runsc"`);
  if (s.source !== null && (typeof s.source !== "string" || !s.source)) throw new Error(`${file}: source must be a host path or null`);
  if (s.dataHostPath !== null && (typeof s.dataHostPath !== "string" || !s.dataHostPath)) {
    throw new Error(`${file}: dataHostPath must be a host path or null`);
  }
  if (typeof s.network !== "string" || !s.network.trim()) throw new Error(`${file}: network is required`);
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
