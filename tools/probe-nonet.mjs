// Answers the one question the no-network design rests on: inside a gVisor sandbox started with no network, is there a
// working loopback (and a working unix socket), and is this container's loopback unreachable?
//
// Run it where `runsc` is runnable:   node tools/probe-nonet.mjs
// It needs no service settings, no App key, and no model. Three lines of output, one verdict.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gvisorBundle, runscAvailable } from "../src/steps/fence.mjs";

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

// Two listeners in front of the fence: a TCP port on this container's loopback (stand-in for the admin API) and a unix
// socket (stand-in for the key proxy).
const admin = createServer((s) => s.end("admin"));
await new Promise((done) => admin.listen(0, "127.0.0.1", done));
const adminPort = admin.address().port;

const proxy = createServer((s) => s.end("PONG"));
await new Promise((done) => proxy.listen(sock, done));

const node = process.execPath;
const probe = [
  // 1. Own loopback, two processes inside the sandbox. This is what the relay needs.
  `${node} -e 'const n=require("net");const s=n.createServer(c=>c.end("PONG")).listen(18099,"127.0.0.1",()=>{const c=n.connect(18099,"127.0.0.1",()=>{console.log("OWN_LOOPBACK_OK");c.destroy();s.close()});c.on("error",e=>{console.log("OWN_LOOPBACK_FAIL",e.code);s.close()})})'`,
  // 2. This container's loopback. This is the route the design claims is gone.
  `${node} -e 'const n=require("net");const c=n.connect(${adminPort},"127.0.0.1",()=>{console.log("CONTAINER_REACHABLE");process.exit(0)});c.on("error",e=>{console.log("CONTAINER_UNREACHABLE",e.code);process.exit(0)});setTimeout(()=>{console.log("CONTAINER_UNREACHABLE overtime")},4000)'`,
  // 3. The unix socket it would have to use instead.
  `${node} -e 'const n=require("net");const c=n.connect(${sock},()=>c.write("hi"));c.on("data",d=>{console.log("UNIX_SOCKET_OK",String(d).trim());process.exit(0)});c.on("error",e=>{console.log("UNIX_SOCKET_FAIL",e.code);process.exit(1)})'`,
].join("; ");

const bundle = gvisorBundle({
  argv: ["/bin/sh", "-c", probe],
  workspace: ws,
  io,
  writable: [sock],
  envForChild: { PATH: "/usr/bin:/bin", HOME: "/tmp" },
  bundleDir: join(dir, "bundle"),
});

// One edit to the argv and nothing else: the fence asks for the container's network so the key proxy is reachable, and this
// probe asks what happens when it does not.
const argv = bundle.argv.map((a) => (a === "--network=host" ? "--network=none" : a));

let out = "";
try {
  out = execFileSync(bundle.file, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });
} catch (err) {
  out = String(err.stdout || "") + String(err.stderr || "");
}

admin.close();
proxy.close();
console.log(out.trim());

const own = out.includes("OWN_LOOPBACK_OK");
const reached = out.includes("CONTAINER_REACHABLE");
const unix = out.includes("UNIX_SOCKET_OK");
console.log("");
console.log(`own loopback (the relay needs this): ${own ? "works" : "DOES NOT WORK"}`);
console.log(`container loopback (the admin route): ${reached ? "REACHABLE - design does not hold" : "unreachable"}`);
console.log(`unix socket (the proxy route): ${unix ? "works" : "DOES NOT WORK"}`);
console.log("");
console.log(own && unix && !reached ? "VERDICT: the no-network design works under runsc." : "VERDICT: not buildable as designed; see the line that failed.");
process.exit(own && unix && !reached ? 0 : 1);
