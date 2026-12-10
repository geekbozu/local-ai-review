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
