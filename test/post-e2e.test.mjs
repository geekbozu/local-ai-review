// The poster, end to end, against a stand-in GitHub.
//
// test/post.test.mjs covers what is postable; this file runs the poster itself against a stand-in GitHub. A ReferenceError
// anywhere in this path costs a whole review - the agent's budget is spent before the poster runs - so the step runs for real
// rather than being mocked.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { frozenPolicy } from "../src/service/worker.mjs";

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
  line: 10,
  severity: "critical",
  confidence: 9,
  body: ".single() throws when the query returns more than one row.",
};

// A stand-in GitHub that remembers the anchor, so a second run meets its own comment instead of a clean slate.
function stub() {
  const requests = [];
  const state = { anchor: null, nextId: 1, reviews: [], comments: [] };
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
      if (req.url.startsWith("/repos/geek/repo/pulls/7/comments") && req.method === "GET") return send(200, state.comments);
      if (req.url.startsWith("/repos/geek/repo/pulls/7/reviews") && req.method === "GET") return send(200, state.reviews);
      if (req.url.startsWith("/repos/geek/repo/issues/7/comments") && req.method === "GET") {
        return send(200, state.anchor ? [state.anchor] : []);
      }
      if (req.url === "/repos/geek/repo/issues/7/comments" && req.method === "POST") {
        state.anchor = { id: state.nextId++, body: JSON.parse(raw).body, user: me };
        requests.created = state.anchor.body;
        requests.anchorsCreated = (requests.anchorsCreated || 0) + 1;
        return send(201, state.anchor);
      }
      if (/^\/repos\/geek\/repo\/issues\/comments\/\d+$/.test(req.url) && req.method === "PATCH") {
        state.anchor = { ...state.anchor, body: JSON.parse(raw).body };
        requests.patched = state.anchor.body;
        return send(200, state.anchor);
      }
      if (req.url === "/repos/geek/repo/pulls/7/reviews" && req.method === "POST") {
        requests.posted = JSON.parse(raw);
        requests.reviews = [...(requests.reviews || []), requests.posted];
        if (state.refuseComments && (requests.posted.comments || []).length) return send(422, { message: "Unprocessable Entity" });
        requests.reviewsPosted = (requests.reviewsPosted || 0) + 1;
        state.reviews.push({ body: requests.posted.body, user: me });
        // The inline comments persist too: a re-run meets them, which is the only way the marker de-duplication is exercised.
        for (const comment of requests.posted.comments || []) state.comments.push({ ...comment, user: me });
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

// A frozen diff and floor means no git and no checkout. The policy object comes from the product's own `frozenPolicy`, not from a
// copy of its shape here: a fixture that writes the keys itself keeps passing after the product renames one, which is the failure
// this file exists to catch.
function workspace(finding, floor = "low") {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-post-"));
  writeFileSync(join(dir, "diff.txt"), DIFF);
  writeFileSync(join(dir, "meta.json"), JSON.stringify(frozenPolicy({ severityFloor: floor })));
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
    assert.equal(requests.posted.commit_id, "9c7c3a1", "the review names the commit it reviewed, not the head at submission");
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

// A finding below the floor is still a finding, and it goes where a bot comment can be corrected: the anchor, which is edited in
// place. Posting it as a review added a comment per push that could never be edited, which is the wall of bot comments the anchor
// exists to prevent.
test("a folded finding is reported in the anchor, not as a review per push", async () => {
  await withStub(async ({ requests, env }) => {
    const dir = workspace({ ...FINDING, severity: "low" }, "medium");
    await runPost(env(dir, "9c7c3a1"));

    assert.equal(requests.posted, undefined, "no review object for a folded finding");
    assert.match(requests.created, /1 not posted/, "the anchor row says so");
    assert.match(requests.created, /<summary>1 not posted<\/summary>/, "and the anchor names it");
    assert.match(requests.created, /\.single\(\) throws/, "with the finding's own words");

    const report = JSON.parse(requests.created ? "{}" : "{}");
    void report;

    await runPost(env(dir, "9c7c3a1"));
    assert.equal(requests.anchorsCreated, 1, "the second run edits the anchor instead of adding another");
    assert.equal(requests.posted, undefined, "and still posts no review");
  });
});

// A re-run of the same commit meets its own inline comment and must not post it again. The stub returns what it posted now, so
// this exercises the marker path end to end - the previous version returned no comments, which made the re-run look clean for the
// wrong reason.
test("a re-run posts nothing new and says the finding is already there", async () => {
  await withStub(async ({ requests, env }) => {
    const dir = workspace(FINDING);
    const out = await runPost(env(dir, "9c7c3a1"));
    assert.equal(requests.reviewsPosted, 1, "the first run posts the review");

    const again = await runPost(env(dir, "9c7c3a1"));
    assert.equal(requests.reviewsPosted, 1, "the second run posts no second review");
    assert.match(requests.created, /1 inline comment/, "the anchor keeps saying one comment");

    const report = JSON.parse(again.trim().split("\n").pop());
    assert.equal(report.posted, 0, "nothing new was posted");
    assert.equal(report.alreadyPresent, 1, "and it says the finding is already there");
    assert.equal(report.anchor, "unchanged", "the anchor was not rewritten");
    void out;
  });
});

// `findings.jsonl` is a writable bind, and a hand-written line with a huge body reached the anchor: past GitHub's 65536-character
// comment limit, the anchor POST threw, and because the anchor was written before the review the inline comments died with it.
test("a hand-written finding cannot push the anchor past the comment limit", async () => {
  await withStub(async ({ requests, env }) => {
    const huge = { ...FINDING, severity: "low", body: "x".repeat(50_000), path: "p".repeat(5_000) };
    await runPost(env(workspace(huge, "medium"), "9c7c3a1"));

    assert.ok(requests.created, "the anchor was still posted");
    assert.ok(requests.created.length < 60_000, `the anchor stays under the limit (${requests.created.length} chars)`);
  });
});

// A re-review of the same commit in which the model files nothing is not evidence that the commit has no findings: the earlier
// run's comment is still on the diff, and rewriting the row to "clean" makes the anchor contradict the pull request.
test("a re-run that files nothing does not retract what the commit's review found", async () => {
  await withStub(async ({ requests, env, state }) => {
    await runPost(env(workspace(FINDING), "9c7c3a1"));
    assert.match(requests.created, /\| `9c7c3a1` \| 1 inline comment \|/);

    await runPost(env(workspace(null), "9c7c3a1"));
    assert.match(state.anchor.body, /\| `9c7c3a1` \| 1 inline comment \|/, "the row still says what was found");
  });
});

// A review is one request, so a single comment GitHub will not place loses every finding with it. The fallback posts the same
// summary with the comments written into the body: the findings land, the inline channel is what is lost.
test("a refused inline comment does not lose the findings", async () => {
  await withStub(async ({ requests, env, state }) => {
    state.refuseComments = true;
    const out = await runPost(env(workspace(FINDING), "9c7c3a1"));

    assert.equal(requests.reviews.length, 2, "the comment-bearing post, then the fallback");
    assert.equal(requests.reviews[0].comments.length, 1);
    assert.equal(requests.reviews[1].comments.length, 0, "the fallback carries no comments");
    assert.match(requests.reviews[1].body, /Inline comments could not be posted/, "and says why");
    assert.match(requests.reviews[1].body, /src\/scores\.ts:10/, "with the finding it could not place inline");

    const report = JSON.parse(out.trim().split("\n").pop());
    assert.equal(report.posted, 0, "nothing went inline");
    assert.equal(report.fallback, true, "and the report says the summary carried them");
  });
});
