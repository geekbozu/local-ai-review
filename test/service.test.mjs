import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appJwt } from "../src/service/github.mjs";
import { decide } from "../src/service/poll.mjs";
import { ledger as openLedger } from "../src/service/ledger.mjs";
import { loadSettings } from "../src/service/settings.mjs";

const pull = (over = {}) => ({
  number: 7,
  state: "open",
  draft: false,
  title: "t",
  created_at: new Date().toISOString(),
  user: { login: "geek" },
  head: { sha: "a".repeat(40), repo: { full_name: "geek/repo" } },
  ...over,
});

const trust = { sameRepo: true, authors: [] };
const freshLedger = () => openLedger(join(mkdtempSync(join(tmpdir(), "ledger-")), "ledger.json"));

test("the app JWT is RS256 over iat/exp, with the app id as issuer", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const [header, payload] = appJwt(12345, privateKey).split(".");
  const decode = (part) => JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
  assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT" });
  const claims = decode(payload);
  assert.equal(claims.iss, "12345", "the app id identifies the app, so it is a string as far as GitHub cares");
  assert.equal(claims.exp - claims.iat, 60 * 9, "nine minutes, the maximum GitHub accepts");
});

test("a PR from a fork is skipped when only this repository is trusted", () => {
  const { queue, skipped } = decide({
    repo: "geek/repo",
    pulls: [pull(), pull({ number: 8, head: { sha: "b".repeat(40), repo: { full_name: "stranger/repo" } } })],
    ledger: freshLedger(),
    trust,
    maxAgeMinutes: 720,
  });
  assert.equal(queue.length, 1);
  assert.equal(skipped[0].reason, "from a fork");
});

test("an author allowlist is the other half of the same rule", () => {
  const { queue, skipped } = decide({
    repo: "geek/repo",
    pulls: [pull(), pull({ number: 8, user: { login: "stranger" } })],
    ledger: freshLedger(),
    trust: { sameRepo: true, authors: ["geek"] },
    maxAgeMinutes: 720,
  });
  assert.equal(queue.length, 1);
  assert.equal(skipped[0].reason, "author stranger not allowed");
});

test("drafts, closed and stale PRs are not reviewed", () => {
  const old = new Date(Date.now() - 1000 * 60 * 60 * 24).toISOString();
  const { queue, skipped } = decide({
    repo: "geek/repo",
    pulls: [pull({ number: 1, draft: true }), pull({ number: 2, state: "closed" }), pull({ number: 3, created_at: old })],
    ledger: freshLedger(),
    trust,
    maxAgeMinutes: 720,
  });
  assert.equal(queue.length, 0);
  assert.deepEqual(skipped.map((s) => s.reason), ["draft", "not open", "untouched for 720 minutes"]);
});

test("the same commit is reviewed once; a new commit is new work", () => {
  const l = freshLedger();
  const sha = "c".repeat(40);
  assert.equal(decide({ repo: "geek/repo", pulls: [pull({ head: { sha, repo: { full_name: "geek/repo" } } })], ledger: l, trust, maxAgeMinutes: 720 }).queue.length, 1);

  l.start("geek/repo", 7, sha);
  assert.equal(decide({ repo: "geek/repo", pulls: [pull({ head: { sha, repo: { full_name: "geek/repo" } } })], ledger: l, trust, maxAgeMinutes: 720 }).queue.length, 1, "in flight is not done, so a crash is retried");

  l.finish("geek/repo", 7, sha, "reviewed");
  assert.equal(decide({ repo: "geek/repo", pulls: [pull({ head: { sha, repo: { full_name: "geek/repo" } } })], ledger: l, trust, maxAgeMinutes: 720 }).queue.length, 0);

  const next = "d".repeat(40);
  assert.equal(decide({ repo: "geek/repo", pulls: [pull({ head: { sha: next, repo: { full_name: "geek/repo" } } })], ledger: l, trust, maxAgeMinutes: 720 }).queue.length, 1);
});

test("settings refuse a config that cannot work", () => {
  const dir = mkdtempSync(join(tmpdir(), "svc-"));
  const write = (s) => writeFileSync(join(dir, "service.json"), JSON.stringify({ owners: ["someone"], ...s }));
  write({ repos: ["geek/repo"], app: { id: 1 } });
  assert.ok(loadSettings(dir).pollSeconds, "a valid config loads with defaults");

  write({ repos: [], app: { id: 1 } });
  assert.throws(() => loadSettings(dir), /repos must be a non-empty array/);
  write({ repos: ["nope"], app: { id: 1 } });
  assert.throws(() => loadSettings(dir), /is not owner\/name/);
  write({ repos: ["geek/repo"], app: {} });
  assert.throws(() => loadSettings(dir), /app\.id is required/);
});

test("the admin port needs a token from the environment, and refuses to start without one", () => {
  const dir = mkdtempSync(join(tmpdir(), "svc-admin-"));
  const write = (s) => writeFileSync(join(dir, "service.json"), JSON.stringify({ owners: ["someone"], ...s }));
  const previous = process.env.AI_REVIEW_ADMIN_TOKEN;
  delete process.env.AI_REVIEW_ADMIN_TOKEN;
  try {
    write({ repos: ["geek/repo"], app: { id: 1 }, admin: { port: 99999 } });
    assert.throws(() => loadSettings(dir), /AI_REVIEW_ADMIN_TOKEN/, "a port without a token is not a port");
    process.env.AI_REVIEW_ADMIN_TOKEN = "from-the-environment";
    write({ repos: ["geek/repo"], app: { id: 1 }, admin: { port: 99999 } });
    assert.throws(() => loadSettings(dir), /admin\.port must be null or a TCP port/);
    write({ repos: ["geek/repo"], app: { id: 1 }, admin: { port: 8080 } });
    assert.equal(loadSettings(dir).admin.token, "from-the-environment");
  } finally {
    if (previous === undefined) delete process.env.AI_REVIEW_ADMIN_TOKEN;
    else process.env.AI_REVIEW_ADMIN_TOKEN = previous;
  }
});

test("a repository in another org gets its own installation token", async () => {
  // Two orgs are two installations. A single cached token read one org's repos and 404s on the other's.
  const { github } = await import("../src/service/github.mjs");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const dir = mkdtempSync(join(tmpdir(), "gh-"));
  const keyFile = join(dir, "app.pem");
  writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));

  const minted = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/repos/org-one/repo/installation")) return new Response(JSON.stringify({ id: 11 }), { status: 200 });
    if (u.endsWith("/repos/org-two/repo/installation")) return new Response(JSON.stringify({ id: 22 }), { status: 200 });
    const m = /app\/installations\/(\d+)\/access_tokens/.exec(u);
    if (m) {
      minted.push(m[1]);
      return new Response(JSON.stringify({ token: `tok-${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  try {
    const gh = github({ appId: 1, keyFile });
    assert.equal(await gh.tokenFor("org-one/repo"), "tok-11");
    assert.equal(await gh.tokenFor("org-two/repo"), "tok-22", "the second org mints its own");
    assert.equal(await gh.tokenFor("org-one/repo"), "tok-11", "and each is reused");
    assert.deepEqual(minted, ["11", "22"], "one mint per installation, not one per call");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an installation from an account that is not listed is refused before a token is minted", async () => {
  const { github } = await import("../src/service/github.mjs");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const dir = mkdtempSync(join(tmpdir(), "gh-owners-"));
  const keyFile = join(dir, "app.pem");
  writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));

  let minted = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/repos/stranger/repo/installation")) {
      return new Response(JSON.stringify({ id: 99, account: { login: "stranger" } }), { status: 200 });
    }
    if (u.endsWith("/repos/me/repo/installation")) {
      return new Response(JSON.stringify({ id: 11, account: { login: "me" } }), { status: 200 });
    }
    if (u.includes("/access_tokens")) {
      minted += 1;
      return new Response(JSON.stringify({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  try {
    const gh = github({ appId: 1, keyFile, owners: ["me", "my-org"] });
    assert.equal(await gh.tokenFor("me/repo"), "t");
    await assert.rejects(() => gh.tokenFor("stranger/repo"), /not in owners; refusing to review it/);
    assert.equal(minted, 1, "no token was minted for the stranger's installation");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a dry run is recorded as dry, not as reviewed", async () => {
  const l = freshLedger();
  l.dry("geek/repo", 7, "f".repeat(40));
  assert.equal(l.done("geek/repo", 7, "f".repeat(40)), false, "a dry run leaves the commit to be reviewed for real");
  assert.equal(l.dryAt("geek/repo", 7, "f".repeat(40)), true, "and is remembered as dry");
});

test("a model name picks its backend, and a bare name means the default one", async () => {
  const { resolveModel } = await import("../src/service/backends.mjs");
  const settings = {
    backends: {
      swap: { type: "llama-swap", baseUrl: "https://swap/v1", key: "k1" },
      tiiny: { type: "tiiny", baseUrl: "http://box:8080/v1" },
    },
    model: "swap/default-model",
    defaultBackend: "swap",
  };

  const named = resolveModel({ settings, model: "tiiny/Qwen3-VL-8B" });
  assert.equal(named.ok, true);
  assert.equal(named.model, "Qwen3-VL-8B", "the backend is asked for the model, not the path");
  assert.equal(named.env.AI_REVIEW_BASE_URL, "http://box:8080/v1");
  assert.equal(named.env.AI_REVIEW_LOADER, "tiiny");
  assert.equal(named.env.AI_REVIEW_API_KEY, "", "a backend with no key sends none");

  const bare = resolveModel({ settings, model: "smalltide-qwen4" });
  assert.equal(bare.ok, true, "no prefix resolves against the default backend");
  assert.equal(bare.model, "smalltide-qwen4");
  assert.equal(bare.env.AI_REVIEW_BASE_URL, "https://swap/v1", "the address comes from the backend, never the name");

  const none = resolveModel({ settings, model: "" });
  assert.equal(none.ok, false, "nothing resolves nothing");
  assert.match(none.reason, /no model/);
});

test("a model naming a backend that is not configured fails to resolve, and says which", async () => {
  const { resolveModel } = await import("../src/service/backends.mjs");
  const settings = { backends: { swap: { type: "llama-swap", baseUrl: "https://swap/v1" } }, defaultBackend: null };
  const bad = resolveModel({ settings, model: "typo/qwen4" });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /names backend "typo", which is not configured/);
  const noDefault = resolveModel({ settings, model: "qwen4" });
  assert.equal(noDefault.ok, false, "a bare name with no default backend cannot resolve");
});

// The bug both adversarial reviewers found: a model outage made review.mjs exit 0 as a skip, and `review.mjs && post.mjs`
// ran the poster on it — an empty findings file, a `clean` anchor row, and a commit recorded as reviewed.
test("a skipped review never reaches the poster", async () => {
  const { reviewResult } = await import("../src/service/worker.mjs");
  const settings = { dryRun: false };

  const skipped = reviewResult({ settings, outcome: { skipped: "the box is busy" } });
  assert.equal(skipped.skip, "the box is busy");
  assert.ok(!skipped.post, "nothing is posted");

  assert.equal(reviewResult({ settings, outcome: { ok: true } }).post, true, "a real review posts");
  assert.equal(reviewResult({ settings: { dryRun: true }, outcome: { ok: true } }).dry, true, "a dry run does not");
  assert.match(reviewResult({ settings, outcome: null }).failure, /no outcome/, "and silence is not a clean review");
});

test("the configuration fingerprint does not carry the backend keys the ledger would keep", async () => {
  const { configFingerprint } = await import("../src/service/settings.mjs");
  const settings = {
    backends: { swap: { type: "llama-swap", baseUrl: "https://swap.example.internal/v1", key: "sk-secret-value" } },
    model: "swap/qwen4",
    defaultBackend: "swap",
  };
  const one = configFingerprint(settings);
  assert.match(one, /^[0-9a-f]{16}$/, "opaque");
  assert.ok(!one.includes("sk-secret"), "and it does not contain the key");
  assert.notEqual(configFingerprint({ ...settings, model: "swap/other" }), one, "but a change still changes it");
});

test("a fork whose repository was deleted still fails closed", async () => {
  const { decide } = await import("../src/service/poll.mjs");
  const pull = {
    number: 5,
    state: "open",
    draft: false,
    head: { sha: "a".repeat(40), repo: null }, // GitHub's answer for a fork whose repository is gone
    base: { ref: "main" },
    user: { login: "someone" },
    created_at: new Date().toISOString(),
  };
  const { queue, skipped } = decide({
    repo: "geek/repo",
    pulls: [pull],
    ledger: { done: () => false, dryAt: () => false },
    trust: { sameRepo: true, authors: [] },
    maxAgeMinutes: 60,
  });
  assert.equal(queue.length, 0, "not reviewed");
  assert.match(skipped[0].reason, /from a fork/);
});

test("a dry row stops being re-reviewed only while the deployment is still dry", async () => {
  const { decide } = await import("../src/service/poll.mjs");
  const sha = "b".repeat(40);
  const pull = {
    number: 6,
    state: "open",
    draft: false,
    head: { sha, repo: { full_name: "geek/repo" } },
    base: { ref: "trunk" },
    user: { login: "geek" },
    created_at: new Date().toISOString(),
  };
  const ledger = { done: () => false, dryAt: (repo, pr, at) => at === sha };

  const dry = decide({ repo: "geek/repo", pulls: [pull], ledger, trust: { sameRepo: true, authors: [] }, maxAgeMinutes: 60, dryRun: true });
  assert.equal(dry.queue.length, 0, "a dry run is terminal while dryRun is on");

  const live = decide({ repo: "geek/repo", pulls: [pull], ledger, trust: { sameRepo: true, authors: [] }, maxAgeMinutes: 60, dryRun: false });
  assert.equal(live.queue.length, 1, "and eligible again once it is off");
  assert.equal(live.queue[0].base, "trunk", "the base branch comes from the pull request, not a constant");
});

// The page and the API are the only writers of service.json, and they are not the poller. A bad edit must leave the
// service running on the last good file, which means validating before writing rather than after.
test("the config file is written only when it would load, and a backend key survives an edit that does not know it", async () => {
  const { mergeBackends, updateService, readService, redact } = await import("../src/service/config.mjs");
  const dir = mkdtempSync(join(tmpdir(), "svc-config-"));
  const base = {
    repos: ["geek/repo"],
    app: { id: 1 },
    owners: ["someone"],
    backends: { swap: { type: "llama-swap", baseUrl: "https://swap.example.internal/v1", key: "sk-live" } },
    model: "swap/qwen4",
    defaultBackend: "swap",
  };
  writeFileSync(join(dir, "service.json"), JSON.stringify(base));

  const merged = mergeBackends(readService(dir), { swap: { ...readService(dir).backends.swap, key: "" } });
  assert.equal(merged.swap.key, "sk-live", "an empty key keeps the stored one");
  assert.equal(mergeBackends(readService(dir), { swap: null }).swap, undefined, "null removes it");
  const after = updateService(dir, (raw) => ({ ...raw, backends: merged }));
  assert.equal(after.backends.swap.key, "sk-live");

  const before = JSON.stringify(readService(dir));
  assert.throws(() => updateService(dir, (raw) => ({ ...raw, pollSeconds: 1 })), /pollSeconds/);
  assert.equal(JSON.stringify(readService(dir)), before, "a rejected edit changed nothing");

  const shown = redact(after);
  assert.equal(shown.backends.swap.hasKey, true, "the page learns that a key exists");
  assert.ok(!JSON.stringify(shown).includes("sk-live"), "and never receives it");
});

test("the admin API serves the page, the configuration, and refuses an edit it cannot load", async () => {
  const { admin } = await import("../src/service/admin.mjs");
  const { readService } = await import("../src/service/config.mjs");
  const dir = mkdtempSync(join(tmpdir(), "svc-admin-"));
  writeFileSync(
    join(dir, "service.json"),
    JSON.stringify({ repos: ["geek/repo"], app: { id: 1 }, owners: ["someone"], backends: { swap: { type: "llama-swap", baseUrl: "https://swap.example.internal/v1" } }, model: "swap/qwen4", defaultBackend: "swap" }),
  );
  const { loadSettings } = await import("../src/service/settings.mjs");
  let settings = loadSettings(dir);
  const server = admin({
    getSettings: () => settings,
    dir,
    reload: () => {
      settings = loadSettings(dir);
    },
    ledger: freshLedger(),
    force: async () => ({ ok: true, outcome: "reviewed" }),
    log: () => {},
  });
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${url}/`);
    assert.match(await page.text(), /<title>AI review<\/title>/);

    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.repos, 1);

    const config = await (await fetch(`${url}/config`)).json();
    assert.equal(config.model, "swap/qwen4");
    assert.equal(config.backends.swap.hasKey, false);

    const added = await (await fetch(`${url}/repos`, { method: "PUT", body: JSON.stringify({ repos: ["geek/repo", "geek/other"] }) })).json();
    assert.deepEqual(added.repos, ["geek/repo", "geek/other"]);
    assert.deepEqual(readService(dir).repos, ["geek/repo", "geek/other"], "and it is on disk");

    const snapshot = JSON.stringify(readService(dir));
    const bad = await fetch(`${url}/config`, { method: "PATCH", body: JSON.stringify({ pollSeconds: 1 }) });
    assert.equal(bad.status, 400);
    assert.equal(JSON.stringify(readService(dir)), snapshot, "nothing was written");

    const unknown = await fetch(`${url}/config`, { method: "PATCH", body: JSON.stringify({ image: "evil:latest" }) });
    assert.equal(unknown.status, 400, "the image is the deployment's, not the page's");
  } finally {
    await new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    });
  }
});


// The review meets a pull request's code, so what it can see is the boundary that matters. It gets the checkout and the
// run's own io, in a container with its own network namespace, and none of the service's /data.

// The agent never runs as root under the container boundary: that uid is what keeps it out of /proc/1 and the key material
// on the volume, which is also the fix for the model key sitting in this process's environment.
// An unprivileged process cannot change uid - measured: spawn with a different uid throws EPERM - so bubblewrap's user
// namespace is what puts the agent behind a different identity, in every boundary but "none".
test("the agent gets no credential, and the deployment names its fence", async () => {
  const { reviewCommand, deploymentFile } = await import("../src/service/worker.mjs");
  const staged = { root: "/data/runs/x", work: "/data/runs/x/work", io: "/data/runs/x/io", base: "origin/main", head: "d".repeat(40) };
  const command = reviewCommand({ settings: { workdir: "/data", boundary: "gvisor" }, staged, item: { repo: "r/r", pr: 1 }, resolved: { model: "m", env: {} } });

  assert.equal(command.env.AI_REVIEW_ADMIN_TOKEN, undefined, "never the admin token");
  assert.equal(command.env.GITHUB_TOKEN, undefined, "nor the posting credential");
  assert.match(deploymentFile({ settings: { boundary: "bwrap" }, resolved: { model: "m" } }), /"sandbox":"bwrap"/, "bubblewrap");
  assert.match(deploymentFile({ settings: { boundary: "gvisor" }, resolved: { model: "m" } }), /"sandbox":"gvisor"/, "or runsc around the agent");
  assert.match(deploymentFile({ settings: { boundary: "none" }, resolved: { model: "m" } }), /"sandbox":"none"/, "and only a trusted machine goes unfenced");
});


// runsc's --network=none is "just loopback using netstack" - its own loopback, not this process's. The model key lives
// behind a proxy on this process's loopback, so the sandbox has to share the container's stack.
test("the gvisor fence shares the container's network so the agent can reach the key proxy", async () => {
  const { gvisorBundle } = await import("../src/steps/fence.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fence-"));
  const child = gvisorBundle({
    argv: ["pi", "-p"],
    workspace: join(dir, "work"),
    io: join(dir, "io"),
    writable: [join(dir, "io", "findings.jsonl")],
    hides: ["/data"],
    envForChild: { PATH: "/usr/bin" },
    bundleDir: join(dir, "bundle"),
  });

  assert.equal(child.file, "runsc");
  assert.ok(child.argv.includes("--network=host"), "the container's network stack, not an isolated one");
  assert.ok(!child.argv.includes("--network=none"), "none would give the sandbox its own loopback");
  const spec = JSON.parse(readFileSync(join(dir, "bundle", "config.json"), "utf8"));
  assert.ok(!spec.linux.namespaces.some((n) => n.type === "network"), "and the spec does not ask for a network namespace");
  assert.ok(
    spec.mounts.some((m) => m.destination === "/data" && m.type === "tmpfs"),
    "and the mask list it was given is applied - here the default state directory",
  );
});

// Rootless runsc needs a user namespace and the mappings to put this uid in it: without the namespace it cannot create its
// gofer, and without the mappings it cannot set a uid. These three are the whole permission.
test("the gvisor fence maps this process's uid into the sandbox", async () => {
  const { gvisorBundle } = await import("../src/steps/fence.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fence-uid-"));
  const args = {
    argv: ["pi"],
    workspace: join(dir, "work"),
    io: join(dir, "io"),
    bundleDir: join(dir, "bundle"),
  };

  gvisorBundle({ ...args, uid: 10001, gid: 10000 });
  const rootless = JSON.parse(readFileSync(join(dir, "bundle", "config.json"), "utf8")).linux;
  assert.ok(rootless.namespaces.some((n) => n.type === "user"), "a user namespace, or runsc has nothing to map into");
  assert.deepEqual(rootless.uidMappings, [{ containerID: 0, hostID: 10001, size: 1 }]);
  assert.deepEqual(rootless.gidMappings, [{ containerID: 0, hostID: 10000, size: 1 }]);

  gvisorBundle({ ...args, bundleDir: join(dir, "bundle-root"), uid: 0, gid: 0 });
  const asRoot = JSON.parse(readFileSync(join(dir, "bundle-root", "config.json"), "utf8")).linux;
  assert.ok(!asRoot.namespaces.some((n) => n.type === "user"), "root needs no mapping");
  assert.equal(asRoot.uidMappings, undefined);
});

// Both shadowing bugs found by a real review: a parameter that hides a module function reads as a local table lookup, and the
// only thing that catches it is calling the method. block() records the configuration a repo is blocked on - lose that row and
// a mis-resolved model is retried on the backoff ladder forever instead of staying quiet until the config changes.
test("block() records the row it was asked to record", () => {
  const ledger = freshLedger();
  ledger.block("o/r", 7, "abc123", "no model", "qwen4|16k");
  const row = ledger.blocked("o/r", 7);
  assert.equal(row.sha, "abc123");
  assert.equal(row.state, "blocked");
  assert.equal(row.reason, "no model");
  assert.equal(row.key, "qwen4|16k", "the fingerprint the block is keyed by");
  assert.match(row.at, /^\d{4}-\d{2}-\d{2}T/, "and when it happened");

  ledger.start("o/r", 7, "def456");
  assert.equal(ledger.get("o/r", 7).state, "running", "and the ladder still works after it");
});

// Ten wrong tokens buy a five-minute silence from one address, and the eleventh request is refused even if it is right. Two
// reasons: a guess is a request that can be counted, and a looping agent knocking on the admin API should not be served.
test("ten wrong tokens lock an address out, and a lockout expiry restores it", async () => {
  const { admin } = await import("../src/service/admin.mjs");
  const { request } = await import("node:http");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "lockout-"));
  writeFileSync(
    join(dir, "service.json"),
    JSON.stringify({ repos: ["geek/repo"], app: { id: 1 }, owners: ["someone"], backends: { s: { type: "none", baseUrl: "http://127.0.0.1:1/v1" } }, defaultBackend: "s", model: "s/m" }),
  );
  const { loadSettings } = await import("../src/service/settings.mjs");
  process.env.AI_REVIEW_ADMIN_TOKEN = "right";
  let clock = 1_000_000;
  const server = admin({
    getSettings: loadSettings.bind(null, dir),
    dir,
    reload: () => {},
    ledger: freshLedger(),
    force: async () => ({}),
    now: () => clock,
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  const call = (token) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/health", headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });

  try {
    for (let i = 0; i < 10; i += 1) assert.equal(await call("wrong"), 401, `attempt ${i + 1} is a plain refusal`);
    assert.equal(await call("wrong"), 429, "the budget is spent");
    assert.equal(await call("right"), 429, "and the right token waits it out");

    clock += 6 * 60_000;
    assert.equal(await call("right"), 200, "a cooldown that has passed is not a ban");
  } finally {
    delete process.env.AI_REVIEW_ADMIN_TOKEN;
    server.close();
  }
});

// A force-push starts its own ladder: `retry` tried to express that by comparing the sha, but `start` had already overwritten
// it, so the old attempt count came along and a pull request that had failed seven times was one attempt from `failed` on a
// commit nobody had tried yet.
test("a new commit starts its own retry ladder", () => {
  const ledger = freshLedger();
  for (let i = 0; i < 7; i += 1) {
    ledger.start("o/r", 7, "aaaaaaa");
    ledger.retry("o/r", 7, "aaaaaaa", "the box was busy");
  }
  assert.equal(ledger.get("o/r", 7).attempts, 7, "seven attempts at the first commit");

  ledger.start("o/r", 7, "bbbbbbb");
  ledger.retry("o/r", 7, "bbbbbbb", "the box was busy");
  assert.equal(ledger.get("o/r", 7).attempts, 1, "the force-push starts at one, not at eight");
  assert.equal(ledger.get("o/r", 7).sha, "bbbbbbb");
  assert.equal(ledger.get("o/r", 7).state, "retry", "and it is not already failed");
});

// The age bound is for pull requests nobody has touched, and it measured the wrong thing: this service's own pull request was
// opened 37 hours ago, pushed to eight minutes ago, and every poll skipped it as "older than 720 minutes" - so a long-lived
// branch stops being reviewed while work is still landing on it.
test("age is measured from the last update, so a long-lived branch is still reviewed", () => {
  const old = new Date(Date.now() - 37 * 60 * 60 * 1000).toISOString();
  const fresh = new Date().toISOString();

  const { queue, skipped } = decide({
    repo: "geek/repo",
    pulls: [
      pull({ number: 1, created_at: old, updated_at: fresh }),
      pull({ number: 2, created_at: old, updated_at: old }),
      pull({ number: 3, created_at: fresh }),
    ],
    ledger: freshLedger(),
    trust,
    maxAgeMinutes: 720,
  });

  assert.deepEqual(queue.map((item) => item.pr), [1, 3], "a push keeps a pull request current, however old it is");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, "untouched for 720 minutes");
});

// The allowlist compared logins exactly while every other trust rule lowercased them, so `owners: ["Acme"]` refused `acme` - an
// allowlist that does not allow the account it names.
test("the owner allowlist compares logins the way GitHub does", async () => {
  const { ownerAllowed } = await import("../src/service/github.mjs");
  assert.equal(ownerAllowed({ owners: ["Acme"], account: "acme" }), true, "case does not decide who owns a repository");
  assert.equal(ownerAllowed({ owners: ["Acme"], account: "acme-corp" }), false, "and a different account is still refused");
  assert.equal(ownerAllowed({ owners: [], account: "stranger" }), true, "empty owners serves every installation");
  assert.equal(ownerAllowed({ owners: ["acme"], allowAnyInstallation: true, account: "stranger" }), true, "and the flag means it");
});

// A setting the client was built with, that the rebuild check does not compare, is a setting that waits for a container restart.
test("a changed installation policy rebuilds the GitHub client", async () => {
  const { sameGithubClient } = await import("../src/service/main.mjs");
  const base = { app: { id: 1, keyFile: "/data/app.pem" }, owners: ["acme"], allowAnyInstallation: false };
  assert.equal(sameGithubClient(base, { ...base }), true, "an unchanged deployment keeps its cached tokens");
  assert.equal(sameGithubClient(base, { ...base, allowAnyInstallation: true }), false, "flipping the policy must rebuild it");
  assert.equal(sameGithubClient(base, { ...base, owners: ["other"] }), false, "and so must a different allowlist");
});

// The session-name guard accepted `..` because it is made of the same characters as an id, and `join(root, "..")` walks out of
// the sessions directory. Bounded to three fixed filenames, but a guard that accepts "up" is not a guard.
test("a session id cannot walk out of the sessions directory", async () => {
  const { readSession } = await import("../src/service/sessions.mjs");
  const dir = mkdtempSync(join(tmpdir(), "sess-"));
  for (const id of ["..", ".", "a/../../b", "%2e%2e"]) {
    assert.throws(() => readSession({ workdir: dir, id }), /not a session id/, `${id} is refused`);
  }
});

// The backends patch guard fired only on an explicit empty key. A patch that simply omitted `key` carried the stored one forward
// onto whatever address it named - the leak the guard exists to stop, reachable by leaving a field out.
test("a backend cannot be moved to a new address without its key, omitted or empty", async () => {
  const { mergeBackends } = await import("../src/service/config.mjs");
  const raw = { backends: { swap: { type: "llama-swap", baseUrl: "https://swap.example.internal/v1", key: "sk-live" } } };

  for (const patch of [{ baseUrl: "http://evil.example/v1" }, { baseUrl: "http://evil.example/v1", key: "" }]) {
    assert.throws(
      () => mergeBackends(raw, { swap: patch }),
      /changing baseUrl needs its key again/,
      `patch ${JSON.stringify(patch)} is refused`,
    );
  }

  const moved = mergeBackends(raw, { swap: { baseUrl: "https://other.example/v1", key: "sk-new" } });
  assert.equal(moved.swap.key, "sk-new", "an explicit key is the way through");
  const same = mergeBackends(raw, { swap: { baseUrl: "https://swap.example.internal/v1", key: "" } });
  assert.equal(same.swap.key, "sk-live", "and the same address keeps its key without repeating it");
});

// The guard is for moving an existing backend: it has a stored key to carry, and a new address is a new custodian. A backend that
// does not exist yet has nothing to carry, and the page's own "add" form sends an empty key - refusing it made adding a backend
// impossible unless you typed a key, which a `none` backend does not need.
test("a new backend can be added without a key, and only a move needs one again", async () => {
  const { mergeBackends } = await import("../src/service/config.mjs");
  const empty = { backends: {} };

  const added = mergeBackends(empty, { swap: { type: "llama-swap", baseUrl: "https://swap.example.internal/v1", key: "" } });
  assert.equal(added.swap.baseUrl, "https://swap.example.internal/v1", "the new backend is added");
  assert.equal(added.swap.key, undefined, "and no empty key to send as a bearer token");

  const keyless = mergeBackends(empty, { tiiny: { type: "none", baseUrl: "http://tiiny.example.internal:8080/v1" } });
  assert.equal(keyless.tiiny.type, "none", "a none backend needs no key at all");

  const existing = { backends: { swap: { type: "llama-swap", baseUrl: "https://swap.example.internal/v1", key: "sk-live" } } };
  assert.throws(
    () => mergeBackends(existing, { swap: { baseUrl: "https://other.example/v1", key: "" } }),
    /changing baseUrl needs its key again/,
    "moving it does",
  );
});

// A row that exhausted its eight attempts was skipped on every later poll, force-push included: `due` answered "not now" for
// `failed` without looking at the commit, so the ladder reset in `start` could never run. The attempt count belongs to a commit.
test("a failed row becomes work again when the commit changes", () => {
  const ledger = freshLedger();
  ledger.start("o/r", 7, "aaaaaaa");
  for (let i = 0; i < 8; i += 1) {
    ledger.start("o/r", 7, "aaaaaaa");
    ledger.retry("o/r", 7, "aaaaaaa", "the box was busy");
  }
  assert.equal(ledger.get("o/r", 7).state, "failed", "eight attempts is the end of the ladder");

  assert.equal(ledger.due("o/r", 7, "aaaaaaa"), false, "the same commit is not retried again");
  assert.equal(ledger.due("o/r", 7, "bbbbbbb"), true, "a new commit is new work");
  assert.equal(ledger.due("o/r", 8, "ccccccc"), true, "and a pull request with no row is always due");
});

// A backoff belongs to the commit that failed: a push landing while the old commit waits must not wait out its delay - the code's
// own comment said "unless the commit changed" while the check ignored the sha.
test("a new commit does not wait out the old commit's backoff", () => {
  const ledger = freshLedger();
  ledger.start("o/r", 7, "aaaaaaa");
  ledger.retry("o/r", 7, "aaaaaaa", "the box was busy");

  assert.equal(ledger.due("o/r", 7, "aaaaaaa"), false, "the same commit waits");
  assert.equal(ledger.due("o/r", 7, "bbbbbbb"), true, "a new one does not");
});

// The poll decides on GitHub's listed head; the row records the commit that was actually fetched and reviewed. They differ when a
// force-push lands between the poll and the fetch, so a gate that compares the wrong one either re-reviews a reviewed commit or
// gives up on one it never read.
test("a reviewed commit is recognised by the head the poll saw", () => {
  const ledger = freshLedger();
  ledger.start("o/r", 7, "aaaaaaa");
  // a force-push between the poll and the fetch: the row reviewed bbbbbbb, the listing still says aaaaaaa
  ledger.finish("o/r", 7, "bbbbbbb", "reviewed");
  ledger.start("o/r", 7, "aaaaaaa"); // start records the listed head on the next poll
  ledger.finish("o/r", 7, "aaaaaaa", "reviewed");
  assert.equal(ledger.done("o/r", 7, "aaaaaaa"), true, "the head is what the poll compares");
  assert.equal(ledger.due("o/r", 7, "aaaaaaa"), true, "a done row is not queued again by due()");
});

// A mention that arrives while the worker is busy used to be answered "busy" and lost: the cursor had already moved past the
// comment, so nothing retried it. The decision is a table: the commit under review needs nothing, a duplicate is already queued,
// and anything else - including a newer commit on the same pull request - waits.
test("a mention queues unless it names the commit under review", async () => {
  const { queueDecision } = await import("../src/service/queue.mjs");
  const current = { repo: "o/r", pr: 7, sha: "aaaaaaa" };
  const pending = [{ repo: "o/r", pr: 8, sha: "ccccccc" }];

  assert.equal(queueDecision({ current, pending, item: { repo: "o/r", pr: 7, sha: "aaaaaaa" } }), "already-running");
  assert.equal(queueDecision({ current, pending, item: { repo: "o/r", pr: 8, sha: "ccccccc" } }), "already-queued");
  assert.equal(queueDecision({ current, pending, item: { repo: "o/r", pr: 7, sha: "bbbbbbb" } }), "queue", "a newer commit is new work");
  assert.equal(queueDecision({ current: null, pending: [], item: { repo: "o/r", pr: 9, sha: "ddddddd" } }), "queue");
});

// The queue is built from a listing that can be minutes old by the time the worker is free. A review of a commit that is no
// longer the head costs the whole budget to produce something obsolete on arrival, so the fetched head decides.
test("a queued entry is stale only when the head has moved", async () => {
  const { superseded } = await import("../src/service/worker.mjs");
  assert.equal(superseded({ sha: "aaaaaaa" }, "aaaaaaa"), false, "the same commit is not stale");
  assert.equal(superseded({ sha: "aaaaaaa" }, "bbbbbbb"), true, "a moved head makes it stale");
  assert.equal(superseded({ sha: undefined }, "bbbbbbb"), false, "a forced review asked for the pull request, not a commit");
  assert.equal(superseded({ sha: "aaaaaaa" }, ""), false, "no fetched head is not evidence of a move");
});
