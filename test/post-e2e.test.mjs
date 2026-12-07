// The poster, end to end, against a stand-in GitHub.
//
// test/post.test.mjs covers what is postable; nothing executed post.mjs's main(), so \`coverage.turns\` survived a
// refactor that deleted \`coverage\` and the whole step threw after the review had already found something. Measured on
// the service's own review of #47: thirteen turns, one finding, nothing posted. A ReferenceError in this file costs a
// full review, so it runs here for real.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";

const DIFF = `diff --git a/src/scores.ts b/src/scores.ts
--- a/src/scores.ts
+++ b/src/scores.ts
@@ -10,3 +10,4 @@ export async function loadScores(db, auditionId) {
-  const { data } = await db.from('Scores').select('*').eq('audition_id', auditionId).maybeSingle()
+  const { data } = await db.from('Scores').select('*').eq('audition_id', auditionId).single()
   return data
 }
`;

const FINDING = {
  path: "src/scores.ts",
  quote: "const { data } = await db.from('Scores').select('*').eq('audition_id', auditionId).single()",
  severity: "critical",
  body: ".single() throws when the query returns more than one row.",
};

test("post.mjs posts one review with its inline comment and reports what it did", async () => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/app") return send(200, { slug: "geekreviewbot" });
    if (req.url.startsWith("/repos/geek/repo/pulls/7/comments")) return send(200, []);
    if (req.url.startsWith("/repos/geek/repo/pulls/7/reviews") && req.method === "GET") return send(200, []);
    if (req.url === "/repos/geek/repo/pulls/7/reviews" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        requests.posted = JSON.parse(body);
        send(200, { id: 1 });
      });
      return undefined;
    }
    return send(404, { message: "Not Found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;

  // A frozen diff and floor means no git and no checkout: the same inputs the review step freezes.
  const dir = mkdtempSync(join(tmpdir(), "ai-review-post-"));
  writeFileSync(join(dir, "diff.txt"), DIFF);
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ floor: "low", ignore: [], confidenceFloor: 7 }));
  writeFileSync(join(dir, "findings.jsonl"), JSON.stringify(FINDING) + "\n");

  const env = {
    PATH: process.env.PATH,
    GITHUB_REPOSITORY: "geek/repo",
    PR_NUMBER: "7",
    GITHUB_TOKEN: "t",
    GITHUB_API_URL: url,
    FROZEN_DIR: dir,
    FINDINGS_FILE: join(dir, "findings.jsonl"),
  };

  let out;
  try {
    out = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        ["src/post.mjs"],
        { env, cwd: process.cwd(), encoding: "utf8" },
        (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout)),
      );
    });
  } finally {
    await new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    });
  }

  assert.equal(requests.posted.event, "COMMENT");
  assert.equal(requests.posted.comments.length, 1, "the finding posted inline");
  assert.equal(requests.posted.comments[0].path, "src/scores.ts");
  assert.match(requests.posted.body, /AI review: 1 inline comment/);
  assert.deepEqual(JSON.parse(out.trim().split("\n").pop()).posted, 1, "the report says what it posted");
});
