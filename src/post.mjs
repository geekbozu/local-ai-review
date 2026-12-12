// Posting: what the run found, as one review with inline comments.
//
// The poster — resolve the frozen policy, read the findings, ask who we are, skip what is already there, post once.
// The decisions about *what* is postable live in lib/posting.mjs.

import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { countTurns } from "./lib/events.mjs";
import { loadConfig, loadConfigFromRef } from "./lib/config.mjs";
import { ANCHOR, anchorBelow, anchorBody, anchorEntries, anchorRow, anchorTotal, buildReview, existingMarkers, loadFindings, oursOnly, summarise } from "./lib/posting.mjs";


async function api(path, init = {}) {
  // GITHUB_API_URL is what GitHub Actions sets, and what a stand-in server needs to be reachable.
  const res = await fetch(`${process.env.GITHUB_API_URL || "https://api.github.com"}${path}`, {
    ...init,
    // The worker is the only one there is: a request that never answers must not hold it until the container's timeout.
    signal: init.signal || AbortSignal.timeout(30_000),
    headers: {
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method || "GET"} ${path} -> ${res.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
}

// AI_REVIEW_BASE_REF is the complete ref: "origin/main", not "main". Both callers used to disagree about that, which produced
// `origin/origin/main` in a log and nothing else to go on. Fail with the value in the message instead.
const resolveBase = (ref) => {
  const candidate = ref.includes("/") ? ref : `origin/${ref}`;
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], { stdio: "ignore" });
  } catch {
    throw new Error(`AI_REVIEW_BASE_REF "${ref}" does not resolve to a commit. Pass a full ref such as origin/main.`);
  }
  return candidate;
};

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const pr = process.env.PR_NUMBER;
  const base = process.env.AI_REVIEW_BASE_REF || "origin/main";
  const ws = process.env.AI_REVIEW_WORKSPACE || process.cwd();
  const findingsFile = process.env.AI_REVIEW_FINDINGS || "findings.jsonl";
  const eventsFile = process.env.AI_REVIEW_EVENTS;
  if (!repo || !pr) throw new Error("GITHUB_REPOSITORY and PR_NUMBER are required");

  // Frozen by the review step before the agent ran: the diff, and the floor that decides what posts. `.git` is inside
  // the writable tree, so reading either from the checkout would let a write-only agent choose its own grade.
  const frozenDir = process.env.AI_REVIEW_FROZEN;
  const frozenDiff = frozenDir ? join(frozenDir, "diff.txt") : null;
  const frozenMeta = frozenDir ? join(frozenDir, "meta.json") : null;
  // Fail closed. A frozen directory that was expected and cannot be read means the review never got as far as freezing,
  // and the only alternative is reading the checkout — which is the tree the agent may have rewritten, and the exact hole
  // the freeze exists to close.
  let frozen = null;
  if (frozenDir) {
    if (!frozenDiff || !existsSync(frozenDiff) || !existsSync(frozenMeta)) {
      throw new Error(`no frozen diff at ${frozenDir}: the review did not complete its setup, so nothing can be posted`);
    }
    frozen = JSON.parse(readFileSync(frozenMeta, "utf8"));
  }

  const diff = frozen
    ? readFileSync(frozenDiff, "utf8")
    : execFileSync("git", ["-C", ws, "-c", `safe.directory=${ws}`, "diff", "-U10", `${resolveBase(base)}...HEAD`], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });

  // The floor is the repo's choice, not this tool's; a repo with no config gets the default.
  // The floor comes from the commit, not from the working tree: the agent holds `write`/`edit`, and a floor it can
  // raise is a review that can silence itself. The review step resolves it against the base ref and freezes it.
  const floor = frozen ? frozen.floor : (loadConfigFromRef(base, ws) || loadConfig())?.severityFloor || "low";
  const { posted, unplaced, dropped } = buildReview({
    findings: loadFindings(findingsFile),
    diff,
    floor,
    ignore: frozen?.ignore || [],
    confidenceFloor: frozen?.confidenceFloor ?? 7,
  });

  // Everything the run found and did not post, with the body a reader would have needed. The summary has room for a
  // folded list of reasons; this is where a low finding or an unanchorable one stays legible. It travels with the
  // artifact, which is why the artifact step runs after this one.

  // With the repository root, so an absolute read path becomes the repo-relative one the diff uses. Without it the
  // gate reported every changed file as unopened while the agent had read all five.

  // Who we are, so a comment written by someone else cannot pass for one of ours. `/user` is a user-to-server endpoint
  // and an installation token gets nothing from it, which would have left this filter silently doing nothing; `/app`
  // answers for an installation, and the bot's login is its slug.
  // /app answers for an installation token, /user for a personal one, and each 401s for the other. If neither answers,
  // the fallback still only trusts bot-authored comments.
  // The poller resolves this from the App JWT and passes it down. Without it, `/app` is asked with an installation token,
  // which answers 401: identity null, de-duplication dead, and the anchor adopted from any comment that carries the marker.
  const me = process.env.AI_REVIEW_BOT_LOGIN
    ? String(process.env.AI_REVIEW_BOT_LOGIN)
    : await api("/app")
    .then((a) => (a?.slug ? `${a.slug}[bot]` : null))
    .catch(() => api("/user").then((u) => u?.login ?? null).catch(() => null));
  // Paginated: past the first hundred comments a re-run would re-post everything, and a busy pull request reaches that.
  const seenComments = [];
  for (let page = 1; page <= 5; page += 1) {
    const batch = await api(`/repos/${repo}/pulls/${pr}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || !batch.length) break;
    seenComments.push(...batch);
    if (batch.length < 100) break;
  }
  // Review bodies are where outside-the-change findings live, so their markers have to be read back as well or the same
  // paragraph is posted on every run. Paginated for the same reason the comments are: reviews are listed oldest first, so on a
  // busy pull request the recent ones - the ones carrying the markers - are past the first page.
  const priorReviews = [];
  for (let page = 1; page <= 5; page += 1) {
    const batch = await api(`/repos/${repo}/pulls/${pr}/reviews?per_page=100&page=${page}`).catch(() => []);
    if (!Array.isArray(batch) || !batch.length) break;
    priorReviews.push(...batch);
    if (batch.length < 100) break;
  }
  const ours = oursOnly(priorReviews, me);
  const existing = existingMarkers(
    [...seenComments, ...ours.map((r) => ({ body: r.body, user: r.user }))],
    { login: me },
  );
  const outside = unplaced.filter((u) => !existing.has(u.marker));
  // The inline channel treats the marker as identity: place, severity and the model's own name for the defect, which a re-filing
  // keeps and which distinguishes two defects at one line. The summary channel keeps the word comparison, because a body there is
  // the only copy of an outside-the-diff finding and its marker is not tied to a line.
  // One identity for both channels: the marker is the place, the severity and the model's own name for the defect. A re-filing
  // keeps it, a second defect at the same line gets its own, and a reworded finding is the same finding - word overlap used to
  // decide the summary channel, so a reworded outside finding posted twice and a differently-worded one was suppressed.
  const fresh = posted.filter((p) => !existing.has(p.marker));
  const skipped = posted.length - fresh.length;

  const clamped = fresh.filter((p) => p.clamped).length;
  // The turn count is all that is still read from the event stream: what the agent opened is the transcript’s business.
  // The events file is optional and the root is the wrong one here, so a missing file must cost a turn count, not the
  // whole post: this used to throw and turn every retry into the same failure.
  let turns = 0;
  try {
    // A turn is a turn_end event, counted by decoding the stream rather than by looking for the string in it. This used to build
    // a per-path set from every tool argument to count "files opened", a check removed because `bash` reads files in ways the
    // stream cannot see; the count is all that was ever used.
    turns = eventsFile ? countTurns(readFileSync(eventsFile, "utf8")) : 0;
  } catch {}
  const body = summarise({ posted: fresh, unplaced: outside, dropped, turns, clamped });
  const comments = fresh.map(({ path, line, start_line, start_side, side, body: text }) => ({
    path,
    line,
    side,
    ...(start_line ? { start_line, start_side } : {}),
    body: text,
  }));

  // One comment per pull request, keyed by commit. `GITHUB_SHA` is set by the worker, and a
  // local run falls back to the checkout.
  const full = process.env.GITHUB_SHA || execFileSync("git", ["-C", ws, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  // Seven characters, because the table is read by people. Both sides are shortened before they are compared, or a
  // full sha and its own short form would be two rows for one commit.
  const sha = String(full).slice(0, 7);
  // What the review *found*, not what survived the filters. A finding dropped for being below the severity floor was still
  // found, and so was one the summary already carries from an earlier run: a re-run that suppresses the duplicate must not
  // rewrite the row as "clean".
  // Only the drops that are findings: an ignored path, a malformed line or a duplicate inside one review is not something the
  // reader is owed a count of, and counting them made the row claim more than the list showed.
  const belowFloor = dropped.filter((d) => String(d.reason || "").startsWith("below "));
  const { row } = anchorRow({
    fresh: fresh.length,
    skipped,
    dropped: belowFloor.length,
    outside: outside.length,
    outsideAlreadyReported: unplaced.length - outside.length,
  });
  const issueComments = [];
  for (let page = 1; page <= 5; page += 1) {
    const batch = await api(`/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || !batch.length) break;
    issueComments.push(...batch);
    if (batch.length < 100) break;
  }
  // Ours by name, and nothing is adopted if we cannot name ourselves: `existingMarkers` fails closed for the same reason, and a
  // null identity here meant PATCHing a comment a stranger wrote, which is the opposite of what the marker is for.
  // The newest one: issue comments are listed oldest first, and a pull request can accumulate more anchors than one page holds.
  const anchors = me
    ? issueComments.filter((c) => String(c.body || "").includes(`ai-review:${ANCHOR}`) && c.user?.login === me)
    : [];
  const anchorNow = anchors.length ? anchors[anchors.length - 1] : null;
  const anchorStale = anchors.slice(0, -1);
  // Rows and folded findings from every anchor of ours: a second anchor must not hide the first one's history.
  const earlier = anchors.flatMap((a) => anchorEntries(a.body));
  // A commit appears once: a re-review of the same commit replaces its row, because a commit is what was reviewed and
  // two rows for it would say the same thing twice. The total comes from the marker, so the cap on visible rows does not
  // make the count wrong.
  const isNew = !earlier.some((e) => String(e.sha).slice(0, 7) === sha);
  // A re-run that files nothing is not evidence that the commit has no findings: the earlier run's comment is still on the diff,
  // so the row keeps saying what was found. Only a run that actually found nothing writes "clean" over a row that did.
  const previousRow = earlier.find((e) => String(e.sha).slice(0, 7) === sha);
  const rowForCommit = row === "clean" && previousRow && previousRow.result !== "clean" ? previousRow.result : row;
  const entries = [{ sha, result: rowForCommit }, ...earlier.filter((e) => String(e.sha).slice(0, 7) !== sha)];
  const total = Math.max(...anchors.map((a) => anchorTotal(a.body)), earlier.length) + (isNew ? 1 : 0);
  // Keyed by commit and carried forward: the folded list is cumulative, because the review body that would otherwise hold these
  // findings is only posted when there is something inline to say.
  // Every field capped before it is stored: `findings.jsonl` is a writable bind, and one hand-written line with a 50 KB severity
  // used to reach the anchor, exceed GitHub's 65536-character comment limit, and - because the anchor was written first - kill the
  // inline comments and the summary with it.
  const cap = (value, limit) => String(value ?? "").slice(0, limit);
  const folded = [
    ...belowFloor.map((d) => ({
      sha: cap(sha, 7),
      reason: cap(d.reason, 40),
      severity: cap(d.severity, 40),
      path: cap(d.path, 200),
      body: cap(d.body, 300),
    })),
    ...anchors.flatMap((a) => anchorBelow(a.body)),
  ].filter((item, index, all) => all.findIndex((other) => other.sha === item.sha && other.path === item.path && other.body === item.body) === index);
  // The inline comments ride on a review, and a review is one object per POST — so the summary goes up first and the
  // comments follow. Otherwise the comment that summarises the pass sits below every line it summarises.
  // The summary carries what the inline channel cannot: findings the diff cannot hold. What is below the floor goes in the
  // anchor instead - a review cannot be edited, so a gate that counted folded findings would add a comment per push, and this
  // service answers to a bot that posts too much far more than to one that posts too little.
  let inline = 0;
  if (comments.length || outside.length) {
    try {
      await api(`/repos/${repo}/pulls/${pr}/reviews`, {
        method: "POST",
        body: JSON.stringify({ event: "COMMENT", body, comments, commit_id: full }),
      });
      inline = comments.length;
    } catch (err) {
      // One comment GitHub will not place loses the whole review, because a review is one request. The findings are the thing
      // worth keeping, so the fallback posts the same summary with the comments written into its body instead.
      const listed = comments
        .map((c) => `- \`${c.path}:${c.line}\` — ${String(c.body || "").replace(/<!--[\s\S]*?-->/g, "").trim().slice(0, 300)}`)
        .join("\n");
      const fallback = `${body}\n\n**Inline comments could not be posted** (${String(err?.message || err).slice(0, 200)}):\n\n${listed}`;
      await api(`/repos/${repo}/pulls/${pr}/reviews`, {
        method: "POST",
        body: JSON.stringify({ event: "COMMENT", body: fallback, comments: [], commit_id: full }),
      });
    }
  }

  const anchorText = anchorBody({ entries, total, below: folded });
  if (!me) {
    // Fail closed rather than duplicate: an unidentified run cannot tell its own comment from a stranger's, and one anchor per
    // run is worse than none.
    console.error("post: no bot identity, so the anchor was left alone");
  } else if (anchorNow) {
    if (anchorNow.body !== anchorText) {
      await api(`/repos/${repo}/issues/comments/${anchorNow.id}`, { method: "PATCH", body: JSON.stringify({ body: anchorText }) });
    }
    // Older anchors of ours are stale - two comments claiming different totals for one pull request is worse than one - and they
    // are ours to delete, matched by the marker and our own login.
    for (const stale of anchorStale) {
      await api(`/repos/${repo}/issues/comments/${stale.id}`, { method: "DELETE" }).catch(() => {});
    }
  } else {
    await api(`/repos/${repo}/issues/${pr}/comments`, { method: "POST", body: JSON.stringify({ body: anchorText }) });
  }

  const report = {
    // What reached the pull request inline, not what this run wanted to post: the fallback below delivers the findings in the
    // summary instead, and a report that says "1 inline comment" for that is a claim about the pull request that is false.
    posted: inline,
    fallback: comments.length > 0 && inline === 0,
    alreadyPresent: skipped,
    outside: outside.length,
    outsideAlreadyReported: unplaced.length - outside.length,
    clamped,
    dropped: dropped.length,
    turns,
    anchor: !me ? "skipped" : !anchorNow ? "created" : anchorNow.body === anchorText ? "unchanged" : "updated",
    identity: me ? "known" : "unknown",
    reviewed: sha,
  };
  console.log(JSON.stringify(report));
}

import { pathToFileURL } from "node:url";

// Run when invoked directly. pathToFileURL, not string surgery: on Windows import.meta.url is
// file:///C:/..., and a hand-built prefix silently never matches, leaving the CLI a no-op.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
