// The admin API and the page that drives it.
//
// A service in a container with no way in is a service you debug through `docker logs` and restart by hand. This is what
// avoids that: status, the configuration, and a way to force one review so the whole path can be exercised without
// waiting for somebody to open a pull request.
//
// A bearer token, required whenever a port is set. "The network in front of this is the auth" holds for a peer on the
// network and fails for a process inside this container - which is what the agent is, sharing loopback with this server.
// The token comes from AI_REVIEW_ADMIN_TOKEN, is never passed to the review child, and a missing one is a startup error.

import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { mergeBackends, redact, updateService } from "./config.mjs";
import { listSessions, readSession } from "./sessions.mjs";

// After this many wrong tokens from one address, that address is refused for the cooldown - whatever it sends next, including
// the right token. A guess is a request that comes back 401; ten of them in a cooldown is not an operator mistyping. This is
// not a boundary: with `agentNetwork: "full"` the agent shares this network namespace, so the source address is the container's
// own and says nothing about who is asking. It is a rate limit, and the reason it earns its place is the guess budget it
// removes and the looping agent it stops.
const AUTH_FAILURES = 10;
const LOCKOUT_MS = 5 * 60_000;
// Bounded: one entry per source address seen failing, pruned by expiry, capped so a scan cannot grow the map without limit.
const LOCKOUT_SOURCES = 256;

const sameToken = (sent, expected) => {
  const a = Buffer.from(String(sent));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
};

const reply = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body, null, 2));
};

// A request body that never ends is a stuck connection; nothing here needs more than a repository list.
const body = (req) =>
  new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        req.destroy();
        reject(new Error("body too large"));
      }
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('body must be JSON: {"repo":"owner/name","pr":12}'));
      }
    });
    req.on("error", reject);
  });

// A run folder carries its own identity: repo, pull request and commit, written before the review starts.
const readMetaFile = (ioDir) => {
  try {
    return JSON.parse(readFileSync(`${ioDir}/run.json`, "utf8"));
  } catch {
    return {};
  }
};

// Everything the page may change, and nothing else. `app` and `image` are the deployment's, not the operator's: an
// App id is created in GitHub's UI and an image is pinned by whoever built it.
const EDITABLE = ["repos", "model", "defaultBackend", "dryRun", "pollSeconds", "maxAgeMinutes", "timeBudgetMinutes", "reviewTimeoutMinutes", "trust", "owners", "backends"];

export function admin({ getSettings, dir, reload, ledger, force, log = console.error, now = Date.now }) {
  // source address -> { failures, until }. `until` is the lockout's end; it is cleared, not extended, by a correct token.
  const attempts = new Map();
  const locked = (from) => {
    const seen = attempts.get(from);
    if (!seen) return 0;
    if (seen.until && seen.until > now()) return Math.ceil((seen.until - now()) / 1000);
    if (seen.until) attempts.delete(from);
    return 0;
  };
  const failed = (from) => {
    const seen = attempts.get(from) || { failures: 0, until: 0 };
    seen.failures += 1;
    if (seen.failures >= AUTH_FAILURES && !seen.until) {
      seen.until = now() + LOCKOUT_MS;
      // Once per lockout, not once per request: the log is for an operator reading it later.
      log(`admin: ${from} refused for ${Math.round(LOCKOUT_MS / 60000)} minutes after ${seen.failures} failed tokens`);
    }
    if (attempts.size >= LOCKOUT_SOURCES && !attempts.has(from)) {
      for (const [key, value] of attempts) if (!value.until || value.until <= now()) attempts.delete(key);
      if (attempts.size >= LOCKOUT_SOURCES) attempts.delete(attempts.keys().next().value);
    }
    attempts.set(from, seen);
  };

  const { port, token } = getSettings().admin;
  const page = readFileSync(new URL("./ui.html", import.meta.url), "utf8");

  const patch = (patchBody) => {
    const unknown = Object.keys(patchBody).filter((k) => !EDITABLE.includes(k));
    if (unknown.length) throw new Error(`${unknown.join(", ")} cannot be changed here`);
    // Validated by updateService, which writes nothing when the result would not load.
    const next = updateService(dir, (raw) => {
      const merged = { ...raw, ...patchBody };
      if (patchBody.backends) merged.backends = mergeBackends(raw, patchBody.backends);
      return merged;
    });
    reload?.();
    return redact(next);
  };

  const server = createServer((req, res) => {
    // One uncaught error in a handler - a transient EACCES, a run folder that vanished between a listing and a stat, a bug -
    // would otherwise end the process, and this process is also the poller with a review in flight. A request that cannot be
    // answered is a 500 for that request.
    try {
      return handle(req, res);
    } catch (err) {
      log(`admin: ${req.method} ${req.url} failed: ${err?.message || err}`);
      try {
        reply(res, 500, { error: String(err?.message || err) });
      } catch {}
    }
  });

  const handle = (req, res) => {
    const url = req.url.split("?")[0];

    // The page itself is not a secret - it is one static file, and the data behind it is what needs the token. A browser
    // cannot send a bearer token for an HTML document, so gating this would lock the page out of itself.
    if (req.method === "GET" && (url === "/" || url === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(page);
    }

    // Everything below is data. Settings refuse a port without a token, so `token` is only absent in a test that starts
    // this server directly.
    const sent = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    // Constant-time: the agent shares this container and could otherwise learn the token a byte at a time from timings.
    if (token) {
      const from = String(req.socket?.remoteAddress || "unknown");
      const wait = locked(from);
      if (wait) {
        res.setHeader("retry-after", String(wait));
        return reply(res, 429, { error: `too many wrong tokens; try again in ${wait}s` });
      }
      if (!sameToken(sent, token)) {
        failed(from);
        return reply(res, 401, { error: "missing or wrong bearer token" });
      }
      // A right token from a source that was not locked clears what it collected: the operator mistyped and recovered.
      attempts.delete(from);
    }

    if (req.method === "GET" && url === "/health") {
      const rows = Object.values(ledger.all());
      return reply(res, 200, {
        ok: true,
        repos: getSettings().repos.length,
        reviews: rows.filter((r) => r.state === "done").length,
        running: rows.filter((r) => r.state === "running").length,
        retrying: rows.filter((r) => r.state === "retry").length,
        blocked: rows.filter((r) => r.state === "blocked").length,
        dry: rows.filter((r) => r.state === "dry").length,
      });
    }

    if (req.method === "GET" && url === "/state") return reply(res, 200, ledger.all());

    if (req.method === "GET" && url === "/config") return reply(res, 200, redact(getSettings()));

    if (req.method === "GET" && url === "/sessions") {
      // A review in flight is listed too, so the page can show a trace while it is being written.
      const runs = {};
      const runsDir = join(getSettings().workdir, "runs");
      // Only "there is no runs folder yet" is expected. Anything else is a bug, and swallowing it here is how a
      // ReferenceError in this handler looked like "no sessions".
      let entries = [];
      try {
        entries = readdirSync(runsDir);
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
      for (const entry of entries) {
        const meta = readMetaFile(join(runsDir, entry, "io"));
        if (!meta.repo) continue;
        // A run that finishes between the listing and this stat deletes its own folder; that is the normal end of a review,
        // not an error, and an uncaught ENOENT here takes the request with it.
        try {
          runs[entry] = { ...meta, at: statSync(join(runsDir, entry)).mtime.toISOString() };
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
      return reply(res, 200, listSessions({ workdir: getSettings().workdir, runs }));
    }

    if (req.method === "GET" && url.startsWith("/sessions/")) {
      try {
        return reply(res, 200, readSession({ workdir: getSettings().workdir, id: decodeURIComponent(url.slice("/sessions/".length)) }));
      } catch (err) {
        return reply(res, 404, { error: err.message });
      }
    }

    if (req.method === "PUT" && url === "/repos") {
      return body(req)
        .then((asked) => {
          if (!Array.isArray(asked.repos) || asked.repos.some((r) => typeof r !== "string")) {
            return reply(res, 400, { error: 'body must be {"repos":["owner/name", …]}' });
          }
          return reply(res, 200, patch({ repos: asked.repos }));
        })
        .catch((err) => reply(res, 400, { error: err.message }));
    }

    if (req.method === "PATCH" && url === "/config") {
      return body(req)
        .then((asked) => reply(res, 200, patch(asked)))
        .catch((err) => reply(res, 400, { error: err.message }));
    }

    if (req.method === "POST" && url === "/review") {
      return body(req)
        .then(async (asked) => {
          const [owner, name] = String(asked.repo || "").split("/");
          const pr = Number(asked.pr);
          if (!owner || !name || !Number.isInteger(pr)) return reply(res, 400, { error: "repo (owner/name) and pr (integer) are required" });
          if (!getSettings().repos.includes(`${owner}/${name}`)) return reply(res, 400, { error: `${owner}/${name} is not a watched repository` });
          try {
            const outcome = await force({ repo: `${owner}/${name}`, pr });
            return reply(res, outcome.outcome === "busy" ? 409 : 200, outcome);
          } catch (err) {
            log(`[admin] forced review failed: ${err.message}`);
            return reply(res, 500, { error: err.message });
          }
        })
        .catch((err) => reply(res, 400, { error: err.message }));
    }

    return reply(res, 404, { error: "GET /, /health, /state, /config · PUT /repos · PATCH /config · POST /review" });
  };

  server.listen(port, "0.0.0.0", () => log(`[admin] listening on :${port}`));
  return server;
}
