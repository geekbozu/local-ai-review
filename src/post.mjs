// Posting: what the run found, as one review with inline comments.
//
// The poster — resolve the frozen policy, read the findings, ask who we are, skip what is already there, post once.
// The decisions about *what* is postable live in lib/posting.mjs.

import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { parseDiff } from "./lib/diff.mjs";
import { openedFiles } from "./lib/coverage.mjs";
import { loadConfig, loadConfigFromRef } from "./lib/config.mjs";
import { ANCHOR, anchorBody, anchorEntries, anchorTotal, buildReview, existingMarkers, loadFindings, wasReported, summarise } from "./lib/posting.mjs";


async function api(path, init = {}) {
  // GITHUB_API_URL is what GitHub Actions sets, and what a stand-in server needs to be reachable.
  const res = await fetch(`${process.env.GITHUB_API_URL || "https://api.github.com"}${path}`, {
    ...init,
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
  // paragraph is posted on every run. One page is enough: the paragraph repeats, it does not accumulate.
  const priorReviews = await api(`/repos/${repo}/pulls/${pr}/reviews?per_page=100`)
    .then((r) => (Array.isArray(r) ? r : []))
    .catch(() => []);
  const existing = existingMarkers(
    [...seenComments, ...priorReviews.filter((r) => !me || r.user?.login === me).map((r) => ({ body: r.body, user: r.user }))],
    { login: me },
  );
  const outside = unplaced.filter((u) => !wasReported(existing, u.marker, u.body));
  // A marker that already exists is only a duplicate if the words agree — for the inline channel and the summary channel
  // alike. The marker is a place, and a later run can find a different defect at the same one; suppressing that loses a
  // real finding with no trace.
  const fresh = posted.filter((p) => !wasReported(existing, p.marker, p.body));
  const skipped = posted.length - fresh.length;

  const clamped = fresh.filter((p) => p.clamped).length;
  // The turn count is all that is still read from the event stream: what the agent opened is the transcript’s business.
  // The events file is optional and the root is the wrong one here, so a missing file must cost a turn count, not the
  // whole post: this used to throw and turn every retry into the same failure.
  let turns = 0;
  try {
    turns = eventsFile ? openedFiles(eventsFile, { root: process.cwd() }).turns : 0;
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
  // What the review *found*, not what survived the filters. A finding dropped for being below the severity floor was
  // still found: the run that filed two low findings against a medium floor posted nothing and was recorded as "clean",
  // which is a claim about the code that the reviewer did not make. Same for one suppressed as already posted.
  const found = fresh.length + skipped + dropped.length;
  const result = [
    fresh.length ? `${fresh.length} inline comment${fresh.length === 1 ? "" : "s"}` : null,
    skipped ? `${skipped} already posted` : null,
    dropped.length ? `${dropped.length} below the floor` : null,
    outside.length ? `${outside.length} outside` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const row = found || outside.length ? result : "clean";
  const issueComments = [];
  for (let page = 1; page <= 5; page += 1) {
    const batch = await api(`/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || !batch.length) break;
    issueComments.push(...batch);
    if (batch.length < 100) break;
  }
  // Ours by name, and nothing is adopted if we cannot name ourselves: `existingMarkers` fails closed for the same reason, and a
  // null identity here meant PATCHing a comment a stranger wrote, which is the opposite of what the marker is for.
  const anchorNow = me
    ? issueComments.find((c) => String(c.body || "").includes(`ai-review:${ANCHOR}`) && c.user?.login === me)
    : null;
  const earlier = anchorEntries(anchorNow?.body);
  // A commit appears once: a re-review of the same commit replaces its row, because a commit is what was reviewed and
  // two rows for it would say the same thing twice. The total comes from the marker, so the cap on visible rows does not
  // make the count wrong.
  const isNew = !earlier.some((e) => String(e.sha).slice(0, 7) === sha);
  const entries = [{ sha, result: row }, ...earlier.filter((e) => String(e.sha).slice(0, 7) !== sha)];
  const total = Math.max(anchorTotal(anchorNow?.body, earlier) + (isNew ? 1 : 0), entries.length);
  const anchorText = anchorBody({ entries, total });
  if (!me) {
    // Fail closed rather than duplicate: an unidentified run cannot tell its own comment from a stranger's, and one anchor per
    // run is worse than none.
    log("post: no bot identity, so the anchor was left alone");
  } else if (anchorNow) {
    if (anchorNow.body !== anchorText) {
      await api(`/repos/${repo}/issues/comments/${anchorNow.id}`, { method: "PATCH", body: JSON.stringify({ body: anchorText }) });
    }
  } else {
    await api(`/repos/${repo}/issues/${pr}/comments`, { method: "POST", body: JSON.stringify({ body: anchorText }) });
  }

  // The inline comments ride on a review, and a review is one object per POST — so the summary goes up first and the
  // comments follow. Otherwise the comment that summarises the pass sits below every line it summarises.
  // The summary carries what the inline channel cannot: findings the diff cannot hold, and the count of those below the floor.
  // A run whose findings were all folded away used to post nothing but the anchor row, so the one sentence explaining why there
  // were no comments was written and discarded.
  // What is below the floor is a finding, but it is not news on every push: a review cannot be edited, so a gate that counts it
  // would add an identical comment per commit - the wall of bot comments the anchor exists to prevent. A review with this exact
  // body already on the pull request means it has been said.
  const droppedFindings = dropped.filter((d) => String(d.reason || "").startsWith("below "));
  // Ours only: a stranger's review with the same words is not a record of our having said it.
  const alreadySaid = priorReviews.some(
    (r) => (!me || r.user?.login === me) && String(r.body || "").trim() === body.trim(),
  );
  if (!alreadySaid && (comments.length || outside.length || droppedFindings.length)) {
    await api(`/repos/${repo}/pulls/${pr}/reviews`, {
      method: "POST",
      body: JSON.stringify({ event: "COMMENT", body, comments }),
    });
  }

  const report = {
    posted: fresh.length,
    alreadyPresent: skipped,
    outside: outside.length,
    outsideAlreadyReported: unplaced.length - outside.length,
    clamped,
    dropped: dropped.length,
    turns,
    anchor: anchorNow ? "updated" : "created",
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
