// Getting a model ready to answer.
//
// The action assumes an OpenAI-compatible endpoint already serves the model named in config. On a box that keeps one
// model resident that assumption is false: the server answers 404 until something loads the model, and the request that
// "fails" is indistinguishable from a model that produced nothing. Measured: a sweep spent 319 s on a run that returned a
// single 500, and it scored as a model that found nothing.
//
// So the deployment names its backend in config and this file makes that backend ready. `none` is the default and does
// nothing, which is correct for any endpoint that serves everything it has.
//
// What an adapter may return: `samplerDefaults`, and nothing else. It may not redirect the endpoint — a backend's direct
// address is the config's `base-url`, and a per-model port is an implementation detail of the server, not a fact the
// review should learn.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Failures that mean "the box is down or busy", which the review treats as environmental rather than a bad review.
const unreachable = (status, text) => /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|5\d\d|shutting down|not loaded|loading/i.test(`${status} ${text}`);

const tiiny = ({ managementUrl, key, baseUrl, settleMs = 12000 }) => {
  const management = String(managementUrl).replace(/\/$/, "");
  const headers = { ...(key ? { authorization: `Bearer ${key}` } : {}) };

  const running = async () => {
    const res = await fetch(`${management}/api/v1/models/running`, { headers });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`tiiny said ${res.status} listing running models: ${text.slice(0, 160)}`), { environmental: unreachable(res.status, text) });
    return (JSON.parse(text).running || []).filter(Boolean);
  };

  // One tiny completion against the direct endpoint: a model can be listed as running for a second or two before the
  // backend will serve it, and the first real request pays for that otherwise.
  const warm = async (signal) => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const res = await fetch(`${String(baseUrl).replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ model: "default", max_tokens: 1, messages: [{ role: "user", content: "ok" }], temperature: 0 }),
        signal,
      }).catch((err) => ({ ok: false, status: 0, text: async () => String(err.message || err) }));
      if (res.ok) {
        await res.text();
        return;
      }
      const text = await res.text();
      if (!unreachable(res.status, text)) {
        throw Object.assign(new Error(`tiiny refused the first request: ${res.status} ${text.slice(0, 160)}`), { environmental: false });
      }
      await sleep(3000);
    }
    throw Object.assign(new Error("tiiny accepted the launch but never served a request"), { environmental: true });
  };

  return {
    name: "tiiny",
    describe: () => `tiiny ${management}`,
    async ensure(model, { signal } = {}) {
      const already = (await running()).includes(model);
      if (!already) {
        const res = await fetch(`${management}/api/v1/models/${encodeURIComponent(model)}/launch`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ model_id: model }),
          signal,
        });
        const text = await res.text();
        if (!res.ok) throw Object.assign(new Error(`tiiny said ${res.status} launching ${model}: ${text.slice(0, 160)}`), { environmental: unreachable(res.status, text) });
      }
      // Poll without assuming how long a load takes: the box reports when it is done.
      for (let attempt = 0; attempt < 90; attempt += 1) {
        if ((await running()).includes(model)) break;
        if (attempt === 89) throw Object.assign(new Error(`${model} never appeared as running`), { environmental: true });
        await sleep(5000);
      }
      if (!already) await sleep(settleMs);
      await warm(signal);
      return {};
    },
  };
};

// llama-swap swaps on demand, so readiness is "the model is listed and answers". It keeps one server resident and kills
// the previous one to make room, which is why the first request of a sweep can arrive mid-swap.
const llamaSwap = ({ baseUrl, key }) => ({
  name: "llama-swap",
  describe: () => `llama-swap ${baseUrl}`,
  async ensure(model, { signal } = {}) {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const res = await fetch(`${String(baseUrl).replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ok" }], temperature: 0 }),
        signal,
      }).catch((err) => ({ ok: false, status: 0, text: async () => String(err.message || err) }));
      if (res.ok) {
        await res.text();
        return {};
      }
      const text = await res.text();
      if (!unreachable(res.status, text)) {
        throw Object.assign(new Error(`llama-swap refused ${model}: ${res.status} ${text.slice(0, 160)}`), { environmental: false });
      }
      await sleep(3000);
    }
    throw Object.assign(new Error(`${model} was never serving on llama-swap`), { environmental: true });
  },
});

const none = { name: "none", describe: () => "none", async ensure() {} };

export const kinds = ["none", "tiiny", "llama-swap"];

// Validation lives with the adapters: an unknown kind is a config error, and a kind that needs a field says which.
export function loader({ kind = "none", managementUrl, key, baseUrl, settleMs } = {}) {
  if (!kinds.includes(kind)) throw new Error(`loader.kind must be one of ${kinds.join(", ")}; got ${JSON.stringify(kind)}`);
  if (kind === "tiiny") {
    if (!managementUrl) throw new Error("loader.kind tiiny needs loader.managementUrl: the management API, not the inference endpoint");
    return tiiny({ managementUrl, key, baseUrl, settleMs });
  }
  if (kind === "llama-swap") return llamaSwap({ baseUrl, key });
  return none;
}
