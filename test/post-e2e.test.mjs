// The poster, end to end, against a stand-in GitHub.
//
// test/post.test.mjs covers what is postable; nothing executed post.mjs's main(), so \`coverage.turns\` survived a
// refactor that deleted \`coverage\` and the whole step threw after the review had already found something. Measured on
// the service's own review of #47: thirteen turns, one finding, nothing posted. A ReferenceError in this file costs a
// full review, so it runs for real.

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
  confidence: 9,
  body: ".single() throws when the query returns more than one row.",
};

// A stand-in GitHub that remembers the anchor, so a second run meets its own comment instead of a clean slate.
function stub() {
  const requests = [];
  const state = { anchor: null, nextId: 1, reviews: [] };
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const me = { login: "geekreviewbot[bot]" };
      if (req.url === "/app") return send(200, { slug: "geekreviewbot" });
      if (req.url.startsWith("/repos/geek/repo/pulls/7/comments")) return send(200, []);
      if (req.url.startsWith("/repos/geek/repo/pulls/7/reviews") && req.method === "GET") return send(200, state.reviews);
      if (req.url.startsWith("/repos/geek/repo/issues/7/comments") && req.method === "GET") {
        return send(200, state.anchor ? [state.anchor] : []);
      }
      if (req.url === "/repos/geek/repo/issues/7/comments" && req.method === "POST") {
        state.anchor = { id: state.nextId++, body: JSON.parse(raw).body, user: me };
        requests.created = state.anchor.body;
        return send(201, state.anchor);
      }
      if (/^\/repos\/geek\/repo\/issues\/comments\/\d+$/.test(req.url) && req.method === "PATCH") {
        state.anchor = { ...state.anchor, body: JSON.parse(raw).body };
        requests.patched = state.anchor.body;
        return send(200, state.anchor);
      }
      if (req.url === "/repos/geek/repo/pulls/7/reviews" && req.method === "POST") {
        requests.posted = JSON.parse(raw);
        requests.reviewsPosted = (requests.reviewsPosted || 0) + 1;
        state.reviews.push({ body: requests.posted.body, user: me });
        return send(200, { id: 1 });
      }
      return send(404, { message: "Not Found" });
    });
    return undefined;
  });
  return { requests, server, state };
}

function runPost(env) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["src/post.mjs"],
      { env, cwd: process.cwd(), encoding: "utf8" },
      (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout)),
    );
  });
}

// A frozen diff and floor means no git and no checkout: the same inputs the review step freezes.
function workspace(finding, floor = "low") {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-post-"));
  writeFileSync(join(dir, "diff.txt"), DIFF);
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ floor, ignore: [], confidenceFloor: 7 }));
  writeFileSync(join(dir, "findings.jsonl"), finding ? JSON.stringify(finding) + "\n" : "");
  return dir;
}

async function withStub(body) {
  const { requests, server, state } = stub();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = (dir, sha) => ({
    PATH: process.env.PATH,
    GITHUB_REPOSITORY: "geek/repo",
    PR_NUMBER: "7",
    GITHUB_TOKEN: "t",
    GITHUB_SHA: sha,
    GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
    AI_REVIEW_FROZEN: dir,
    AI_REVIEW_FINDINGS: join(dir, "findings.jsonl"),
  });
  try {
    await body({ requests, env, state });
  } finally {
    await new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    });
  }
}

test("post.mjs posts one review with its inline comment, and an anchor that says so", async () => {
  await withStub(async ({ requests, env }) => {
    const out = await runPost(env(workspace(FINDING), "9c7c3a1"));

    assert.equal(requests.posted.event, "COMMENT");
    assert.equal(requests.posted.comments.length, 1, "the finding posted inline");
    assert.equal(requests.posted.comments[0].path, "src/scores.ts");
    assert.match(requests.posted.body, /AI review: 1 inline comment/);

    assert.match(requests.created, /<!-- ai-review:ai-review-anchor total=1 -->/, "the anchor was created, with its count");
    assert.match(requests.created, /^\| `9c7c3a1` \| 1 inline comment \|$/m);

    const report = JSON.parse(out.trim().split("\n").pop());
    assert.equal(report.posted, 1, "the report says what it posted");
    assert.equal(report.anchor, "created");
  });
});

test("a clean review posts no review at all, and still says it was clean", async () => {
  await withStub(async ({ requests, env }) => {
    const out = await runPost(env(workspace(null), "c93865e"));

    assert.equal(requests.posted, undefined, "no review object on a clean run");
    assert.match(requests.created, /^\| `c93865e` \| clean \|$/m);

    const report = JSON.parse(out.trim().split("\n").pop());
    assert.equal(report.posted, 0);
    assert.equal(report.anchor, "created");
  });
});

test("a second review edits the anchor instead of leaving another comment", async () => {
  await withStub(async ({ requests, env, state }) => {
    const dir = workspace(FINDING);
    await runPost(env(dir, "9c7c3a1"));
    assert.match(state.anchor.body, /1 review, last at `9c7c3a1`/);

    // Same commit, reviewed again: one row, not two, and nothing to write because nothing changed.
    await runPost(env(dir, "9c7c3a1"));
    assert.match(state.anchor.body, /1 review, last at `9c7c3a1`/, "still one review");
    assert.equal(state.anchor.body.match(/^\| `9c7c3a1`/gm).length, 1, "one row for the commit");
    assert.equal(requests.patched, undefined, "an unchanged anchor is not rewritten");

    // A new commit: the row is added above it.
    await runPost(env(workspace(null), "c93865e"));
    assert.match(state.anchor.body, /2 reviews, last at `c93865e`/);
    assert.match(state.anchor.body, /^\| `c93865e` \| clean \|$/m);
    assert.match(state.anchor.body, /^\| `9c7c3a1` \| 1 inline comment \|$/m);
  });
});

// A run whose findings were all folded away - below the review's own severity floor - still has something worth saying, and it
// used to say it into a summary that was never posted: no inline comments meant no review object, so the anchor row was the only
// trace of a review that did happen.
test("a review with nothing inline still posts the summary that explains why", async () => {
  await withStub(async ({ requests, env }) => {
    const finding = { ...FINDING, severity: "low" };
    const out = await runPost(env(workspace(finding, "medium"), "9c7c3a1"));

    assert.ok(requests.posted, "a review was posted with no inline comments");
    assert.equal(requests.posted.comments.length, 0, "nothing was inline");
    assert.match(requests.posted.body, /1 finding not posted/, "and the summary carries the finding it could not post");

    const report = JSON.parse(out.trim().split("\n").pop());
    assert.equal(report.dropped, 1, "the report counts it");
  });
});

// A review cannot be edited, so a below-floor finding that re-appears on the next push must not add a second identical comment.
// The anchor is the editable record; the review is said once.
test("the summary for a folded finding is posted once, not per push", async () => {
  await withStub(async ({ requests, env }) => {
    const dir = workspace({ ...FINDING, severity: "low" }, "medium");
    await runPost(env(dir, "9c7c3a1"));
    assert.equal(requests.reviewsPosted, 1, "the first run says it");
    assert.match(requests.posted.body, /1 finding not posted/);

    await runPost(env(dir, "9c7c3a1"));
    assert.equal(requests.reviewsPosted, 1, "and the second run does not say it again");
  });
});
