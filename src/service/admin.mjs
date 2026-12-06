// The admin API.
//
// A service in a container with no way in is a service you debug through `docker logs` and restart by hand. This is the
// smallest thing that avoids that: liveness, what the ledger thinks, and a way to force one review so the whole path can
// be exercised without waiting for somebody to open a pull request.
//
// Bearer token from settings whenever a port is configured. Loopback-only would be useless in a container, so a token is
// the thing that makes an open port safe rather than a bind address.

import { createServer } from "node:http";

const reply = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body, null, 2));
};

export function admin({ settings, ledger, force, log = console.error }) {
  const { port, token } = settings.admin;

  const server = createServer((req, res) => {
    const auth = req.headers.authorization || "";
    if (token && auth !== `Bearer ${token}`) return reply(res, 401, { error: "missing or wrong bearer token" });

    if (req.method === "GET" && req.url === "/health") {
      const rows = Object.values(ledger.all());
      return reply(res, 200, {
        ok: true,
        repos: settings.repos.length,
        reviews: rows.filter((r) => r.state === "done").length,
        running: rows.filter((r) => r.state === "running").length,
        retrying: rows.filter((r) => r.state === "retry").length,
      });
    }

    if (req.method === "GET" && req.url === "/state") return reply(res, 200, ledger.all());

    if (req.method === "POST" && req.url === "/review") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        // A request body that never ends is a stuck connection; nothing here needs more than a PR reference.
        if (body.length > 4096) req.destroy();
      });
      req.on("end", async () => {
        let asked;
        try {
          asked = JSON.parse(body || "{}");
        } catch {
          return reply(res, 400, { error: "body must be JSON: {\"repo\":\"owner/name\",\"pr\":12}" });
        }
        const [owner, name] = String(asked.repo || "").split("/");
        const pr = Number(asked.pr);
        if (!owner || !name || !Number.isInteger(pr)) return reply(res, 400, { error: "repo (owner/name) and pr (integer) are required" });
        if (!settings.repos.includes(`${owner}/${name}`)) return reply(res, 400, { error: `${owner}/${name} is not a watched repository` });
        try {
          const outcome = await force({ repo: `${owner}/${name}`, pr });
          return reply(res, 200, outcome);
        } catch (err) {
          log(`[admin] forced review failed: ${err.message}`);
          return reply(res, 500, { error: err.message });
        }
      });
      return undefined;
    }

    return reply(res, 404, { error: "GET /health, GET /state, POST /review" });
  });

  server.listen(port, "0.0.0.0", () => log(`[admin] listening on :${port}${token ? " (bearer token required)" : ""}`));
  return server;
}
