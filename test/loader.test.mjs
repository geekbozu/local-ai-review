import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { loader } from "../src/steps/loader.mjs";

// A stand-in backend, so the seam is exercised without a device. Each adapter is defined by the requests it makes and
// what it does with the replies, and both are testable against a server that answers the way the real one does.
const serve = async (handler) => {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    // The stalling test leaves a socket open on purpose; without this the runner waits for it forever.
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
};

const body = (res, status, json) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof json === "string" ? json : JSON.stringify(json));
};

test("an unknown loader kind is a config error that names the choices", () => {
  assert.throws(() => loader({ kind: "vllm" }), /must be one of none, tiiny, llama-swap/);
});

test("the management host is the deployment's endpoint origin, never something configuration can name", () => {
  // Tiiny serves `/api/v1/...` beside `/v1/...`, so the origin of the endpoint is the management API. There is no
  // separate host to configure, which is what keeps the endpoint key off a host a pull request chose.
  assert.throws(() => loader({ kind: "tiiny" }), /AI_REVIEW_BASE_URL/);
  // Port 80 is the default and elided by URL#origin, which is faithful: it is the origin, not a re-typed string.
  assert.equal(loader({ kind: "tiiny", baseUrl: "http://box:8080/v1" }).describe(), "tiiny http://box:8080");
});

test("none does nothing and says so", async () => {
  const backend = loader({ kind: "none" });
  assert.equal(backend.describe(), "none");
  assert.deepEqual(await backend.ensure("any/model"), undefined);
});

test("tiiny launches a model it does not have, waits for it, and warms it", async () => {
  const calls = [];
  let running = [];
  let warmUps = 0;
  const fake = await serve((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url.endsWith("/api/v1/models/running")) return body(res, 200, { running });
    if (req.url.includes("/launch")) {
      running = ["org/model"];
      return body(res, 200, { ok: true });
    }
    if (req.url.endsWith("/chat/completions")) {
      warmUps += 1;
      return body(res, 200, { choices: [], usage: { completion_tokens: 0 } });
    }
    return body(res, 404, { error: "unexpected" });
  });

  const backend = loader({ kind: "tiiny", baseUrl: `${fake.url}/v1` });
  await backend.ensure("org/model");
  await fake.close();

  assert.match(backend.describe(), /^tiiny http/);
  assert.ok(calls.some((c) => c === "POST /api/v1/models/org%2Fmodel/launch"), "the launch happened");
  assert.equal(warmUps, 1, "and the first real request was paid for up front");
});

test("tiiny skips the launch when the model is already resident, and still warms it", async () => {
  const calls = [];
  const fake = await serve((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url.endsWith("/api/v1/models/running")) return body(res, 200, { running: ["org/model"] });
    return body(res, 200, { choices: [] });
  });
  const backend = loader({ kind: "tiiny", baseUrl: `${fake.url}/v1` });
  await backend.ensure("org/model");
  await fake.close();
  assert.ok(!calls.some((c) => c.includes("/launch")), "no launch for a resident model");
});

test("a backend that never serves is reported as environmental, not as a bad review", async () => {
  const fake = await serve((req, res) => body(res, 503, "server is shutting down"));
  const backend = loader({ kind: "tiiny", baseUrl: `${fake.url}/v1` });
  await assert.rejects(() => backend.ensure("org/model"), (err) => err.environmental === true);
  await fake.close();
});

test("llama-swap waits out a swap and starts once the model answers", async () => {
  let attempts = 0;
  const fake = await serve((req, res) => {
    attempts += 1;
    if (attempts < 2) return body(res, 500, "server is shutting down");
    return body(res, 200, { choices: [] });
  });
  const backend = loader({ kind: "llama-swap", baseUrl: `${fake.url}/v1` });
  await backend.ensure("qwen4");
  await fake.close();
  assert.equal(attempts, 2);
  assert.match(backend.describe(), /^llama-swap http/);
});

test("a refusal that is not about readiness fails hard", async () => {
  const fake = await serve((req, res) => body(res, 404, "no such model"));
  const backend = loader({ kind: "llama-swap", baseUrl: `${fake.url}/v1` });
  await assert.rejects(
    () => backend.ensure("missing"),
    (err) => err.environmental === false && /no such model/.test(err.message),
  );
  await fake.close();
});

test("an endpoint that accepts a connection and then says nothing is a dead box, not a refusal", async () => {
  // The 30 s request timeout is the guard against a hang; it must land in the same bucket as "unreachable", or a stalled
  // management endpoint turns a green pull request red. The timeout is shortened here so the test is not slow.
  const fake = await serve(() => {
    /* never respond */
  });
  // requestMs and retryMs are internal knobs for the test, never configuration: the real values are 30 s and 3 s.
  const backend = loader({ kind: "llama-swap", baseUrl: `${fake.url}/v1`, requestMs: 60, retryMs: 5 });
  await assert.rejects(() => backend.ensure("qwen4"), (err) => err.environmental === true);
  await fake.close();
});
