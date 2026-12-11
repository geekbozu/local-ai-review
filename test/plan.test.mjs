import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DEFAULT_TOOLS, agentArgs, extensionFiles, innerArgv, planFence } from "../src/steps/plan.mjs";
import { FINDING_TOOLS, alreadyFinishedResult, closedResult, finishedResult } from "../src/extensions/tool-names.mjs";

// What will run, asserted as a value. The defects this file guards against were both composition: a relay started outside
// the fence, and shell lines joined so the shell received "&;". Shape assertions passed for both, so the assertions here are
// about the values the product builds - and where a shell is involved, a shell is asked.

const dir = mkdtempSync(join(tmpdir(), "plan-"));
const paths = {
  dir,
  workspace: join(dir, "work"),
  io: join(dir, "io"),
  agentDir: join(dir, "agent"),
  findingsFile: join(dir, "io", "findings.jsonl"),
  modelSocket: join(dir, "io", "model.sock"),
};
for (const path of [paths.workspace, paths.io, paths.agentDir]) mkdirSync(path, { recursive: true });
const base = {
  workspace: paths.workspace,
  io: paths.io,
  agentDir: paths.agentDir,
  findingsFile: paths.findingsFile,
  modelSocket: paths.modelSocket,
  argv: ["pi", "--print"],
  envForChild: { PATH: "/usr/bin" },
};

test("the tools offered are the tools registered, from one list", () => {
  const config = { thinking: "low" };
  const extDir = join(dir, "extensions");
  const args = agentArgs({ config, extDir, model: "m", systemPromptFile: join(dir, "prompt.txt") });
  const offered = args[args.indexOf("--tools") + 1].split(",");

  assert.deepEqual(offered, DEFAULT_TOOLS, "the plan offers exactly its list");
  for (const name of FINDING_TOOLS) assert.ok(offered.includes(name), `${name} is offered to the client`);

  // Every registered extension is loaded, and the list is compared to the directory rather than to itself.
  const loaded = args.flatMap((arg, i) => (args[i - 1] === "-e" ? [arg] : []));
  for (const file of extensionFiles(extDir)) assert.ok(loaded.includes(file), `${file} is loaded`);

  // Compared to the directory, not to itself: a new extension file that nobody lists is copied into the run and never loaded.
  const onDisk = readdirSync(join(import.meta.dirname, "..", "src", "extensions"))
    .filter((f) => f.endsWith(".js") && f !== "tool-names.mjs")
    .sort();
  const planned = extensionFiles(extDir).map((p) => basename(p)).sort();
  assert.deepEqual(planned, onDisk, "every extension on disk is in the plan's list");
});

// Without `terminate` the harness asks for another turn after the review has concluded, and the model spends it calling the
// ending again. Asserted on the value the extension returns, not on the text of the file.
test("the ending is a terminating result, and so is a call after it", () => {
  assert.equal(finishedResult({ clean: false, findings: 3 }).terminate, true);
  assert.equal(alreadyFinishedResult().terminate, true);
  assert.equal(closedResult().terminate, true);
  assert.equal(closedResult().isError, true, "and a call after the end is refused");
});

test("the launcher is the fence's inner command, and a shell accepts it", () => {
  const plain = innerArgv({ noNetwork: false, argv: ["pi", "--print"] });
  assert.deepEqual(plain, ["pi", "--print"], "with a network the agent is the command");

  const locked = innerArgv({
    noNetwork: true,
    argv: ["pi", "--print"],
    node: process.execPath,
    relay: join(dir, "relay.mjs"),
    sockPath: paths.modelSocket,
    port: 47821,
    logFile: join(dir, "relay.log"),
  });
  assert.equal(locked[0], "/bin/sh", "with no network a shell starts the relay and execs the agent");
  assert.match(locked[2], /relay\.mjs/);

  // The string is the product's, and a shell is the only thing that can say whether it is a script.
  const script = join(dir, "launch.sh");
  writeFileSync(script, locked[2]);
  execFileSync("sh", ["-n", script], { stdio: "pipe" });
});

test("the fence carries the mode, and refuses when its runtime is missing", () => {
  const gvisor = planFence({ ...base, boundary: "gvisor", noNetwork: true, available: { runsc: true } });
  assert.ok(gvisor.argv.includes("--network=none"));
  assert.ok(gvisor.argv.includes("--host-uds=open"), "the socket permission, connect-only");
  assert.deepEqual(gvisor.childEnv, base.envForChild, "runsc takes the environment as data");

  const bwrap = planFence({ ...base, boundary: "bwrap", noNetwork: true, hides: ["/data"], available: { bwrap: true } });
  assert.ok(bwrap.argv.includes("--unshare-net"));
  assert.equal(bwrap.childEnv, null, "bubblewrap sets the environment from its own argv");

  assert.throws(() => planFence({ ...base, boundary: "gvisor", available: { runsc: false } }), /runsc must be runnable/);
  assert.throws(() => planFence({ ...base, boundary: "bwrap", available: { bwrap: false } }), /bubblewrap is not installed/);
  assert.throws(() => planFence({ ...base, boundary: "none" }), /boundary must be "gvisor" or "bwrap"/);
});

test("a fence binds the model socket, and a test seam runs the command unfenced", () => {
  const gvisor = planFence({ ...base, boundary: "gvisor", available: { runsc: true } });
  const spec = JSON.parse(readFileSync(join(paths.agentDir, "gvisor-bundle", "config.json"), "utf8"));
  assert.ok(spec.mounts.some((m) => m.destination === paths.modelSocket), "the sandbox can reach the socket");

  const bwrap = planFence({ ...base, boundary: "bwrap", available: { bwrap: true } });
  assert.ok(bwrap.argv.includes(paths.modelSocket), "and so can bubblewrap's");

  const seam = planFence({ ...base, boundary: "gvisor", sandbox: false });
  assert.equal(seam.file, "pi", "no fence was asked for: the command runs as itself");
  assert.deepEqual(seam.argv, ["--print"]);
});

// The two halves of the composition, joined the way review.mjs joins them: the launcher the plan builds is the command the
// fence wraps. Asserted as a value, so a refactor that stops passing one into the other fails here.
test("the fence wraps the launcher, and binds everything the agent needs", () => {
  const inner = innerArgv({
    noNetwork: true,
    argv: ["pi", "--print"],
    node: process.execPath,
    relay: join(dir, "relay.mjs"),
    sockPath: paths.modelSocket,
    port: 47821,
    logFile: join(dir, "relay.log"),
  });
  const fenced = planFence({ ...base, argv: inner, boundary: "bwrap", hides: ["/data"], available: { bwrap: true } });
  assert.deepEqual(fenced.argv.slice(-3), inner, "the launcher is the fenced command, not a wrapper around it");

  // Every path the agent needs is bound, and the order differs per fence on purpose.
  const binds = fenced.argv.flatMap((arg, i) => (arg === "--bind" ? [fenced.argv[i + 1]] : []));
  assert.deepEqual(
    binds,
    [paths.workspace, paths.agentDir, paths.findingsFile, paths.modelSocket],
    "bwrap binds the checkout writable, then the agent dir, the findings file and the socket",
  );
  assert.ok(fenced.argv.includes("/data"), "and masks the state directory");

  const gvisor = planFence({ ...base, argv: inner, boundary: "gvisor", hides: ["/data"], available: { runsc: true } });
  const spec = JSON.parse(readFileSync(join(paths.agentDir, "gvisor-bundle", "config.json"), "utf8"));
  const bound = spec.mounts.filter((m) => m.type === "bind").map((m) => m.destination);
  assert.deepEqual(bound, [paths.workspace, paths.io, paths.findingsFile, paths.agentDir, paths.modelSocket]);
  assert.ok(
    spec.mounts.some((m) => m.destination === "/data" && m.type === "tmpfs"),
    "the mask list reaches the gVisor fence too - it is where the App key lives",
  );
});

// The check inside the extension is what keeps the registered tools and the offered ones in step. It only ever ran on a real
// board until this test existed, which is the failure mode the whole refactor was about.
test("the extension registers exactly the declared tools, and its ending is terminal", async () => {
  process.env.AI_REVIEW_FINDINGS = join(dir, "findings-by-tools.jsonl");
  const { default: register } = await import("../src/extensions/report-finding.js");
  const tools = new Map();
  register({ registerTool: (tool) => tools.set(tool.name, tool), on: () => {}, sendUserMessage: () => {} });
  assert.deepEqual([...tools.keys()].sort(), [...FINDING_TOOLS].sort(), "the registration check passes, and nothing extra is registered");

  const call = (name, params) => tools.get(name).execute("call-1", params);
  await call("report_finding", { name: "a", path: "a.ts", line: 2, severity: "high", confidence: 9, body: "b" });
  const done = await call("finish_review", { clean: false });
  assert.equal(done.terminate, true, "the ending ends the run");

  const again = await call("finish_review", { clean: false });
  assert.equal(again.terminate, true, "and a second ending is answered by terminating, not by asking for another turn");
  const late = await call("report_finding", { name: "b", path: "a.ts", line: 3, severity: "low", confidence: 8, body: "c" });
  assert.equal(late.isError, true, "filing after the end is refused");
  assert.equal(late.terminate, true, "without inviting a retry");
});

// The gVisor bundle bound the run's io read-only and a comment said bubblewrap did the same. It did not: bubblewrap masked the
// state directory and bound back the agent dir, the findings file and the socket, so the two fences gave the agent different
// worlds - the event stream readable under one and gone under the other.
test("both fences give the agent the run's io, read-only", () => {
  const fenced = planFence({ ...base, boundary: "bwrap", hides: ["/data"], available: { bwrap: true } });
  const ro = fenced.argv.flatMap((arg, i) => (arg === "--ro-bind" ? [fenced.argv[i + 1]] : []));
  assert.ok(ro.includes(paths.io), "bubblewrap binds the run's io read-only");

  const gvisor = planFence({ ...base, boundary: "gvisor", hides: ["/data"], available: { runsc: true } });
  const spec = JSON.parse(readFileSync(join(paths.agentDir, "gvisor-bundle", "config.json"), "utf8"));
  const io = spec.mounts.find((m) => m.destination === paths.io);
  assert.deepEqual(io.options, ["rbind", "ro"], "and so does gVisor");
});
