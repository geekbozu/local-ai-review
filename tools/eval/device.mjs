// Making a model available, where that is a thing.
//
// A normal OpenAI-compatible endpoint serves every model it has, so the runner needs to do nothing: the model id in the
// config is enough. The device this was built against keeps **one** model resident and answers 404 for any other, so it
// needs to be told to load one and then waited for.
//
// That is a property of one device, not of the review, so it is an adapter selected by `--device`, and the default
// (`none`) does nothing at all. Anything added here must be justifiable as "this endpoint cannot serve the model", never
// as convenience.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Tiiny Pocket: `POST /api/v1/models/{id}/launch`, then poll `/api/v1/models/running`.
const tiiny = (baseUrl, key) => {
  const base = baseUrl.replace(/\/v1\/?$/, "");
  const headers = { authorization: `Bearer ${key}` };
  const running = async () => {
    const res = await fetch(`${base}/api/v1/models/running`, { headers });
    if (!res.ok) throw new Error(`device said ${res.status} listing running models`);
    return (await res.json()).running || [];
  };

  // The device's own sampler defaults for whatever is loaded: the row worth testing first, because it is what anyone
  // running this box gets when they do not configure anything. Read from the model's own port, which needs no auth.
  const defaults = async () => {
    const res = await fetch(`${base}/api/v1/models/running`, { headers });
    if (!res.ok) return null;
    const instance = ((await res.json()).instances?.running || [])[0];
    if (!instance) return null;
    const props = await fetch(`http://${new URL(base).hostname}:${instance.port}/props`);
    if (!props.ok) return null;
    const p = (await props.json()).default_generation_settings?.params;
    if (!p) return null;
    return {
      temperature: p.temperature,
      topP: p.top_p,
      topK: p.top_k,
      minP: p.min_p,
      presencePenalty: p.presence_penalty,
      repeatPenalty: p.repeat_penalty,
    };
  };

  return {
    name: "tiiny",
    defaults,
    async ensure(model) {
      if ((await running()).includes(model)) return;
      console.log(`  loading ${model} …`);
      const res = await fetch(`${base}/api/v1/models/${encodeURIComponent(model)}/launch`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ model_id: model }),
      });
      if (!res.ok) throw new Error(`device said ${res.status} launching ${model}`);
      for (let i = 0; i < 48; i += 1) {
        if ((await running()).includes(model)) return;
        await sleep(5000);
      }
      throw new Error(`${model} did not come up within four minutes`);
    },
  };
};

// llama-swap loads a model on demand, which means the first request of a sweep races the swap: the server that answered a
// moment ago is being killed to make room, and the reply is a 500 "server is shutting down" that reads as a model that
// produced nothing. Measured on qwen4-35b-a3b-iq2: r1 spent 319 s and returned exactly that, with 0 tokens out.
//
// So the adapter's whole job is to not start until the model answers. It costs one tiny completion per sweep.
const swap = (baseUrl, key) => {
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const base = baseUrl.replace(/\/$/, "");
  return {
    name: "swap",
    // The deployment's own samplers, read from the llama-server behind the swap. `/upstream/<model>/props` is llama-swap's
    // own route, so this is the same fact the device adapter gets from `/props` on a resident box. Without it, a
    // `deviceDefaults` row silently measured whatever was copied from another model's card.
    async defaults(model) {
      try {
        const res = await fetch(`${base.replace(/\/v1$/, "")}/upstream/${encodeURIComponent(model)}/props`);
        if (!res.ok) return null;
        const p = (await res.json()).default_generation_settings?.params;
        if (!p) return null;
        return {
          temperature: p.temperature,
          topP: p.top_p,
          topK: p.top_k,
          minP: p.min_p,
          presencePenalty: p.presence_penalty,
          repeatPenalty: p.repeat_penalty,
        };
      } catch {
        return null;
      }
    },
    async ensure(model) {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        let text = "";
        let status = 0;
        try {
          const res = await fetch(`${base}/chat/completions`, {
            method: "POST",
            headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" },
            body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ok" }] }),
          });
          status = res.status;
          text = await res.text();
          // A 200 here is not "a good answer", it is "the backend is serving this model". max_tokens 1 means the content
          // is usually empty and finish_reason is length, which is fine: nothing about the reply is being measured.
          if (res.ok) return;
        } catch (err) {
          text = String(err.message || err);
        }
        if (!/shutting down|loading|not loaded|out of memory|5\d\d/i.test(`${status} ${text}`)) {
          throw new Error(`llama-swap refused ${model}: ${status} ${text.slice(0, 200)}`);
        }
        if (attempt === 0) console.log(`  waiting for llama-swap to finish swapping to ${model} …`);
        await sleepMs(3000);
      }
      throw new Error(`${model} was not serving after three minutes of swapping`);
    },
  };
};

// An endpoint that serves its models has no "resident" concept and no defaults to read: nothing to do, nothing to ask.
const none = { name: "none", async ensure() {}, async defaults() { return null; } };

export const devices = { none, tiiny, swap };

export const device = ({ kind, baseUrl, key }) => {
  const factory = devices[kind];
  if (!factory) throw new Error(`unknown --device "${kind}": expected one of ${Object.keys(devices).join(", ")}`);
  // "none" is already an adapter; the hardware adapters are factories that need the endpoint.
  return typeof factory === "function" ? factory(baseUrl, key) : factory;
};
