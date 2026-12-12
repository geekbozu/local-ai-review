import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";

const win = process.platform === "win32";

// The deployment's mode reaches every fence, and a mode nothing honours is worse than no mode: the agent would keep a
// network while the setting said otherwise.
test("both fences are given the mode, and the gvisor one asks for the socket permission", async () => {
  const { gvisorBundle, sandboxArgv } = await import("../src/steps/fence.mjs");
  const dir = mkdtempSync(join(tmpdir(), "nonet-"));
  const args = { argv: ["pi"], workspace: join(dir, "work"), io: join(dir, "io"), bundleDir: join(dir, "bundle") };

  const locked = gvisorBundle({ ...args, noNetwork: true });
  assert.ok(locked.argv.includes("--network=none"), "no interfaces at all");
  assert.ok(locked.argv.includes("--host-uds=open"), "and the one socket it may connect to");
  assert.ok(!locked.argv.includes("--host-uds=all"), "connect-only: never bind or create host sockets");

  const open = gvisorBundle({ ...args, bundleDir: join(dir, "bundle-open") });
  assert.ok(open.argv.includes("--network=host"), "the default is the container's network");
  assert.ok(!open.argv.some((a) => a.startsWith("--host-uds")), "and no socket permission it does not need");

  const bwrapLocked = sandboxArgv({ argv: ["pi"], workspace: join(dir, "work"), noNetwork: true });
  assert.ok(bwrapLocked.argv.includes("--unshare-net"), "bubblewrap's equivalent");
  assert.ok(bwrapLocked.argv.includes("--unshare-user"), "which needs a user namespace to configure its own loopback");
  const bwrapOpen = sandboxArgv({ argv: ["pi"], workspace: join(dir, "work") });
  assert.ok(!bwrapOpen.argv.includes("--unshare-net"), "and nothing else unshared when the agent keeps a network");
});

test("the mode is a deployment setting with a safe default", async () => {
  const { loadSettings, DEFAULTS } = await import("../src/service/settings.mjs");
  assert.equal(DEFAULTS.agentNetwork, "socket", "a deployment that says nothing gets no network");
  const dir = mkdtempSync(join(tmpdir(), "settings-"));
  const file = join(dir, "service.json");
  const { writeFileSync } = await import("node:fs");
  const base = { app: { id: 1 }, owners: ["someone"], repos: ["o/r"], backends: { swap: { type: "llama-swap", baseUrl: "http://127.0.0.1:1/v1", key: "k" } }, default: { model: "swap/m" } };

  writeFileSync(file, JSON.stringify(base));
  assert.equal(loadSettings(dir).agentNetwork, "socket");
  writeFileSync(file, JSON.stringify({ ...base, agentNetwork: "full" }));
  assert.equal(loadSettings(dir).agentNetwork, "full", "the escape exists, and is chosen in words");
  writeFileSync(file, JSON.stringify({ ...base, agentNetwork: "none" }));
  assert.throws(() => loadSettings(dir), /agentNetwork must be "socket" or "full"/);
});

// The route itself: a unix socket the parent serves, a relay on a loopback, and a request that comes back with the body.
// Skipped on Windows, which has no unix sockets.
test("the relay carries a request from its loopback to the parent's socket", { skip: win && "AF_UNIX is not on Windows" }, async () => {
  const { startKeyProxy } = await import("../src/steps/proxy.mjs");
  const { createServer: createHttpServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  const sock = join(dir, "model.sock");

  // Upstream stands in for the model endpoint: the proxy must reach it and hold the key while doing so.
  let seen = null;
  const upstream = createHttpServer((req, res) => {
    seen = req.headers.authorization;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => upstream.listen(0, "127.0.0.1", done));

  const proxy = await startKeyProxy({
    target: `http://127.0.0.1:${upstream.address().port}/v1`,
    realKey: "real-key",
    socketPath: sock,
  });

  const relay = spawn(process.execPath, [join(import.meta.dirname, "..", "src", "steps", "relay.mjs"), sock, "47821"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((done) => setTimeout(done, 400));

  const body = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: 47821, path: "/v1/chat/completions", method: "POST", headers: { authorization: `Bearer ${proxy.token}` } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve(text));
    });
    req.on("error", reject);
    req.end("{}");
  });

  relay.kill();
  proxy.server.close();
  upstream.close();
  assert.equal(JSON.parse(body).ok, true, "the request made it through both hops");
  assert.equal(seen, "Bearer real-key", "and the key was added outside the sandbox");
});

// The P0 both reviewers found: the relay has to be started BY the fence, not before it. A relay started first listens in this
// process's network namespace, and the sandbox's own loopback then has nothing on it - every review would die at its first
// model call while the fence tests passed, because those start the relay inside the probe.
test("the relay is the fence's argv, so it runs inside the sandbox", async () => {
  const { sandboxArgv, gvisorBundle } = await import("../src/steps/fence.mjs");
  const { relayLaunch } = await import("../src/steps/relay.mjs");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "launch-"));
  const launch = relayLaunch({
    node: "/usr/bin/node",
    relay: "/app/src/steps/relay.mjs",
    sockPath: join(dir, "model.sock"),
    port: 47821,
    logFile: join(dir, "relay.log"),
    argv: ["pi", "--print"],
  });
  const inner = ["/bin/sh", "-c", launch];

  const bwrap = sandboxArgv({ argv: inner, workspace: dir, noNetwork: true });
  assert.deepEqual(bwrap.argv.slice(-3), inner, "bubblewrap runs the launcher, which starts the relay inside it");
  assert.ok(bwrap.argv.indexOf("--unshare-net") < bwrap.argv.indexOf("/bin/sh"), "and the namespace is unshared first");

  const gvisor = gvisorBundle({ argv: inner, workspace: dir, io: dir, bundleDir: join(dir, "bundle"), noNetwork: true });
  const spec = JSON.parse(readFileSync(join(dir, "bundle", "config.json"), "utf8"));
  assert.deepEqual(spec.process.args, inner, "the bundle's process is the launcher, so runsc starts it in the sandbox");
  assert.ok(gvisor.argv.includes("--network=none"));
});

// Two answers to "where does the state live" is how a fence ends up masking a directory the keys are not in. The state lives
// where service.json was found, and a setting that could move it is refused rather than obeyed.
test("the state directory is where service.json is, and cannot be moved by a key", async () => {
  const { loadSettings } = await import("../src/service/settings.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "workdir-"));
  const base = { app: { id: 1 }, owners: ["someone"], repos: ["o/r"], backends: { swap: { type: "llama-swap", baseUrl: "http://127.0.0.1:1/v1", key: "k" } }, default: { model: "swap/m" } };
  writeFileSync(join(dir, "service.json"), JSON.stringify(base));
  assert.equal(loadSettings(dir).workdir, dir, "the directory it was loaded from");

  writeFileSync(join(dir, "service.json"), JSON.stringify({ ...base, workdir: "/tmp/elsewhere" }));
  assert.throws(() => loadSettings(dir), /workdir is not a setting/, "a key cannot move the state out from behind the mask");
});

// The environment is not a way to move the state: the caller says where it is, so a deployment cannot point the service at a
// directory the fence does not mask.
test("the settings path comes from the caller, not the environment", async () => {
  const { loadSettings } = await import("../src/service/settings.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "path-"));
  writeFileSync(join(dir, "service.json"), JSON.stringify({ app: { id: 1 }, owners: ["someone"], repos: ["o/r"], backends: { s: { type: "none", baseUrl: "http://127.0.0.1:1/v1" } }, default: { model: "s/m" } }));

  process.env.AI_REVIEW_DATA = "/tmp/somewhere-else";
  try {
    assert.equal(loadSettings(dir).workdir, dir, "the directory passed in wins, and the variable does nothing");
  } finally {
    delete process.env.AI_REVIEW_DATA;
  }
});

// Two things are not tolerance and therefore not settings: an unfenced review, and serving every installation by default.
test("a deployment cannot ask for no fence, and must name whose code it reviews", async () => {
  const { loadSettings } = await import("../src/service/settings.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "strict-"));
  const base = { repos: ["o/r"], app: { id: 1 }, owners: ["someone"], backends: { s: { type: "none", baseUrl: "http://127.0.0.1:1/v1" } }, default: { model: "s/m" } };
  const write = (s) => writeFileSync(join(dir, "service.json"), JSON.stringify({ ...base, ...s }));

  write({ boundary: "none" });
  assert.throws(() => loadSettings(dir), /boundary must be "gvisor" or "bwrap"/, "no fence is a seam, not a setting");

  write({ owners: [] });
  assert.throws(() => loadSettings(dir), /owners must name at least one account/, "serving anyone is not the default");

  write({ owners: [], allowAnyInstallation: true });
  assert.equal(loadSettings(dir).allowAnyInstallation, true, "and saying it in those words is allowed");
});

// The launcher is a shell script, and the shell is the only thing that can say whether it is one. Joined with "; " the first
// line read "… &; R=$!", which is a syntax error in every shell, so the whole mode was a review that never started - and the
// tests that asserted its shape were happy, because shape is not syntax.
test("the launcher is a shell script a shell accepts, and it runs what follows", { skip: process.platform === "win32" && !existsSync("/bin/sh") && "no sh" }, async () => {
  const { relayLaunch } = await import("../src/steps/relay.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");

  const dir = mkdtempSync(join(tmpdir(), "launch-sh-"));
  // A relay that outlives the launcher's one-second readiness check, so the exec is reached.
  const relay = join(dir, "relay.mjs");
  writeFileSync(relay, "setTimeout(() => {}, 1500);\n");
  const launch = relayLaunch({
    node: process.execPath,
    relay,
    sockPath: join(dir, "model.sock"),
    port: 47821,
    logFile: join(dir, "relay.log"),
    argv: [process.execPath, "-e", "console.log('AGENT_OK')"],
  });

  execFileSync("sh", ["-n", "-c", launch], { stdio: "pipe" });
  const out = execFileSync("sh", ["-c", launch], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 });
  assert.match(out, /AGENT_OK/, "the shell parsed the script and reached the exec");
});

// A nested settings object merges field by field: `app`, `trust` and `admin` did, `sessions` did not, so an operator setting one
// retention key and keeping the other's default got "sessions.max must be an integer" instead of a running service.
test("one retention key can be set without the other", async () => {
  const { loadSettings } = await import("../src/service/settings.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "sessions-"));
  const base = { app: { id: 1 }, owners: ["someone"], repos: ["o/r"], backends: { s: { type: "none", baseUrl: "http://127.0.0.1:1/v1" } }, default: { model: "s/m" } };
  writeFileSync(join(dir, "service.json"), JSON.stringify({ ...base, sessions: { days: 7 } }));
  assert.deepEqual(loadSettings(dir).sessions, { days: 7, max: 100 }, "the unset one keeps its default");
});

// A keyless endpoint is documented as supported, and "Bearer " with nothing after it is not the same request as no header at all.
test("the proxy sends no authorization header to a keyless endpoint", { skip: win && "AF_UNIX is not on Windows" }, async () => {
  const { startKeyProxy } = await import("../src/steps/proxy.mjs");
  const { createServer } = await import("node:http");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { request } = await import("node:http");

  let seen = "unset";
  const upstream = createServer((req, res) => {
    seen = req.headers.authorization ?? "none";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "keyless-"));
  const proxy = await startKeyProxy({ target: `http://127.0.0.1:${upstream.address().port}/v1`, realKey: "", socketPath: join(dir, "m.sock") });

  const relay = (await import("node:child_process")).spawn(process.execPath, [join(import.meta.dirname, "..", "src", "steps", "relay.mjs"), join(dir, "m.sock"), "47831"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 400));
  await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: 47831, path: "/v1/chat/completions", method: "POST", headers: { authorization: `Bearer ${proxy.token}`, "content-length": 2 } }, (res) => {
      res.resume();
      res.on("end", resolve);
    });
    req.on("error", reject);
    req.end("{}");
  });
  relay.kill();
  proxy.server.close();
  upstream.close();
  assert.equal(seen, "none", "the endpoint saw no authorization header");
});

// The relay's entry guard was the hand-built `file://${argv[1]}` form, which does not match a path containing a space: main()
// never ran, the process exited 0, and the no-network mode had a relay that never listened. Running it from a directory with a
// space in the name is the only way to see that, and a usage error is the observable that proves main() ran.
test("the relay starts from a path with a space in it", async () => {
  const { spawn } = await import("node:child_process");
  const { mkdirSync, copyFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = join(mkdtempSync(join(tmpdir(), "relay space-")), "with space");
  mkdirSync(dir, { recursive: true });
  const copy = join(dir, "relay.mjs");
  copyFileSync(join(import.meta.dirname, "..", "src", "steps", "relay.mjs"), copy);

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [copy], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stderr }));
  });

  assert.equal(result.code, 2, `main() ran and refused the missing arguments (${result.stderr.slice(0, 120)})`);
  assert.match(result.stderr, /usage/);
});
