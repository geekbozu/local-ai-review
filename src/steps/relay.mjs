// Runs inside the fence. The agent speaks HTTP to this process on the sandbox's own loopback, and this process pipes it
// to the unix socket the parent listens on - the one channel out of a sandbox that has no network at all.
//
// It proxies bytes and nothing else: the per-run token still travels in the child's environment, so this process never
// learns the real key and has no policy of its own.
import { connect } from "node:net";
import { createServer } from "node:net";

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
