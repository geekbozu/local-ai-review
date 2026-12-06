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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Number.isFinite(Number(ms)) ? Number(ms) : 3000));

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

const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// llama-swap swaps on demand and lists its whole catalogue at `/v1/models`, so listing proves nothing; its own
// `ensure` is a request that survives a swap. Unchanged by the gateway rules above: there is no second port to avoid.
const llamaSwap = ({ baseUrl, key, requestMs = REQUEST_MS, retryMs = 3000 }) => ({
  name: "llama-swap",
  describe: () => `llama-swap ${baseUrl}`,
  async ensure(model) {
    const deadline = Date.now() + BUDGET_MS;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (Date.now() > deadline) throw failure(`${model} never served a request within ${Math.max(1, Math.round(BUDGET_MS / 60000))} minutes`, true);
      const res = await request(
        `${baseUrl}/chat/completions`,
        {
          method: "POST",
          headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" },
          body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ok" }], temperature: 0 }),
        },
        requestMs,
      );
      if (res.ok) return;
      if (!notReady(res.status, res.text)) throw failure(`llama-swap refused ${model}: ${res.status} ${res.text.slice(0, 160)}`, false);
      await sleep(retryMs);
    }
    throw failure(`${model} never served a request after ${20} attempts`, true);
  },
});

const tiiny = ({ baseUrl, key, requestMs = REQUEST_MS, retryMs = 3000, budgetMs = BUDGET_MS, busyMs = BUSY_MS }) => {
  // The management API is the gateway: `/api/v1/...` for management, `/v1/...` for inference, same origin and same key.
  const origin = new URL(baseUrl).origin;
  const headers = { ...(key ? { authorization: `Bearer ${key}` } : {}) };
  const call = (path, init = {}) => request(`${origin}${path}`, { ...init, headers }, requestMs);

  const resident = async () => {
    const res = await call("/api/v1/models/running");
    if (!res.ok) throw failure(`tiiny said ${res.status} listing running models: ${res.text.slice(0, 160)}`, notReady(res.status, res.text));
    const body = json(res.text);
    if (!body) throw failure(`tiiny answered /models/running with something that is not JSON: ${res.text.slice(0, 120)}`, false);
    // `.running` is the id list; `.instances.running` carries the per-instance detail (port, active_request_count).
    return (body.instances?.running || []).filter((i) => i?.model_id);
  };

  // What the gateway will actually route to. `/api/v1/models/running` reports a model "running" a second or two before
  // the gateway accepts requests for it, so this is the gate that matters.
  const served = async (model) => {
    const res = await call("/v1/models");
    if (!res.ok) return false;
    const ids = (json(res.text)?.data || []).map((m) => m?.id).filter(Boolean);
    return ids.includes(model);
  };

  const isUp = async () => {
    const res = await request(`${origin}/health`, {}, requestMs);
    // No key on this one: it answers 200 with a status, or 502 while the device is locked after a power cycle.
    return { up: res.ok, locked: /502|bad gateway/i.test(`${res.status} ${res.text}`) };
  };

  const stop = async (id) => call(`/api/v1/models/${encodeURIComponent(id)}/stop`, { method: "POST" });

  return {
    name: "tiiny",
    describe: () => `tiiny ${origin}`,
    async ensure(model) {
      const deadline = Date.now() + budgetMs;
      const { up, locked } = await isUp();
      if (locked) {
        // A locked device answers 502 to everything and clears only when someone unlocks it. Retrying burns the budget for
        // nothing, so this is one skip with the reason in it.
        throw failure("the tiiny is locked (502); open TiinyOS or run `tiiny login`, then re-run", true);
      }
      if (!up) throw failure("the tiiny did not answer /health", true);

      let busiestSince = null;
      let launched = false;
      for (let attempt = 0; attempt < 240; attempt += 1) {
        if (Date.now() > deadline) throw failure(`${model} was not ready within ${Math.max(1, Math.round(budgetMs / 60000))} minutes`, true);

        const instances = await resident();
        const mine = instances.find((i) => i.model_id === model || i.fullname === model);

        if (mine && mine.status === "running" && (mine.progress === undefined || mine.progress >= 100)) {
          if (await served(model)) return;
          // Loaded but not listed: the gateway is still settling. Wait rather than relaunch.
          await sleep(Math.max(retryMs, 2000));
          continue;
        }

        if (!mine && !launched) {
          const busy = instances.filter((i) => Number(i.active_request_count || 0) > 0);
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
            const evict = Array.isArray(plan.model_id) ? plan.model_id.filter(Boolean) : [];
            if (plan.unload_required && !evict.length) {
              throw failure(`${model} does not fit on this box and nothing can be unloaded to make room`, false);
            }
            for (const id of evict) {
              const res = await stop(id);
              if (!res.ok && !/404/.test(String(res.status))) {
                throw failure(`tiiny said ${res.status} unloading ${id}: ${res.text.slice(0, 120)}`, notReady(res.status, res.text));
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
  return kind === "tiiny" ? tiiny({ baseUrl: base, key, requestMs, retryMs, budgetMs, busyMs }) : llamaSwap({ baseUrl: base, key, requestMs, retryMs });
}
