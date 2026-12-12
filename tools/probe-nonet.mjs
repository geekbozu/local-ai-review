// Answers the one question the no-network design rests on: inside a gVisor sandbox started with no network, is there a
// working loopback (and a working unix socket), and is this container's loopback unreachable?
//
// Run it where `runsc` is runnable:   node tools/probe-nonet.mjs
// It needs no service settings, no App key, and no model. Three lines of output, one verdict.
//
// The probes are files rather than `node -e` strings: a path interpolated into a shell-quoted one-liner is how this probe
// first reported a unix socket that had never been dialled - the path became a regex literal, the script threw, and the
// verdict matched its own echoed source line.
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gvisorBundle, runscAvailable } from "../src/steps/fence.mjs";

// Each probe prints exactly one marker line on success and one on failure, so the verdict reads lines rather than substrings.
export function probes({ io, sock, sockViaRoot, adminPort, nonce = randomBytes(8).toString("hex"), node = process.execPath }) {
  const own = join(io, "probe-own-loopback.mjs");
  const container = join(io, "probe-container-loopback.mjs");
  const unix = join(io, "probe-unix-socket.mjs");
  const viaRoot = join(io, "probe-unix-socket-via-root.mjs");

  writeFileSync(
    own,
    `import { createServer, connect } from "node:net";
const s = createServer((c) => c.end("PONG")).listen(18099, "127.0.0.1", () => {
  const c = connect(18099, "127.0.0.1", () => { console.log("OWN_LOOPBACK_OK"); c.destroy(); s.close(); });
  c.on("error", (e) => { console.log("OWN_LOOPBACK_FAIL", e.code); s.close(); });
});
s.on("error", (e) => console.log("OWN_LOOPBACK_FAIL", e.code));
`,
  );

  writeFileSync(
    container,
    `import { connect } from "node:net";
const c = connect(${JSON.stringify(adminPort)}, "127.0.0.1", () => { console.log("CONTAINER_REACHABLE"); process.exit(0); });
c.on("error", (e) => { console.log("CONTAINER_UNREACHABLE", e.code); process.exit(0); });
setTimeout(() => { console.log("CONTAINER_UNREACHABLE", "timeout"); }, 4000);
`,
  );

  // A nonce, echoed by the listener: "the connect did not error" is not a round trip, and this probe has already reported two
  // failures that were its own. Only the listener can produce these bytes.
  const roundTrip = (file, target, marker) =>
    writeFileSync(
      file,
      `import { connect } from "node:net";
const nonce = ${JSON.stringify(nonce)};
const c = connect(${JSON.stringify(target)}, () => c.write(nonce));
c.on("data", (d) => {
  const seen = String(d).trim();
  if (seen === nonce) { console.log("${marker}_OK", seen.slice(0, 8)); process.exit(0); }
  console.log("${marker}_FAIL", "wrong bytes", seen.slice(0, 20)); process.exit(1);
});
c.on("error", (e) => { console.log("${marker}_FAIL", e.code); process.exit(1); });
setTimeout(() => { console.log("${marker}_FAIL", "timeout"); process.exit(1); }, 8000);
`,
    );

  roundTrip(unix, sock, "UNIX_SOCKET");

  // The discriminator: the same socket reached through the read-only root instead of a bind mount. The bundle's root is the
  // host root, so a socket outside the mount set is visible without being bound - a different gofer path for the same connect.
  roundTrip(viaRoot, sockViaRoot, "UNIX_SOCKET_VIA_ROOT");

  return [own, container, unix, viaRoot].map((file) => `${node} ${file}`).join("; ");
}

async function main() {
  if (!runscAvailable()) {
    console.error("runsc is not runnable here; this probe only means something on the host that will run reviews");
    process.exit(2);
  }

  // /var/tmp, not os.tmpdir(): the fence masks /tmp, so a fixture built there is buried by the bind set being tested.
  const base = existsSync("/var/tmp") ? "/var/tmp" : tmpdir();
  const dir = mkdtempSync(join(base, "probe-nonet-"));
  const ws = join(dir, "work");
  const io = join(dir, "io");
  mkdirSync(ws, { recursive: true });
  mkdirSync(io, { recursive: true });
  const sock = join(io, "model.sock");
  // Outside every mount in the bundle: /tmp, /run, /root and /dev are masked or tmpfs'd, so this is a plain path under the
  // read-only root. Not in `writable`, deliberately - binding it is the thing being tested against.
  const rootDir = mkdtempSync(join(base, "probe-root-"));
  const sockViaRoot = join(rootDir, "model.sock");

  // Two listeners in front of the fence: a TCP port on this container's loopback (stand-in for the admin API) and a unix
  // socket (stand-in for the key proxy).
  const admin = createServer((s) => s.end("admin"));
  await new Promise((done) => admin.listen(0, "127.0.0.1", done));
  const adminPort = admin.address().port;
  const nonce = randomBytes(8).toString("hex");
  const echo = (s) => s.on("data", (d) => s.end(d));
  const proxy = createServer(echo);
  await new Promise((done) => proxy.listen(sock, done));
  const proxyViaRoot = createServer(echo);
  await new Promise((done) => proxyViaRoot.listen(sockViaRoot, done));

  const bundle = gvisorBundle({
    argv: ["/bin/sh", "-c", probes({ io, sock, sockViaRoot, adminPort, nonce })],
    workspace: ws,
    io,
    writable: [sock],
    envForChild: { PATH: "/usr/bin:/bin", HOME: "/tmp" },
    bundleDir: join(dir, "bundle"),
  });

  // One edit to the argv and nothing else: the fence asks for the container's network so the key proxy is reachable, and this
  // probe asks what happens when it does not.
  // Two changes to the argv, both printed below so the result is readable without guessing what was measured:
  //   --network=none    the design's premise
  //   --host-uds=open   gVisor refuses a host unix socket by policy without it, and open is connect-only: the least it can be
  const argv = bundle.argv.flatMap((a) =>
    a === "--network=host" ? ["--network=none", "--host-uds=open"] : [a],
  );

  const out = await new Promise((resolve) => {
    const child = spawn(bundle.file, argv, { stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout.on("data", (d) => (text += d));
    child.stderr.on("data", (d) => (text += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 180000);
    child.on("close", () => {
      clearTimeout(timer);
      resolve(text);
    });
  });
  admin.close();
  proxy.close();
  proxyViaRoot.close();
  console.log(bundle.file, argv.slice(0, 4).join(" "), "…");
  console.log(out.trim());

  // Line-anchored: a marker inside a stack trace or an echoed source line is not a result.
  const line = (marker) => new RegExp(`^${marker}( |$)`, "m").test(out);
  const own = line("OWN_LOOPBACK_OK");
  const reached = line("CONTAINER_REACHABLE");
  const unix = line("UNIX_SOCKET_OK");
  const viaRoot = line("UNIX_SOCKET_VIA_ROOT_OK");

  console.log("");
  console.log(`own loopback (the relay needs this): ${own ? "works" : "DOES NOT WORK"}`);
  console.log(`container loopback (the admin route): ${reached ? "REACHABLE - design does not hold" : "unreachable"}`);
  console.log(`unix socket through a bind mount: ${unix ? "works" : "DOES NOT WORK"}`);
  console.log(`unix socket through the read-only root: ${viaRoot ? "works" : "DOES NOT WORK"}`);
  console.log("");
  const ok = own && (unix || viaRoot) && !reached;
  console.log(
    ok
      ? `VERDICT: the no-network design works under runsc${viaRoot && !unix ? ", with the socket outside the bind set" : ""}.`
      : "VERDICT: not buildable as designed; see the line that failed.",
  );
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
