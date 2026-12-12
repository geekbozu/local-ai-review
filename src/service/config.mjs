// The service's own configuration file: read it, change one part of it, write it back.
//
// The management page and the API are the only writers, and they are not the poller: the poller re-reads the file each
// tick. A write is validated before it lands and then renamed into place, so a half-written or invalid file is never the
// one the poller reads — a bad edit has to leave the service running with the last good configuration.

import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateSettings } from "./settings.mjs";

export const FILE = "service.json";

export function readService(dir) {
  return JSON.parse(readFileSync(join(dir, FILE), "utf8"));
}

// mutate gets the raw file (not the merged defaults) and returns the file to write. Validation happens on the result, so
// a rejected edit changes nothing.
export function updateService(dir, mutate) {
  const raw = readService(dir);
  const next = mutate({ ...raw }) ?? raw;
  validateSettings(next, FILE);
  const path = join(dir, FILE);
  // 0600: this file carries every backend key, the agent runs as a non-root uid, and its only protection is the mode. The
  // rename into place used to hand an operator's `chmod 600` back to the world on the first edit from the page.
  writeFileSync(`${path}.tmp`, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  chmodSync(`${path}.tmp`, 0o600);
  renameSync(`${path}.tmp`, path);
  return validateSettings(next, FILE);
}

// Backends merge by name, and an empty key means "keep the one already there": the page never receives a key, so it sends
// an empty string when the field is left alone. null removes a backend.
export function mergeBackends(raw, patch) {
  const backends = { ...(raw.backends || {}) };
  for (const [name, backend] of Object.entries(patch)) {
    if (backend === null) {
      delete backends[name];
      continue;
    }
    const previous = backends[name] || {};
    const next = { ...previous, ...backend };
    // An empty key means "keep the stored one", which is safe while the address stays the same. Moving a backend to a new
    // address with the old key still attached hands the provider key to whoever controls that address. The panel is gated by a
    // bearer token, so this is not one request from any peer - but it is one request for anyone holding the token, and the agent
    // shares this container's loopback when the deployment gives it the network.
    // An omitted key means the same as an empty one - `{...previous, ...backend}` carries the stored key forward - so both have
    // to be refused when the address changes, or a patch that simply leaves the key out moves the provider key to a new host.
    const keepsStoredKey = backend.key === undefined || backend.key === "";
    // Moving an existing backend is the case worth refusing. A backend that is not there yet has no stored key to carry, and a
    // brand-new one with an address and no key is the admin page's own "add" form - refusing it made adding a backend impossible
    // unless you typed a key, which a `none` backend does not even need.
    const existing = previous.baseUrl !== undefined;
    if (existing && keepsStoredKey && backend.baseUrl !== undefined && backend.baseUrl !== previous.baseUrl) {
      throw new Error(`backends.${name}: changing baseUrl needs its key again; an empty key means "keep the stored one"`);
    }
    // An empty key means "keep the stored one", and a backend that never had one keeps nothing: leaving the empty string would
    // send `Authorization: Bearer ` to a server that needs no key.
    if (next.key === "") {
      if (previous.key) next.key = previous.key;
      else delete next.key;
    }
    backends[name] = next;
  }
  return backends;
}

// What the page is allowed to see. The key is never returned: the page says whether one is set, which is enough to know
// whether a backend works, and a field that round-trips a secret through a browser is a secret in a browser's history.
export function redact(settings) {
  const backends = {};
  for (const [name, backend] of Object.entries(settings.backends || {})) {
    backends[name] = { type: backend.type, baseUrl: backend.baseUrl || "", hasKey: Boolean(backend.key), sampling: backend.sampling || {} };
  }
  return {
    repos: settings.repos,
    model: settings.model,
    defaultBackend: settings.defaultBackend,
    backends,
    owners: settings.owners,
    trust: settings.trust,
    dryRun: settings.dryRun,
    pollSeconds: settings.pollSeconds,
    maxAgeMinutes: settings.maxAgeMinutes,
    timeBudgetMinutes: settings.timeBudgetMinutes,
    reviewTimeoutMinutes: settings.reviewTimeoutMinutes,
    boundary: settings.boundary,
    admin: { port: settings.admin.port },
    app: { id: settings.app.id, keyFile: settings.app.keyFile },
  };
}
