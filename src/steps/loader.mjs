// Getting a model ready to answer.
//
// The action assumes an OpenAI-compatible endpoint already serves the model named in config. On a box that keeps one
// model resident that assumption is false: the server answers 404 until something loads the model, and the request that
// "fails" is indistinguishable from a model that produced nothing. Measured: a run spent 319 s and returned one
// `500 server is shutting down`, and it scored as a model that found nothing.
//
// What the deployment may name is the KIND of backend. It may not name a host: the management API is the origin of the
// deployment's `base-url`, which comes from the environment. A configuration file is written by the pull request under
// review, and a host in it would let a branch point this code at its own server with the endpoint key attached.
//
// No adapter returns anything the review uses beyond readiness. Each error carries `environmental`, which the run turns
// into a skip when true and a failure when false: a box that is down is not a bad review.

const kinds = ["none", "tiiny", "llama-swap"];

// Per request. Without it a management endpoint that accepts connections and never answers stalls every poll for
// undici's long default, and the run hangs inside "loading" for hours.
const REQUEST_MS = 30000;
// A whole load, not one request. 90 polls against a slow endpoint is still a hung run.
const BUDGET_MS = 6 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const failure = (message, environmental) => Object.assign(new Error(message), { environmental });

// "The box is not serving this model" as opposed to "the box answered and said no". The first is a skip; the second is
// a misconfiguration and belongs in a red build.
// "The box is not serving this model" as opposed to "the box answered and said no". The first is a skip; the second is
// a misconfiguration and belongs in a red build. A timeout is the first: an endpoint that accepts a connection and then
// says nothing is down, not wrong.
const notReady = (status, text) => /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|fetch failed|socket hang up|aborted|timed out|timeout|5\d\d|shutting down|not loaded|loading|out of memory/i.test(`${status} ${text}`);

const request = async (url, init = {}, requestMs = REQUEST_MS) => {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(requestMs) });
    return { ok: res.ok, status: res.status, text: await res.text() };
  } catch (err) {
    // A timeout or a refused connection is the box, not the model.
    return { ok: false, status: 0, text: String(err?.message || err) };
  }
};

// One tiny completion: the point is that the backend answered, not what it said. A model can be listed as running for a
// second or two before it will serve, and the first real request pays for that otherwise.
const warm = async (baseUrl, key, model, requestMs, retryMs) => {
  const deadline = Date.now() + BUDGET_MS;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (Date.now() > deadline) throw failure(`${model} never served a request within ${BUDGET_MS / 60000} minutes`, true);
    const res = await request(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ok" }], temperature: 0 }),
    }, requestMs);
    if (res.ok) return;
    if (!notReady(res.status, res.text)) {
      throw failure(`the backend refused a request for ${model}: ${res.status} ${res.text.slice(0, 160)}`, false);
    }
    await sleep(retryMs);
  }
  throw failure(`${model} never served a request after being reported ready`, true);
};

const tiiny = ({ baseUrl, key, requestMs, retryMs }) => {
  // The management API is the same host as the inference endpoint: tiiny serves `/api/v1/...` beside `/v1/...`.
  const origin = new URL(baseUrl).origin;
  const headers = { ...(key ? { authorization: `Bearer ${key}` } : {}) };

  const running = async () => {
    const res = await request(`${origin}/api/v1/models/running`, { headers }, requestMs);
    if (!res.ok) throw failure(`tiiny said ${res.status} listing running models: ${res.text.slice(0, 160)}`, notReady(res.status, res.text));
    try {
      return (JSON.parse(res.text).running || []).filter(Boolean);
    } catch {
      throw failure(`tiiny answered with something that is not a model list: ${res.text.slice(0, 120)}`, false);
    }
  };

  return {
    name: "tiiny",
    describe: () => `tiiny ${origin}`,
    async ensure(model) {
      const deadline = Date.now() + BUDGET_MS;
      const resident = (await running()).includes(model);
      if (!resident) {
        const res = await request(`${origin}/api/v1/models/${encodeURIComponent(model)}/launch`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ model_id: model }),
        });
        if (!res.ok) throw failure(`tiiny said ${res.status} launching ${model}: ${res.text.slice(0, 160)}`, notReady(res.status, res.text));
      }
      // Poll rather than assume how long a load takes; the box says when it is done.
      for (let attempt = 0; attempt < 90; attempt += 1) {
        if ((await running()).includes(model)) break;
        if (attempt === 89 || Date.now() > deadline) throw failure(`${model} never appeared as running on tiiny within ${BUDGET_MS / 60000} minutes`, true);
        await sleep(retryMs);
      }
      await warm(baseUrl, key, "default", requestMs, retryMs);
    },
  };
};

const llamaSwap = ({ baseUrl, key, requestMs, retryMs }) => ({
  name: "llama-swap",
  describe: () => `llama-swap ${baseUrl}`,
  // Swaps on demand: it kills the resident server to make room, so the first request of a sweep arrives mid-swap. The
  // retry loop is the whole adapter.
  async ensure(model) {
    await warm(baseUrl, key, model, requestMs, retryMs);
  },
});

const none = { name: "none", describe: () => "none", async ensure() {} };

export { kinds };

// Validation lives with the adapters, so an unknown kind is rejected where the kinds are listed.
export function loader({ kind = "none", baseUrl, key, requestMs, retryMs = 3000 } = {}) {
  if (!kinds.includes(kind)) throw failure(`loader.kind must be one of ${kinds.join(", ")}; got ${JSON.stringify(kind)}`, false);
  if (kind === "none") return none;
  if (!baseUrl) throw failure("a loader needs AI_REVIEW_BASE_URL: it is where the backend lives", false);
  return kind === "tiiny"
    ? tiiny({ baseUrl: String(baseUrl).replace(/\/$/, ""), key, requestMs, retryMs })
    : llamaSwap({ baseUrl: String(baseUrl).replace(/\/$/, ""), key, requestMs, retryMs });
}
