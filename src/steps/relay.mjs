// Runs inside the fence. The agent speaks HTTP to this process on the sandbox's own loopback, and this process pipes it
// to the unix socket the parent listens on - the one channel out of a sandbox that has no network at all.
//
// It proxies bytes and nothing else: the per-run token still travels in the child's environment, so this process never
// learns the real key and has no policy of its own.
import { connect } from "node:net";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";

// The shell that starts this relay and then execs the agent. It is the FENCE's argv, not a wrapper around the fence: the
// sandbox is what gives the relay its loopback, so a relay started outside it would listen where the agent cannot reach.
export function relayLaunch({ node, relay, sockPath, port, logFile, argv }) {
  const q = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
  return [
    // Its output goes to a file rather than the inherited pipe: a background process holding the run's stdout open keeps the
    // service waiting on it, and a relay that dies leaves its reason in the run's directory.
    `${q(node)} ${q(relay)} ${q(sockPath)} ${port} >${q(logFile)} 2>&1 &`,
    "R=$!",
    "for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 $R 2>/dev/null || exit 1; sleep 0.1; done",
    `exec ${argv.map(q).join(" ")}`,
    // Newlines, not semicolons: the first line ends in `&`, and `&;` is a syntax error in every shell. Joined with "; " this
    // read as "node relay &; R=$!" and the whole no-network mode was a review that never started.
  ].join("\n");
}

// pathToFileURL, not string surgery: a path with a space or a `#` in it makes the hand-built form disagree with import.meta.url,
// and a relay whose main() never runs is a review with no route to a model. review.mjs and post.mjs guard the same way.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

async function main() {
const [sockPath, portArg] = process.argv.slice(2);
const port = Number(portArg);
if (!sockPath || !Number.isInteger(port) || port <= 0) {
  console.error("[relay] usage: relay.mjs <socket-path> <port>");
  process.exit(2);
}

// Readiness is a real dial, not a stat: the socket file exists on disk even when the sandbox is refused permission to
// connect to it (gVisor refuses host sockets unless --host-uds allows it), so existence proves nothing.
const check = connect(sockPath);
await new Promise((resolve, reject) => {
  check.on("connect", () => {
    check.destroy();
    resolve();
  });
  check.on("error", reject);
}).catch((err) => {
  console.error(`[relay] cannot reach ${sockPath}: ${err.code || err.message}`);
  process.exit(1);
});

const server = createServer((client) => {
  const upstream = connect(sockPath);
  client.pipe(upstream).pipe(client);
  const shut = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", shut);
  upstream.on("error", shut);
});

server.on("error", (err) => {
  console.error(`[relay] cannot listen on 127.0.0.1:${port}: ${err.code || err.message}`);
  process.exit(1);
});
server.listen(port, "127.0.0.1");
}
