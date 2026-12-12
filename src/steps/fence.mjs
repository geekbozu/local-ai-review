// The fence around the agent: two of them, one seam.
//
// gVisor is the technology; `runsc` is its runtime binary. Two ways to give the agent a world of its own, and the
// deployment picks one:
//
//   bwrap   bubblewrap. Needs SYS_ADMIN, SYS_PTRACE and unconfined seccomp on the container; the agent gets its own mount
//           namespace with `/data` masked, its own PID namespace and a fresh /proc.
//   gvisor  runsc, invoked by the service for this one process. The agent runs on a user-space kernel whose root is this
//           container's filesystem read-only, with the state directory masked, the workspace writable and the run's io bound:
//           no capability to grant and its own namespaces. No Docker socket, no container of its own.
//
// Both return { file, argv } where `file` is what to execute; a null file means no fence at all, which only a development
// machine may ask for and review.mjs refuses without saying so in config.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// bwrap is only present where it is installed, and a review that cannot establish its declared boundary fails rather than
// running with less.
export function bwrapAvailable() {
  try {
    execFileSync("bwrap", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function runscAvailable(runscPath = "runsc") {
  try {
    execFileSync(runscPath, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// bubblewrap, as before: the root is read read-only, the paths to hide are masked after the root bind (bwrap applies mounts
// in order, so a mask before it is buried), and the workspace is bound last so a checkout under a masked parent stays
// visible.
export function sandboxArgv({ argv, workspace, writable = [], readable = [], envForChild = {}, hide = [], noNetwork = false }) {
  const args = [
    // --unshare-user with --unshare-net, not --unshare-net alone: bubblewrap configures the loopback of the namespace it
    // creates, and without a user namespace it fails with "loopback: Failed RTM_NEWADDR: No child processes". With both it
    // brings lo up itself (flags 0x9, measured), so the relay has a loopback to bind and nothing extra is needed.
    ...(noNetwork ? ["--unshare-net", "--unshare-user"] : []),
    "--ro-bind", "/", "/",
    ...hide.flatMap((path) => ["--tmpfs", path]),
    "--bind", workspace, workspace,
    "--tmpfs", "/root",
    "--tmpfs", "/run",
    "--tmpfs", "/tmp",
    "--dev", "/dev",
    "--proc", "/proc",
    "--unshare-pid",
    "--die-with-parent",
    "--clearenv",
    "--cap-drop", "ALL",
  ];
  for (const [key, value] of Object.entries(envForChild || {})) {
    if (value !== undefined && value !== null) args.push("--setenv", key, String(value));
  }
  // Paths the agent may read but not write: the run's io, which holds the event stream and the outcome. Read-only, and bound
  // after the masks so a state directory that is otherwise hidden is still readable where it is meant to be.
  for (const path of readable) args.push("--ro-bind", path, path);
  // The files the agent may write, bound individually: a writable directory would let it replace the event stream. bwrap
  // refuses a bind whose source does not exist ("Can't find source path"), so a missing findings file fails the whole run with
  // a message about mounts rather than about findings.
  for (const path of writable) {
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) writeFileSync(path, "");
    args.push("--bind", path, path);
  }
  args.push("--chdir", workspace, ...argv);
  return { file: "bwrap", argv: args };
}

// An OCI bundle for `runsc run`: the root filesystem is the workspace and the run's io, and nothing else exists in its
// world. `root` is read-only; the two writable paths are mounted rw over it.
export function gvisorBundle({
  argv,
  workspace,
  io,
  writable = [],
  envForChild = {},
  bundleDir,
  runscPath = "runsc",
  // No network at all: the sandbox gets netstack's own loopback and nothing else, and its one route out is a unix socket.
  noNetwork = false,
  // Paths masked by a tmpfs, in order, before the binds: the root is the host's filesystem, so the mask is explicit.
  hides = [],
  // The uid this process runs as. Injectable so the unprivileged case can be asserted from a test that runs as either.
  uid = process.getuid?.(),
  gid = process.getgid?.(),
}) {
  rmSync(bundleDir, { recursive: true, force: true });
  mkdirSync(bundleDir, { recursive: true });
  const spec = {
    ociVersion: "1.0.0",
    process: {
      // No capability set at all: runsc's kernel is the boundary, and the agent has no use for any.
      capabilities: { bounding: [], effective: [], permitted: [], inheritable: [], ambient: [] },
      args: argv,
      env: Object.entries(envForChild || {}).map(([k, v]) => `${k}=${v ?? ""}`),
      cwd: workspace,
      user: { uid: 0, gid: 0 },
    },
    root: { path: "/", readOnly: true },
    mounts: [
      { destination: "/proc", type: "proc", source: "proc" },
      // The root is the host's filesystem, so the mask is explicit - the same list bubblewrap applies, from the caller, because
      // the state directory is where service.json was found and not necessarily /data. Without this the agent could read the
      // App key, every backend key and the ledger inside the fence.
      ...hides.map((path) => ({ destination: path, type: "tmpfs", source: "tmpfs", options: ["nosuid", "nodev", "mode=755"] })),
      { destination: "/root", type: "tmpfs", source: "tmpfs", options: ["nosuid", "nodev", "mode=755"] },
      { destination: "/run", type: "tmpfs", source: "tmpfs", options: ["nosuid", "nodev", "mode=755"] },
      { destination: "/dev", type: "tmpfs", source: "tmpfs", options: ["nosuid", "strictatime", "mode=755", "size=65536k"] },
      { destination: workspace, type: "bind", source: workspace, options: ["rbind", "rw"] },
      // The run's io is read-only, exactly as bubblewrap binds it: outcome.json decides post-or-not and events.jsonl feeds
      // the posted turn count, so neither may be writable by the process whose review they describe.
      { destination: io, type: "bind", source: io, options: ["rbind", "ro"] },
      ...writable.map((path) => {
        mkdirSync(dirname(path), { recursive: true });
        if (!existsSync(path)) writeFileSync(path, "");
        return { destination: path, type: "bind", source: path, options: ["rbind", "rw"] };
      }),
    ],
    linux: {
      // With a network the argv says --network=host: the model key never reaches the agent, it sees a loopback proxy in this
      // process's namespace, so isolating the network would cut it off from the route to a model. With none, the argv says
      // --network=none and the only route out is the unix socket bound into this bundle.
      namespaces: [
        // A user namespace is what makes the sandbox unprivileged, and it needs a mapping or runsc cannot set a uid at all:
        // rootless runsc fails with "unable to run a rootless container without userns", and a user namespace with no
        // mappings fails with "failed to set UID: invalid argument". The sandbox's uid 0 is this process's uid, mapped - so
        // the agent is root inside its own world and nobody outside it, and /proc/1/environ inside shows only the
        // whitelisted child environment.
        ...(uid === 0 || uid === undefined ? [] : [{ type: "user" }]),
        { type: "pid" },
        { type: "ipc" },
        { type: "uts" },
        { type: "mount" },
        { type: "cgroup" },
      ],
      ...(uid === 0 || uid === undefined
        ? {}
        : {
            uidMappings: [{ containerID: 0, hostID: uid, size: 1 }],
            gidMappings: [{ containerID: 0, hostID: gid ?? uid, size: 1 }],
          }),
    },
  };
  writeFileSync(join(bundleDir, "config.json"), JSON.stringify(spec, null, 2));
  // --host-uds=open is what makes the unix socket reachable at all: gVisor refuses a connect to a host socket by policy
  // (--host-uds defaults to none) and says so in its log. open is connect-only - the sandbox still cannot create or bind a
  // host socket - but it is not per-socket: it allows connecting to every host socket the container can see, and there is no
  // per-path allowlist in gVisor. Never create or all.
  //
  // Three other flags are not policy, they are what "nested inside a container" means, and each was measured failing without it:
  //
  //   --root            runsc's default state directory is /var/run/runsc, which belongs to root; a service running as its own
  //                     user gets "mkdir /var/run/runsc: permission denied" before a sandbox exists.
  //   --ignore-cgroups  a container's /sys/fs/cgroup is read-only: "cannot set up cgroup for root: read-only file system".
  //                     The bundle asks for no cgroup resources, so there is nothing to enforce and nothing lost.
  //   --network=host    none means "just loopback using netstack" - its own loopback, and the proxy holding the model key is
  //                     on this process's. host is what makes the proxy reachable; the admin port is reachable too and answers
  //                     only to the token, which is what the token is for.
  const state = join(bundleDir, "runsc-state");
  mkdirSync(state, { recursive: true });
  return {
    file: runscPath,
    argv: [
      `--root=${state}`,
      "--ignore-cgroups",
      // host, not none: with no network the sandbox has netstack's own loopback, which is where the relay binds and what it
      // needs; the container's loopback stays unreachable from it (measured, ECONNREFUSED).
      noNetwork ? "--network=none" : "--network=host",
      ...(noNetwork ? ["--host-uds=open"] : []),
      "run",
      "--bundle",
      bundleDir,
      `ai-review-${process.pid}`,
    ],
  };
}
