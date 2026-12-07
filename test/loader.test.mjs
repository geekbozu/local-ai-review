import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { loader } from "../src/steps/loader.mjs";

// A stand-in gateway, so the seam is exercised without a device. It models the three things the adapter asks: what is
// resident, what the gateway will serve, and what has to be evicted — plus the calls that change them.
const gateway = async (state) => {
  const calls = [];
  const s = {
    locked: false,
    instances: [],
    served: [],
    unloadPlan: { unload_required: false, model_id: [] },
    launchFails: null,
    neverServes: false,
    noHealth: false,
    ...state,
  };
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const send = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (s.locked) return send(502, "Bad Gateway");
    if (req.url === "/health") return s.noHealth ? send(404, { detail: "Not Found" }) : send(200, { status: "healthy" });
    if (req.url.endsWith("/api/v1/models/running")) return send(200, { running: s.instances.map((i) => i.model_id), instances: { running: s.instances } });
    if (req.url.endsWith("/v1/models")) return send(200, { object: "list", data: (s.neverServes ? [] : s.served).map((id) => ({ id })) });
    if (/unload_candidate$/.test(req.url)) return send(200, s.unloadPlan);
    if (req.url.endsWith("/launch")) {
      if (s.launchFails) return send(s.launchFails.status, s.launchFails.body);
      const model = decodeURIComponent(req.url.split("/models/")[1].replace("/launch", ""));
      s.instances = [{ model_id: model, status: "running", progress: 100, active_request_count: 0 }];
      if (!s.neverServes) s.served = [model];
      return send(200, { ok: true });
    }
    if (req.url.endsWith("/stop")) {
      const id = decodeURIComponent(req.url.split("/models/")[1].replace("/stop", ""));
      s.instances = s.instances.filter((i) => i.model_id !== id);
      return send(200, { ok: true });
    }
    return send(404, { error: "unexpected" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    state: s,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
};

const build = (url, extra = {}) => loader({ kind: "tiiny", baseUrl: `${url}/v1`, requestMs: 500, retryMs: 5, budgetMs: 400, busyMs: 40, ...extra });

test("an unknown loader kind is a config error that names the choices", () => {
  assert.throws(() => loader({ kind: "vllm" }), /must be one of none, tiiny, llama-swap/);
});

test("the management host is the endpoint origin, never something configuration can name", () => {
  assert.throws(() => loader({ kind: "tiiny" }), /AI_REVIEW_BASE_URL/);
  assert.equal(loader({ kind: "tiiny", baseUrl: "http://box:8080/v1" }).describe(), "tiiny http://box:8080");
});

test("none does nothing and says so", async () => {
  const backend = loader({ kind: "none" });
  assert.equal(backend.describe(), "none");
  assert.deepEqual(await backend.ensure("any/model"), undefined);
});

test("a resident model the gateway lists is ready without a launch", async () => {
  const fake = await gateway({ instances: [{ model_id: "org/model", status: "running", progress: 100, active_request_count: 0 }], served: ["org/model"] });
  await build(fake.url).ensure("org/model");
  await fake.close();
  assert.ok(!fake.calls.some((c) => c.includes("/launch")), "no launch for a resident model");
  assert.ok(!fake.calls.some((c) => c.includes("/chat/completions")), "and no synthetic generation");
});

test("a model that is not loaded is launched, then waited for until the gateway lists it", async () => {
  const fake = await gateway({});
  await build(fake.url).ensure("org/model");
  await fake.close();
  assert.ok(fake.calls.some((c) => c === "POST /api/v1/models/org%2Fmodel/launch"));
  assert.ok(fake.calls.some((c) => c.endsWith("/v1/models")), "readiness came from the gateway's own list");
});

test("a resident model the gateway does not list yet is waited for, not relaunched", async () => {
  const fake = await gateway({ instances: [{ model_id: "org/model", status: "running", progress: 100, active_request_count: 0 }], served: [] });
  await assert.rejects(() => build(fake.url).ensure("org/model"), (err) => err.environmental === true);
  await fake.close();
  assert.ok(!fake.calls.some((c) => c.includes("/launch")), "settling is not a reason to load it again");
});

test("a box that is mid-generation is never evicted", async () => {
  const fake = await gateway({ instances: [{ model_id: "someone/else", status: "running", progress: 100, active_request_count: 2 }] });
  // A budget longer than the busy window, so the busy path is what fires. In production they are 6 min and 60 s.
  await assert.rejects(
    () => build(fake.url, { budgetMs: 5000, busyMs: 100 }).ensure("org/model"),
    (err) => err.environmental === true && /serving someone\/else/.test(err.message),
  );
  await fake.close();
  assert.ok(!fake.calls.some((c) => c.includes("/stop")), "no stop while a request is in flight");
  assert.ok(!fake.calls.some((c) => c.includes("/launch")), "and no launch either");
});

test("an idle box is asked what must go, and only that is unloaded", async () => {
  const fake = await gateway({
    instances: [
      { model_id: "idle/one", status: "running", progress: 100, active_request_count: 0 },
      { model_id: "idle/two", status: "running", progress: 100, active_request_count: 0 },
    ],
    unloadPlan: { unload_required: true, model_id: ["idle/one"] },
  });
  await build(fake.url).ensure("org/model");
  await fake.close();
  assert.ok(fake.calls.some((c) => c === "POST /api/v1/models/idle%2Fone/stop"), "the named model is unloaded");
  assert.ok(!fake.calls.some((c) => c.includes("idle%2Ftwo")), "the one it did not name is left alone");
});

test("a model that cannot fit is a hard failure, not a busy box", async () => {
  const fake = await gateway({ instances: [], unloadPlan: { unload_required: true, model_id: [], message: "insufficient NPU memory for this model" } });
  await assert.rejects(() => build(fake.url).ensure("org/model"), (err) => err.environmental === false && /does not fit/.test(err.message));
  await fake.close();
});

test("a locked device is one skip with the reason, not a budget-burning retry", async () => {
  const fake = await gateway({ locked: true });
  await assert.rejects(() => build(fake.url).ensure("org/model"), (err) => err.environmental === true && /locked/.test(err.message));
  await fake.close();
  assert.equal(fake.calls.length, 1, "one /health call and nothing else");
});

test("a launch the device refuses is a hard failure", async () => {
  const fake = await gateway({ launchFails: { status: 400, body: "no such model" } });
  await assert.rejects(() => build(fake.url).ensure("org/model"), (err) => err.environmental === false && /no such model/.test(err.message));
  await fake.close();
});

test("a model that never appears in the gateway's list is bounded, not hung", async () => {
  const fake = await gateway({});
  fake.state.neverServes = true;
  await assert.rejects(() => build(fake.url).ensure("org/model"), (err) => err.environmental === true);
  await fake.close();
});

// --- llama-swap: a different shape, kept as it was ---------------------------------------------------------------
test("llama-swap waits by the clock, not by an attempt count", async () => {
  // A cold load is the same order as twenty three-second attempts: a one-token request against a just-started model
  // answered after 85 s. A fixed count made a cold box indistinguishable from a wedged one, and it failed as a skip.
  let attempts = 0;
  const server = createServer((req, res) => {
    attempts += 1;
    const ready = attempts > 25;
    res.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
    res.end(ready ? JSON.stringify({ choices: [] }) : JSON.stringify({ busy: true, reason: "model loading" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const backend = loader({ kind: "llama-swap", baseUrl: `${url}/v1`, requestMs: 500, retryMs: 5, budgetMs: 5000 });
  try {
    await backend.ensure("qwen4");
  } finally {
    // Close before asserting: a failed assertion here would leave the server listening and hang the whole file.
    await new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    });
  }
  assert.ok(attempts > 20, `kept trying past twenty attempts (saw ${attempts})`);
});

test("the give-up carries what the box said, not an attempt count", async () => {
  const server = createServer((req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ busy: true, reason: "display_active=Disabled (virtual display in use)" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const backend = loader({ kind: "llama-swap", baseUrl: `${url}/v1`, requestMs: 500, retryMs: 5, budgetMs: 400 });
  await assert.rejects(
    () => backend.ensure("qwen4"),
    (err) => err.environmental === true && /display_active/.test(err.message) && /within 1 second/.test(err.message),
  );
  await new Promise((r) => {
    server.closeAllConnections?.();
    server.close(r);
  });
});

test("an endpoint that accepts a connection and then says nothing is a dead box, not a refusal", async () => {
  const server = createServer(() => {
    /* never respond */
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  // The clock is the bound now, so a test that wants a fast give-up sets a short one; the default budget would sit on
  // this silent endpoint for minutes and hang the file.
  const backend = loader({ kind: "llama-swap", baseUrl: `${url}/v1`, requestMs: 60, retryMs: 5, budgetMs: 300 });
  try {
    await assert.rejects(() => backend.ensure("qwen4"), (err) => err.environmental === true);
  } finally {
    await new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    });
  }
});

// review.mjs calls loader() with neither knob; sleep(undefined) is a 1 ms timer, which once turned the poll into a
// 240-iteration burst that always failed. The interval default lives in the adapter, and the live proof is a smoke run
// against the device (out/smoke-loader*.jsonl) rather than a unit test.
test("constructing a loader without internal knobs is valid", () => {
  const backend = loader({ kind: "tiiny", baseUrl: "http://box:8080/v1" });
  assert.equal(backend.describe(), "tiiny http://box:8080");
  assert.equal(typeof backend.ensure, "function");
});

test("the launch carries the headers the caller set, including content-type", async () => {
  // `call()` used to spread init and then overwrite its headers with the auth set, silently dropping content-type. The
  // device accepts the body without it, which is exactly why this needs asserting rather than observing.
  let contentType = null;
  const seen = [];
  const fake = await gateway({});
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/launch")) {
      contentType = init?.headers?.["content-type"] ?? null;
      seen.push(init?.method);
    }
    return realFetch(url, init);
  };
  try {
    await build(fake.url).ensure("org/model");
  } finally {
    globalThis.fetch = realFetch;
    await fake.close();
  }
  assert.deepEqual(seen, ["POST"]);
  assert.equal(contentType, "application/json", "the launch body is JSON and says so");
});

test("a firmware that stops reporting active_request_count is treated as busy, not idle", async () => {
  // Absent must not read as zero: that would evict whatever is generating.
  const fake = await gateway({ instances: [{ model_id: "someone/else", status: "running", progress: 100 }] });
  await assert.rejects(() => build(fake.url, { budgetMs: 5000, busyMs: 100 }).ensure("org/model"), (err) => err.environmental === true);
  await fake.close();
  assert.ok(!fake.calls.some((c) => c.includes("/stop")), "never evicts when idleness is unknown");
});

test("a null or non-numeric active_request_count is unknown, and unknown is busy", async () => {
  // Number(null) === 0 and Number("") === 0: a nullable field must not read as idle, or a generating model gets evicted.
  for (const value of [null, undefined, "", "unknown", "0", 2]) {
    const fake = await gateway({ instances: [{ model_id: "someone/else", status: "running", progress: 100, active_request_count: value }] });
    await assert.rejects(() => build(fake.url, { budgetMs: 5000, busyMs: 100 }).ensure("org/model"), (err) => err.environmental === true);
    await fake.close();
    assert.ok(!fake.calls.some((c) => c.includes("/stop")), `never evicts when the count is ${JSON.stringify(value)}`);
  }
});

test("an instance list the adapter cannot read is a skip, not an empty box", async () => {
  // A renamed key used to read as "nothing is running", which is the opposite of safe.
  const fake = await gateway({});
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/api/v1/models/running")) {
      return new Response(JSON.stringify({ running: [], instances: { active: [] } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(url, init);
  };
  try {
    await assert.rejects(() => build(fake.url).ensure("org/model"), (err) => err.environmental === true);
  } finally {
    globalThis.fetch = realFetch;
    await fake.close();
  }
});

test("a healthy device whose /health body mentions 502 is not treated as locked", async () => {
  const fake = await gateway({
    instances: [{ model_id: "org/model", status: "running", progress: 100, active_request_count: 0 }],
    served: ["org/model"],
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/health")) {
      return new Response(JSON.stringify({ status: "healthy", uptime_502_ms: 12, version: "0.1.60-502" }), { status: 200 });
    }
    return realFetch(url, init);
  };
  try {
    await build(fake.url).ensure("org/model");
  } finally {
    globalThis.fetch = realFetch;
    await fake.close();
  }
});

test("a firmware without /health is still served", async () => {
  // /health is a diagnostic, not a gate: 0.1.60 has it, another build may not, and neither may stop a review.
  const fake = await gateway({
    noHealth: true,
    instances: [{ model_id: "org/model", status: "running", progress: 100, active_request_count: 0 }],
    served: ["org/model"],
  });
  await build(fake.url).ensure("org/model");
  await fake.close();
  assert.ok(!fake.calls.some((c) => c.includes("/launch")), "already resident and listed, so nothing to do");
});

test("the wait it reports is the wait it waited", async () => {
  // Reported by the review of this change: both loaders rounded any budget under 30 s to "1 minutes", so a test's 400 ms
  // give-up and a real minute read identically. The tests below assert the number, not just that there is one.
  const { describeBudget } = await import("../src/steps/loader.mjs");
  assert.equal(describeBudget(400), "1 second");
  assert.equal(describeBudget(5000), "5 seconds");
  assert.equal(describeBudget(60000), "1 minute");
  assert.equal(describeBudget(360000), "6 minutes");
});
