import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bwrapAvailable, runscAvailable, sandboxArgv, gvisorBundle } from "../src/steps/fence.mjs";

// The fences, run for real. Every other fence test asserts the shape of an argv or an OCI spec, which cannot tell you whether
// a sandbox starts or what it can reach - the two failures that reached a real host were a flag whose name meant the opposite
// of what it looked like, and a spec that asked for no user namespace. This starts one and asks it.
//
// The probe is the same inside both fences:
//   write the workspace      -> must succeed, the agent edits files there
//   write the run's io       -> must fail, outcome.json and events.jsonl decide what gets posted
//   read a file outside      -> must fail, /data holds the App key
//   read the parent's env    -> must be empty, the model key is behind a proxy in the parent
const PROBE = [
  'echo ok > "$WS/probe" 2>/dev/null && cat "$WS/probe" || echo WS_FAIL',
  'echo no > "$IO/probe" 2>/dev/null && echo IO_WRITABLE || echo IO_READONLY',
  'cat "$OUTSIDE/secret" 2>/dev/null && echo OUTSIDE_READABLE || echo OUTSIDE_MASKED',
  'test -n "$PARENT_SECRET" && echo ENV_LEAKED || echo ENV_CLEAR',
].join("; ");

// Not os.tmpdir(): the fence masks /tmp inside the sandbox, so a fixture built there is buried by the same bind set the test
// is checking. /var/tmp is where a container keeps one that outlives the mask.
const base = process.env.FENCE_TEST_DIR || (existsSync("/var/tmp") ? "/var/tmp" : tmpdir());

// The parent holds a secret the child must not see. Without this the ENV_CLEAR leg proves nothing, because the variable it
// looks for never existed in either process.
process.env.PARENT_SECRET = "the-parent-held-this";

function fixture() {
  const dir = mkdtempSync(join(base, "fence-run-"));
  const ws = join(dir, "work");
  const io = join(dir, "io");
  const outside = join(dir, "outside");
  for (const d of [ws, io, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(io, "outcome.json"), "{}");
  writeFileSync(join(io, "findings.jsonl"), "");
  writeFileSync(join(outside, "secret"), "app-key");
  return { dir, ws, io, outside };
}

const runProbe = ({ file, argv }) =>
  execFileSync(file, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000 }).trim();

const expectFenced = (out, what) => {
  assert.match(out, /ok/, `${what}: the workspace is writable`);
  assert.match(out, /IO_READONLY/, `${what}: the run's io cannot be written`);
  assert.match(out, /OUTSIDE_MASKED/, `${what}: a path outside the workspace is not readable`);
  assert.match(out, /ENV_CLEAR/, `${what}: the parent's environment does not reach the child`);
};

test("bubblewrap: a sandbox really starts, and the boundary holds", { skip: !bwrapAvailable() && "bwrap is not installed here" }, () => {
  const { ws, io, outside } = fixture();
  const { file, argv } = sandboxArgv({
    argv: ["/bin/sh", "-c", PROBE],
    workspace: ws,
    writable: [join(io, "findings.jsonl")],
    envForChild: { WS: ws, IO: io, OUTSIDE: outside, PARENT_SECRET: undefined },
    hide: [outside],
  });
  const out = runProbe({ file, argv });
  expectFenced(out, "bwrap");
});

test("gvisor: a sandbox really starts, and the boundary holds", { skip: !runscAvailable() && "runsc is not runnable here" }, () => {
  const { dir, ws, io, outside } = fixture();
  // The spec has no mount for the outside directory at all, so it is absent rather than masked - the same claim, tested the
  // way gVisor makes it.
  const child = gvisorBundle({
    argv: ["/bin/sh", "-c", PROBE],
    workspace: ws,
    io,
    writable: [join(io, "findings.jsonl")],
    envForChild: { WS: ws, IO: io, OUTSIDE: outside, PATH: "/usr/bin:/bin", PARENT_SECRET: undefined },
    bundleDir: join(dir, "bundle"),
  });
  const out = runProbe(child);
  assert.match(out, /gvisor|ok/, "the sandbox ran");
  expectFenced(out, "gvisor");
  assert.ok(existsSync(join(ws, "probe")), "and the workspace write is on the real filesystem");
  assert.equal(readFileSync(join(ws, "probe"), "utf8").trim(), "ok");
});

// The no-network mode, run for real: the sandbox has one loopback of its own, a relay on it, and no route to this
// container. This is the shape a review uses when the deployment locks the agent's network.
test("bwrap with no network: the relay reaches the socket, this container does not exist", { skip: !bwrapAvailable() && "bwrap is not installed here" }, async () => {
  const { startKeyProxy } = await import("../src/steps/proxy.mjs");
  const { createServer } = await import("node:net");
  const { createServer: createHttpServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");

  const dir = mkdtempSync(join(base, "fence-nonet-"));
  const ws = join(dir, "work");
  const io = join(dir, "io");
  for (const d of [ws, io]) mkdirSync(d, { recursive: true });
  const sock = join(io, "model.sock");

  const upstream = createHttpServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => upstream.listen(0, "127.0.0.1", done));
  const proxy = await startKeyProxy({ target: `http://127.0.0.1:${upstream.address().port}/v1`, realKey: "k", socketPath: sock });

  // A port this container listens on, as a stand-in for the admin API: the sandbox must not reach it.
  const admin = createServer((s) => s.end("admin"));
  await new Promise((done) => admin.listen(0, "127.0.0.1", done));

  const relay = fileURLToPath(new URL("../src/steps/relay.mjs", import.meta.url));
  const node = process.execPath;

  // Probes as files, not `node -e` strings: a shell-quoted one-liner carrying CRLF escapes and a token is how two previous
  // probes reported failures that were their own. These carry no quoting at all.
  const relayCheck = join(io, "check-relay.mjs");
  writeFileSync(
    relayCheck,
    `import { request } from "node:http";
const req = request({ host: "127.0.0.1", port: 47822, path: "/v1/chat/completions", method: "POST",
  headers: { authorization: "Bearer ${proxy.token}", "content-length": 2 } }, (res) => {
  let body = "";
  res.on("data", (d) => (body += d));
  res.on("end", () => console.log(body.includes('"ok":true') ? "RELAY_OK" : "RELAY_BAD " + body));
});
req.on("error", (e) => console.log("RELAY_FAIL", e.code));
req.end("{}");
`,
  );

  const adminCheck = join(io, "check-admin.mjs");
  writeFileSync(
    adminCheck,
    `import { connect } from "node:net";
const c = connect(${admin.address().port}, "127.0.0.1", () => { console.log("ADMIN_REACHABLE"); process.exit(0); });
c.on("error", (e) => { console.log("ADMIN_UNREACHABLE", e.code); process.exit(0); });
setTimeout(() => { console.log("ADMIN_UNREACHABLE", "timeout"); process.exit(0); }, 4000);
`,
  );

  // The product's launcher, not a hand-written copy: the copy was a shell script that parsed, so this test passed while the
  // real one handed the shell "… &; R=$!".
  const { relayLaunch } = await import("../src/steps/relay.mjs");
  const launch = relayLaunch({
    node: process.execPath,
    relay,
    sockPath: sock,
    port: 47822,
    // A writable path: the io bind is read-only except its named files, and the launcher redirects here before it starts.
    logFile: join(ws, "relay.log"),
    argv: ["/bin/sh", "-c", `${node} ${relayCheck}\n${node} ${adminCheck}`],
  });

  const { file, argv } = sandboxArgv({
    argv: ["/bin/sh", "-c", launch],
    workspace: ws,
    writable: [sock],
    envForChild: { PATH: ["/usr/local/bin", "/usr/bin", "/bin"].join(":"), HOME: "/tmp" },
    noNetwork: true,
  });

  const out = await new Promise((resolve) => {
    const child = spawn(file, argv, { stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout.on("data", (d) => (text += d));
    child.stderr.on("data", (d) => (text += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    child.on("close", () => {
      clearTimeout(timer);
      resolve(text);
    });
  });
  proxy.server.close();
  admin.close();
  upstream.close();

  assert.match(out, /RELAY_OK/, `the model's reply came back through the relay: ${out.slice(-300)}`);
  assert.match(out, /ADMIN_UNREACHABLE/, "and this container's loopback is not in the sandbox");
});
