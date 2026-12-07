// Getting a model ready to answer.
//
// The action assumes an OpenAI-compatible endpoint already serves the model named in config. On a box that keeps one
// model resident that assumption is false: it answers 404 until something loads the model, and that failure is
// indistinguishable from a model that produced nothing. Measured: a run spent 319 s and returned one
// `500 server is shutting down`, and it scored as a model that found nothing.
//
// Two rules shape this file.
//
// **Gateway only.** Every call goes to the deployment's `AI_REVIEW_BASE_URL` origin. A model's own container listens on a
// port that moves with every load, needs no authentication, and is nobody's promised interface — depending on it would
// make the least stable surface the one we rely on, and would route around the key. Readiness comes from the gateway's
// own statements: `models/running` says what is loaded, `/v1/models` says what the gateway will actually serve.
//
// **Idle-gated eviction.** A Tiiny is also somebody's assistant. Eviction happens only when every resident instance has
// `active_request_count === 0`, and only for the models `unload_candidate` names. A box that is mid-generation makes the
// review skip, not interrupt.
//
// What the deployment may name is the KIND of backend. It may not name a host: a configuration file is written by the
// pull request under review, and a host in it would point this code at a server the branch chose, with the endpoint key
// attached.

const kinds = ["none", "tiiny", "llama-swap"];

// Per request. Without it a management endpoint that accepts connections and never answers stalls every poll for
// undici's long default, and the run hangs inside "loading" for hours.
const REQUEST_MS = 30000;
// A whole load, not one request. 90 polls against a slow endpoint is still a hung run.
const BUDGET_MS = 6 * 60 * 1000;
// How long to wait for somebody else's generation to finish before giving up for this run.
const BUSY_MS = 60 * 1000;

// A missing interval must not become a busy loop: sleep(undefined) is setTimeout(undefined) === 1 ms.
// A budget under a minute is a test's budget, and both loaders reported it as "1 minutes" — the number an operator
// reads was not the number that elapsed. Measured, and reported by the review of this very change.
export const describeBudget = (ms) => {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
};

const sleep = (ms) => {
  const n = Number(ms);
  return new Promise((resolve) => setTimeout(resolve, n > 0 ? n : 3000));
};

const failure = (message, environmental) => Object.assign(new Error(message), { environmental });

// "The box is not serving this model" as opposed to "the box answered and said no". The first is a skip; the second is
// a misconfiguration and belongs in a red build. A timeout is the first: an endpoint that accepts a connection and then
// says nothing is down, not wrong.
const notReady = (status, text) =>
  /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|fetch failed|socket hang up|aborted|timed out|timeout|5\d\d|shutting down|not loaded|loading|out of memory/i.test(
    `${status} ${text}`,
  );

const request = async (url, init = {}, requestMs = REQUEST_MS) => {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(requestMs) });
    return { ok: res.ok, status: res.status, text: await res.text() };
  } catch (err) {
    // A timeout or a refused connection is the box, not the model.
    return { ok: false, status: 0, text: String(err?.message || err) };
  }
};

// Idle is the number 0 and nothing else. `null`, a missing field, `""`, `"0"` and any other encoding are unknown, and
// an unknown box must never be evicted — `Number(null)` and `Number("")` are both 0, which is how a nullable field reads
// as idle. Two copies of this predicate is how one of them got it wrong; there is one.
const busyInstance = (i) => !(typeof i?.active_request_count === "number" && i.active_request_count === 0);

const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// llama-swap swaps on demand and lists its whole catalogue at `/v1/models`, so listing proves nothing; its own
// `ensure` is a request that survives a swap. Unchanged by the gateway rules above: there is no second port to avoid.
const llamaSwap = ({ baseUrl, key, requestMs = REQUEST_MS, retryMs = 3000, budgetMs = BUDGET_MS }) => ({
  name: "llama-swap",
  describe: () => `llama-swap ${baseUrl}`,
  async ensure(model) {
    const deadline = Date.now() + budgetMs;
    // The deadline is the bound, not a fixed attempt count. Twenty three-second attempts is about a minute, which is the
    // same order as a cold load — measured: a one-token request against a just-started model answered after 85 s. A cold
    // box and a wedged one read identically, and the first review after any idle period failed as a green skip.
    let last = "no response";
    for (;;) {
      if (Date.now() >= deadline) {
        throw failure(
          `${model} was not serving within ${describeBudget(budgetMs)}; last answer: ${last}`,
          true,
        );
      }
      const res = await request(
        `${baseUrl}/chat/completions`,
        {
          method: "POST",
          headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" },
          body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ok" }] }),
        },
        requestMs,
      );
      if (res.ok) return;
      if (!notReady(res.status, res.text)) throw failure(`llama-swap refused ${model}: ${res.status} ${res.text.slice(0, 160)}`, false);
      // Carry what the box said. Without it a proxy 502, {"busy":true} and a refused launch are the same log line.
      last = `${res.status} ${res.text.replace(/\s+/g, " ").slice(0, 160)}`;
      await sleep(retryMs);
    }
  },
});

const tiiny = ({ baseUrl, key, requestMs = REQUEST_MS, retryMs = 3000, budgetMs = BUDGET_MS, busyMs = BUSY_MS }) => {
  // The management API is the gateway: `/api/v1/...` for management, `/v1/...` for inference, same origin and same key.
  const origin = new URL(baseUrl).origin;
  const headers = { ...(key ? { authorization: `Bearer ${key}` } : {}) };
  const call = (path, init = {}) =>
    request(`${origin}${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } }, requestMs);

  const resident = async () => {
    const res = await call("/api/v1/models/running");
    if (!res.ok) throw failure(`tiiny said ${res.status} listing running models: ${res.text.slice(0, 160)}`, notReady(res.status, res.text));
    const body = json(res.text);
    if (!body) throw failure(`tiiny answered /models/running with something that is not JSON: ${res.text.slice(0, 120)}`, false);
    // `.instances.running` carries the per-instance detail; `.running` is only the id list. A firmware that renames or
    // reshapes this must not read as "nothing is running" — that is how eviction would stampede — so an unusable list is
    // a skip, not an empty box. Instances without a `model_id` are kept: they still count as busy.
    const list = body.instances?.running;
    if (!Array.isArray(list)) throw failure("tiiny answered /models/running without an instance list", true);
    return list.filter(Boolean);
  };

  // What the gateway will actually route to. `/api/v1/models/running` reports a model "running" a second or two before
  // the gateway accepts requests for it, so this is the gate that matters.
  const served = async (model) => {
    const res = await call("/v1/models");
    if (!res.ok) return false;
    const ids = (json(res.text)?.data || []).map((m) => m?.id).filter(Boolean);
    return ids.includes(model);
  };

  // A locked device (power cycle, not yet unlocked) answers 502 to everything and clears only when someone unlocks it,
  // so it is worth one call to say so. A firmware without /health answers 404 and that must not stop the run.
  const locked = async () => {
    const res = await request(`${origin}/health`, {}, requestMs);
    return res.status === 502;
  };

  const stop = async (id) => call(`/api/v1/models/${encodeURIComponent(id)}/stop`, { method: "POST" });

  return {
    name: "tiiny",
    describe: () => `tiiny ${origin}`,
    async ensure(model) {
      const deadline = Date.now() + budgetMs;
      if (await locked()) {
        // Retrying burns the budget for nothing: a locked device clears only when somebody unlocks it.
        throw failure("the tiiny is locked (502); open TiinyOS or run `tiiny login`, then re-run", true);
      }

      let busiestSince = null;
      let launched = false;
      for (let attempt = 0; attempt < 240; attempt += 1) {
        if (Date.now() > deadline) throw failure(`${model} was not ready within ${describeBudget(budgetMs)}`, true);

        const instances = await resident();
        const mine = instances.find((i) => i.model_id === model || i.fullname === model);

        if (mine && mine.status === "running" && (mine.progress === undefined || mine.progress >= 100)) {
          if (await served(model)) return;
          // Loaded but not listed: the gateway is still settling. Wait rather than relaunch.
          await sleep(Math.max(retryMs, 2000));
          continue;
        }

        if (!mine && !launched) {
          // Absent is not zero. A firmware that stops reporting the field would otherwise look idle, and eviction would
          // interrupt whatever is generating — the one thing this adapter promises never to do.
          const busy = instances.filter(busyInstance);
          if (!busy.length) busiestSince = null;
          if (busy.length) {
            // Somebody is generating. Never evict mid-generation; give them a bounded chance to finish, then skip.
            busiestSince = busiestSince ?? Date.now();
            if (Date.now() - busiestSince > busyMs) {
              throw failure(
                `the tiiny is serving ${busy.map((i) => i.model_id).join(", ")} and was not free after ${Math.round(busyMs / 1000)} s; not evicting a model mid-generation`,
                true,
              );
            }
            await sleep(Math.max(retryMs, 1000));
            continue;
          }

          // Does it fit, and what has to go if not?
          const candidate = await call(`/api/v1/models/${encodeURIComponent(model)}/unload_candidate`);
          if (candidate.ok) {
            const plan = json(candidate.text) || {};
            // The device answers `model_id: []` today; another build may answer a string, or name the list differently.
            const named = plan.model_id ?? plan.models ?? plan.candidates;
            const evict = (Array.isArray(named) ? named : named ? [named] : []).filter((id) => typeof id === "string" && id);
            // Only an explicit "cannot make room" is a hard failure. An unreadable plan is not evidence of anything, so we
            // launch and let the device say whether it fits.
            if (plan.unload_required && !evict.length && plan.message && /cannot|insufficient|not enough|does not fit/i.test(plan.message)) {
              throw failure(`${model} does not fit on this box: ${String(plan.message).slice(0, 140)}`, false);
            }
            for (const id of evict) {
              // The plan took a round trip to fetch; somebody may have started a generation since. Look again, and abandon
              // the load entirely if so — waiting would mean evicting them later anyway.
              const now = await resident();
              const taken = now.filter(busyInstance);
              if (taken.length) {
                throw failure(
                  `the tiiny started serving ${taken.map((i) => i.model_id).join(", ")} while planning the load; not evicting`,
                  true,
                );
              }
              const res = await stop(id);
              if (!res.ok && !/404/.test(String(res.status))) {
                const inUse = /in use|busy|generat|active/i.test(res.text);
                throw failure(
                  `tiiny said ${res.status} unloading ${id}: ${res.text.slice(0, 120)}`,
                  inUse || notReady(res.status, res.text),
                );
              }
            }
          }

          const launch = await call(`/api/v1/models/${encodeURIComponent(model)}/launch`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ model_id: model }),
          });
          if (!launch.ok) throw failure(`tiiny said ${launch.status} launching ${model}: ${launch.text.slice(0, 160)}`, notReady(launch.status, launch.text));
          launched = true;
        }

        await sleep(retryMs);
      }
      throw failure(`${model} was never reported running by the tiiny`, true);
    },
  };
};

const none = { name: "none", describe: () => "none", async ensure() {} };

export { kinds };

// Validation lives with the adapters, so an unknown kind is rejected where the kinds are listed.
export function loader({ kind = "none", baseUrl, key, requestMs, retryMs, budgetMs, busyMs } = {}) {
  if (!kinds.includes(kind)) throw failure(`loader.kind must be one of ${kinds.join(", ")}; got ${JSON.stringify(kind)}`, false);
  if (kind === "none") return none;
  if (!baseUrl) throw failure("a loader needs AI_REVIEW_BASE_URL: it is where the backend lives", false);
  const base = String(baseUrl).replace(/\/$/, "");
  return kind === "tiiny" ? tiiny({ baseUrl: base, key, requestMs, retryMs, budgetMs, busyMs }) : llamaSwap({ baseUrl: base, key, requestMs, retryMs, budgetMs });
}
