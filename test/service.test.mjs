import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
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
  assert.deepEqual(skipped.map((s) => s.reason), ["draft", "not open", "older than 720 minutes"]);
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

test("a busy box retries the same commit instead of forgetting it", () => {
  const l = freshLedger();
  const sha = "e".repeat(40);
  l.start("geek/repo", 7, sha);
  l.retry("geek/repo", 7, sha, "the box is serving someone else");
  // decision takes the offered SHA from GitHub, not the ledger, so a retried row is simply not "done"
  assert.equal(l.done("geek/repo", 7, sha), false);
});

test("settings refuse a config that cannot work", () => {
  const dir = mkdtempSync(join(tmpdir(), "svc-"));
  const write = (s) => writeFileSync(join(dir, "service.json"), JSON.stringify(s));
  write({ repos: ["geek/repo"], app: { id: 1 } });
  assert.ok(loadSettings(dir).pollSeconds, "a valid config loads with defaults");

  write({ repos: [], app: { id: 1 } });
  assert.throws(() => loadSettings(dir), /repos must be a non-empty array/);
  write({ repos: ["nope"], app: { id: 1 } });
  assert.throws(() => loadSettings(dir), /is not owner\/name/);
  write({ repos: ["geek/repo"], app: {} });
  assert.throws(() => loadSettings(dir), /app\.id is required/);
});

test("the admin port takes no token: authentication is the deployment's, not the service's", () => {
  const dir = mkdtempSync(join(tmpdir(), "svc-admin-"));
  const write = (s) => writeFileSync(join(dir, "service.json"), JSON.stringify(s));
  write({ repos: ["geek/repo"], app: { id: 1 }, admin: { port: 99999 } });
  assert.throws(() => loadSettings(dir), /admin\.port must be null or a TCP port/);
  write({ repos: ["geek/repo"], app: { id: 1 }, admin: { port: 8080 } });
  assert.equal(loadSettings(dir).admin.port, 8080);
  // But a token in an old file must not silently do nothing either: it is simply not part of the settings any more.
  write({ repos: ["geek/repo"], app: { id: 1 }, admin: { port: 8080, token: "old" } });
  assert.equal(loadSettings(dir).admin.token, "old", "passed through, never checked");
});

test("the review container is built for the host it runs on", async () => {
  const { reviewArgv } = await import("../src/service/worker.mjs");
  const staged = { work: "/data/runs/x/work", io: "/data/runs/x/io", base: "origin/main" };
  const item = { repo: "geek/repo", pr: 7 };

  const resolved = { model: "qwen4", env: { AI_REVIEW_BASE_URL: "http://box/v1", AI_REVIEW_API_KEY: "k", AI_REVIEW_LOADER: "llama-swap" } };
  const plain = reviewArgv({ settings: { workdir: "/data", image: "img", runtime: null }, staged, item, token: "t", resolved }).join(" ");
  assert.match(plain, /--cap-add SYS_ADMIN/, "a plain container gets the caps bubblewrap needs");
  assert.ok(!plain.includes("AI_REVIEW_BOUNDARY"), "and no boundary claim, because bwrap is the boundary");
  assert.ok(plain.includes("-v /data/runs/x/work:/work"), "the poller mounts its own path when they are the same");

  const gvisor = reviewArgv({ settings: { workdir: "/data", image: "img", runtime: "runsc" }, staged, item, token: "t", resolved }).join(" ");
  assert.match(gvisor, /--runtime runsc/);
  assert.match(gvisor, /AI_REVIEW_BOUNDARY=container/, "the caller declares the runtime is the boundary");
  assert.ok(!gvisor.includes("--cap-add"), "gVisor needs no caps");

  // The poller is a container asking the host daemon for a sibling, so the mount has to name the host path.
  const mapped = reviewArgv({
    settings: { workdir: "/data", dataHostPath: "/srv/ai-review", image: "img", runtime: "runsc" },
    staged,
    item,
    token: "t",
    resolved,
  }).join(" ");
  assert.ok(mapped.includes("-v /srv/ai-review/runs/x/work:/work"), "sibling mounts use the host path");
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

test("the review container holds no posting credential, and the poster is its own container", async () => {
  const { reviewArgv, postArgv } = await import("../src/service/worker.mjs");
  const staged = { work: "/data/runs/x/work", io: "/data/runs/x/io", base: "origin/main" };
  const item = { repo: "geek/repo", pr: 7 };
  const settings = { workdir: "/data", image: "img", runtime: null };
  const resolved = { model: "m", env: { AI_REVIEW_API_KEY: "endpoint-key" } };

  const review = reviewArgv({ settings, staged, item, resolved }).join(" ");
  assert.ok(review.includes("node /action/src/review.mjs"), "the review runs");
  assert.ok(!review.includes("GITHUB_TOKEN="), "and it cannot post: a skip must not be able to reach the poster");
  assert.ok(!review.includes("post.mjs"), "the poster is not the review's job");
  assert.match(review, /AI_REVIEW_OUTCOME=\/io\/outcome\.json/, "it says what happened in a file");
  assert.match(review, /AI_REVIEW_CONFIG_REF=origin\/main/, "and reads the repository's settings from the base commit");

  const post = postArgv({ settings, staged, item, token: "ghs_token" }).join(" ");
  assert.ok(post.includes("node /action/src/post.mjs"));
  assert.ok(post.includes("GITHUB_TOKEN=ghs_token"), "the token exists only here");
  assert.ok(post.includes("-v /data/runs/x/work:/work:ro"), "the poster does not write the checkout");
});

test("a dry run is recorded as dry, not as reviewed", async () => {
  const { dryAt } = await import("../src/service/ledger.mjs");
  const l = freshLedger();
  l.dry("geek/repo", 7, "f".repeat(40));
  assert.equal(l.done("geek/repo", 7, "f".repeat(40)), false, "a dry run leaves the commit to be reviewed for real");
  assert.equal(l.dryAt("geek/repo", 7, "f".repeat(40)), true, "and is remembered as dry");
});

test("a review can be bounded by wall clock, because a turn count is not a time bound", async () => {
  const { reviewArgv } = await import("../src/service/worker.mjs");
  const staged = { work: "/w", io: "/i", base: "origin/main" };
  const item = { repo: "geek/repo", pr: 1 };
  const withBudget = reviewArgv({ settings: { workdir: "/data", image: "img", runtime: null, timeBudgetMinutes: 20 }, staged, item, token: "t", resolved: { model: "m", env: {} } }).join(" ");
  assert.ok(withBudget.includes("AI_REVIEW_TIME_BUDGET_MIN=20"), "the budget reaches the review");
  const without = reviewArgv({ settings: { workdir: "/data", image: "img", runtime: null, timeBudgetMinutes: 0 }, staged, item, token: "t", resolved: { model: "m", env: {} } }).join(" ");
  assert.ok(!without.includes("TIME_BUDGET"), "off stays off");
});

// The model names a backend; the backend owns the address and the key. A repository never states a place.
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

test("settings refuse a default model whose backend is missing, at startup", async () => {
  const { loadSettings } = await import("../src/service/settings.mjs");
  const dir = mkdtempSync(join(tmpdir(), "svc-backends-"));
  const write = (s) => writeFileSync(join(dir, "service.json"), JSON.stringify({ repos: ["geek/repo"], app: { id: 1 }, ...s }));
  write({ model: "typo/qwen4", backends: { swap: { type: "llama-swap", baseUrl: "x" } } });
  assert.throws(() => loadSettings(dir), /names backend "typo"/);
  write({ defaultBackend: "nope", backends: { swap: { type: "llama-swap", baseUrl: "x" } } });
  assert.throws(() => loadSettings(dir), /defaultBackend "nope" is not in backends/);
  write({ backends: { swap: { type: "made-up", baseUrl: "x" } } });
  assert.throws(() => loadSettings(dir), /type must be one of llama-swap, tiiny, none/);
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
    JSON.stringify({ repos: ["geek/repo"], app: { id: 1 }, backends: { swap: { type: "llama-swap", baseUrl: "https://swap.example.internal/v1" } }, model: "swap/qwen4", defaultBackend: "swap" }),
  );
  const { loadSettings } = await import("../src/service/settings.mjs");
  let settings = loadSettings(dir);
  const server = admin({ // eslint-disable-line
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
    assert.match(await page.text(), /AI review service/);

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

// A mirror keeps every object any PR ever brought in unless it is told not to. The ref is deleted with the review, the
// reflog expires, and the objects go: what is left is the history of the branches, which is what a mirror is for.
test("the pull request's objects leave the mirror with the review", async () => {
  const { pruneMirror } = await import("../src/service/worker.mjs");
  const { execFileSync } = await import("node:child_process");
  const run = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const dir = mkdtempSync(join(tmpdir(), "svc-mirror-"));
  const work = join(dir, "work");
  const mirror = join(dir, "mirror.git");
  mkdirSync(work, { recursive: true });
  run(["init", "-q"], work);
  run(["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "base"], work);
  run(["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "the pull request"], work);
  const prSha = run(["rev-parse", "HEAD"], work).trim();
  // The branch must not point at the PR commit, or the commit is reachable through it and nothing is unreachable: a pull
  // request commit lives on refs/pull/N/head and nowhere else.
  const branch = run(["symbolic-ref", "--short", "HEAD"], work).trim();
  run(["reset", "-q", "--hard", "HEAD~1"], work);
  run(["clone", "-q", "--bare", work, mirror], dir);
  assert.ok(branch, "the fixture has a branch");
  run(["update-ref", "refs/pull/7/head", prSha], mirror);

  assert.ok(run(["cat-file", "-e", `${prSha}^{commit}`], mirror) !== null, "the PR commit is in the mirror");
  assert.equal(pruneMirror(mirror, 7), true);
  assert.throws(() => run(["cat-file", "-e", `${prSha}^{commit}`], mirror), "and it is gone after the review");
});
