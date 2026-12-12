// What will run, decided without running it.
//
// Everything here is a value: given the facts a run has established - which boundary, whether its runtime is installed,
// where the paths are, what network the agent may have - these return the argv and the environment for the child. Nothing
// in this file reads the environment, spawns a process or touches the filesystem.
//
// That separation is the point. The two defects this feature shipped past a green suite were both a *composition* nobody
// executed: a relay started outside the fence, and shell lines joined with `&;`. A test could assert the shape of an argv
// without ever learning that a shell rejects it. Here the composition is a function with an argument list, so a test can
// call it with facts and execute its answer with a real shell.
//
// One exception, stated rather than implied: the gVisor fence's OCI bundle has to exist on disk before `runsc` can run it, so
// `planFence` writes it. Nothing here reads the environment or spawns a process, and the bundle is the only thing it creates.

import { join } from "node:path";
import { gvisorBundle, sandboxArgv } from "./fence.mjs";
import { relayLaunch } from "./relay.mjs";
import { FINDING_TOOLS } from "../extensions/tool-names.mjs";

// pi's own tools, spelled as pi spells them. `codemode` counts: it is a builtin, loaded by name below.
const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "codemode"];
export const DEFAULT_TOOLS = [...BUILTIN_TOOLS, ...FINDING_TOOLS];

// Every extension file, by path. The list is written by hand: a new extension has to be added here, and `test/plan.test.mjs`
// fails when a file in the directory is missing from it, which is what keeps the two in step.
const EXTENSIONS = ["report-finding.js", "turn-cap.js", "no-progress.js"];

export function extensionFiles(extDir) {
  return EXTENSIONS.map((file) => join(extDir, file));
}

// The agent's arguments: the tools it gets, the prompt it is given, and the extensions it runs. Everything here is what a
// test can assert against directly - there is no second place where a tool is named.
export function agentArgs({ config, extDir, model, systemPromptFile, tools = DEFAULT_TOOLS.join(",") }) {
  return [
    "-p",
    "--mode", "json",
    "--no-session",
    "--no-context-files",
    // The checkout must not supply executable extensions: they would be code from the pull request under review.
    "--no-extensions",
    "--thinking", config.thinking,
    // Plain tool names replace the whole selection, and a custom tool that is not named is silently absent. Declaring every
    // tool the agent may use - data tools and the reporting contract - is what keeps the two lists in step: the extension
    // registers the same names from the same module.
    "--tools", Array.isArray(tools) ? tools.join(",") : tools,
    // Standing instructions belong in the system prompt, where they are weighted more heavily than a user message.
    "--append-system-prompt", systemPromptFile,
    // No MCP: the review reaches nothing outside this machine and its model.
    "--no-mcp",
    // `--no-extensions` also disables the builtin extensions, codemode among them, so a declared `codemode` tool would name
    // nothing. Loading the builtin by name gives the tool without re-opening the checkout's path.
    "-e", "builtin:codemode",
    ...extensionFiles(extDir).flatMap((file) => ["-e", file]),
    "--model", `local/${model}`,
  ];
}

// With no network the agent reaches the model through a relay on the sandbox's own loopback, which pipes to a unix socket
// this process serves. The launcher is the *inner* command: whatever fence wraps it, the relay is started inside.
export function innerArgv({ noNetwork, argv, node, relay, sockPath, port, logFile }) {
  if (!noNetwork) return argv;
  return ["/bin/sh", "-c", relayLaunch({ node, relay, sockPath, port, logFile, argv })];
}

// The fence. `available` is supplied rather than probed: the caller measures the world, this decides what to run, so a test
// can hand it facts instead of a device.
//
// Returns `{ file, argv, childEnv }`. `childEnv` is null for bubblewrap, which sets the child's environment from its own
// argv (`--clearenv` and `--setenv`) - passing one here as well is how a container-boundary review once ran with PATH and
// nothing else.
export function planFence({
  boundary,
  sandbox = true,
  noNetwork = false,
  workspace,
  io,
  agentDir,
  findingsFile,
  modelSocket = null,
  hides = [],
  envForChild = {},
  argv,
  available = { bwrap: false, runsc: false },
  runscPath = "runsc",
  uid,
  gid,
}) {
  // The two fences bound these in different orders before the extraction, and a refactor is not the place to discover whether
  // that mattered: each keeps its own list.
  const writable = (socket) =>
    boundary === "bwrap"
      ? [agentDir, findingsFile, ...(socket ? [socket] : [])]
      : [findingsFile, agentDir, ...(socket ? [socket] : [])];

  if (!sandbox) {
    // A test seam, not a setting: settings has no value that reaches this.
    return { file: argv[0], argv: argv.slice(1), childEnv: envForChild };
  }

  if (boundary === "gvisor") {
    if (!available.runsc) {
      throw new Error(
        `boundary is "gvisor", so runsc must be runnable at ${runscPath}: it is the runtime binary that provides the fence`,
      );
    }
    const bundle = gvisorBundle({
      argv,
      workspace,
      io,
      // The two files, not the directory: a writable io would let the agent replace the event stream. The model socket is
      // inside io, which is bound read-only, so it is bound again where the sandbox can reach it.
      writable: writable(modelSocket),
      hides,
      envForChild,
      // Under the run's io, which is bound read-only: the bundle describes the sandbox and runsc's state holds the control
      // socket, so neither may be inside the one bind the agent can write.
      bundleDir: join(io, "gvisor-bundle"),
      runscPath,
      noNetwork,
      uid,
      gid,
    });
    return { ...bundle, childEnv: envForChild };
  }

  if (boundary === "bwrap") {
    if (!available.bwrap) {
      throw new Error('boundary is "bwrap" and bubblewrap is not installed: the review will not run unfenced');
    }
    const sandboxed = sandboxArgv({
      hide: hides,
      argv,
      workspace,
      // The run's io, read-only, as the gVisor bundle binds it: the event stream and the outcome are the record of the run.
      readable: [io],
      // The socket sits in the state directory, which this fence masks, so it is bound back in with the other files.
      writable: writable(modelSocket),
      envForChild,
      noNetwork,
    });
    return { ...sandboxed, childEnv: null };
  }

  throw new Error(`boundary must be "gvisor" or "bwrap"; got ${JSON.stringify(boundary)}`);
}
