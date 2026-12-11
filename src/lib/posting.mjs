// The posting policy, as pure functions: what a finding becomes, and what is said about the ones that are not posted.
//
// Kept apart from the process that calls them, because this is the part worth testing and the part where every security
// decision lives — floors, anchoring, sanitising, markers.

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { parseDiff, resolveLine, resolveRange, resolveQuote, normalise } from "./diff.mjs";
import { matchesAny } from "./config.mjs";

export function loadFindings(file) {
  let raw = "";
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .map(normalise)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { _malformed: line };
      }
    });
}

// The identity of a finding, for de-duplication, and the two questions it has to answer are different.
//
// `marker` is what a re-run reads back out of a comment, so it has to be stable across runs and must not change when the model
// rewords: the model rewords constantly, and a body hash meant every reword posted a second comment at the same line. It is
// path, line, severity and the finding's *name* - the label the model chooses for a defect and replaces by, so a re-filing of the
// same defect keeps it and a second, different defect at the same line and severity gets its own. Without the name, that second
// defect would be suppressed with no trace.
//
// `content` decides whether two filings inside ONE run are the same finding: the body is part of it, so two different defects on
// one line both post, while the same finding filed twice does not.
const label = (f) =>
  normalise(String(f.name ?? "")).trim() || normalise(String(f.body ?? "").replace(/\s+/g, " ").trim());
const place = (f, line) =>
  createHash("sha256")
    .update(`${normalise(f.path)}\u0000${line}\u0000${normalise(f.severity)}\u0000${label(f)}`)
    .digest("hex")
    .slice(0, 16);
const content = (f, line) =>
  createHash("sha256")
    .update(`${normalise(f.path)}\u0000${line}\u0000${normalise(f.severity)}\u0000${normalise(String(f.body ?? "").replace(/\s+/g, " ").trim())}`)
    .digest("hex")
    .slice(0, 16);

const SEVERITY = { critical: 0, high: 1, medium: 2, low: 3 };

// A finding's body is model output, and the model has read a pull request written by someone who wanted a comment
// posted. Markdown is not inert: `@` pings people and teams, a remote image beacons each reader's address back to its
// host, raw HTML survives, and nothing else caps the size. Posting is the one place the agent's words reach people.
const MAX_BODY = 2000;
// Inside a code span, a newline or a backtick ends the span early and everything after it renders as markdown. Anything
// quoted into a code span goes through this.
const inline = (value, limit) =>
  sanitise(String(value))
    .replace(/[`\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);

export const sanitise = (body) =>
  String(body)
    // Images, inline and reference-style. A reference-style image needs its definition line too, or the `![x][r]` is
    // inert text and the beacon is the definition — so both go.
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, "")
    .replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, "")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    // A marker is how the poster recognises its own comment on a later run. Quoted in a body it would suppress a real
    // finding forever, and the agent can compute one: it is a hash of values that are all in the diff.
    .replace(/<!--\s*ai-review:[^>]*-->/g, "")
    .replace(/@/g, "\\@")
    .slice(0, MAX_BODY);

export function buildReview({ findings, diff, floor = "low", ignore = [], confidenceFloor = 7 }) {
  const files = parseDiff(diff);
  const min = SEVERITY[floor] ?? 3;

  const posted = [];
  const dropped = [];
  const unplaced = [];
  const seen = new Set();

  for (const f of findings) {
    // `ignore` is the repository's own list of paths it does not want commented on. It was documented, validated and
    // then never read, which is worse than not having it: the config said something the bot did not do.
    if (f.path && matchesAny(normalise(f.path), ignore)) {
      dropped.push({ reason: "ignored path", path: f.path, quote: f.quote });
      continue;
    }
    if (f._malformed !== undefined) {
      dropped.push({ reason: "not JSON", raw: String(f._malformed).slice(0, 120) });
      continue;
    }
    // A place, not a text match: `line` is what the model names, and `quote` stays accepted for findings written before
    // the schema changed. The check is the same strict one used below, so a present-but-unusable line (`""`, `true`,
    // `null`) is a missing field rather than a finding with no location that still gets reported somewhere.
    const hasLine = typeof f.line === "number" && Number.isInteger(f.line) && f.line >= 1;
    if (!(f.path && (hasLine || f.quote) && f.body && f.severity)) {
      dropped.push({ reason: "missing field", path: f.path, line: f.line, quote: f.quote });
      continue;
    }
    // A finding the agent is not confident in is not a finding to act on. Missing used to mean confident, which let the one
    // frozen policy this file protects be bypassed by a line the tool never wrote: the findings file is a writable bind, so
    // the schema is not the only producer. No confidence is now the same as confidence zero - it does not post.
    const confidence = Number(f.confidence);
    if (!Number.isFinite(confidence) || f.confidence === undefined || f.confidence === null || confidence < confidenceFloor) {
      dropped.push({
        reason: `below confidence ${confidenceFloor}`,
        path: f.path,
        quote: f.quote,
        severity: f.severity,
        body: f.body,
        confidence: f.confidence,
      });
      continue;
    }
    if ((SEVERITY[f.severity] ?? 99) > min) {
      dropped.push({ reason: `below ${floor}`, path: f.path, quote: f.quote, severity: f.severity, body: f.body });
      continue;
    }

    // A finding carries a line. The quote is still accepted for findings written before the schema changed, and it
    // resolves exactly as it always did — but a model is no longer asked to reproduce text, only to name the place.
    // The gate is an integer: `Number("")`, `Number(true)` and `Number(null)` are all finite, and the findings file is a
    // writable bind inside the sandbox, so a hand-written line could otherwise anchor itself at the top of the first hunk.
    const named = typeof f.line === "number" && Number.isInteger(f.line) && f.line >= 1;
    const end = typeof f.to === "number" && Number.isInteger(f.to) && f.to >= 1 ? f.to : undefined;
    const hit = named ? resolveRange(files, f.path, f.line, end) : { start: resolveQuote(files, f.path, f.quote) };
    if (!hit || !hit.start) {
      // A finding the diff cannot anchor is not a finding to throw away. GitHub will not carry an inline comment to a
      // file this pull request never touched — not with a line, and not with subject_type file, which also has to be in
      // the diff — so the summary is the only channel that can name anything in the repository. Measured reason this
      // matters: a fixture defect on an untouched README was filed correctly by 4 of 16 runs and every one of those
      // comments was dropped here, so the eval credited findings the product could never deliver.
      unplaced.push({
        reason: "cannot be placed in the diff",
        path: f.path,
        line: named ? Number(f.line) : undefined,
        quote: f.quote,
        severity: f.severity,
        body: f.body,
        // Carried into the summary so a later run can tell which outside findings it has already reported. Without it the
        // same paragraph is repeated in every review body.
        marker: place(f, named ? Number(f.line) : 0),
      });
      continue;
    }

    const id = place(f, hit.start.line);
    if (seen.has(content(f, hit.start.line))) {
      dropped.push({ reason: "duplicate within this review", path: f.path, quote: f.quote, severity: f.severity, body: f.body });
      continue;
    }
    seen.add(content(f, hit.start.line));

    posted.push({
      path: normalise(f.path),
      line: hit.end ? hit.end.line : hit.start.line,
      // Multi-line when the range resolved inside one hunk; GitHub rejects a start outside the diff's hunks, and
      // resolveRange already refuses to span them.
      ...(hit.end ? { start_line: hit.start.line, start_side: "RIGHT" } : {}),
      side: "RIGHT",
      severity: f.severity,
      marker: id,
      clamped: Boolean(hit.start.clamped || hit.end?.clamped),
      body: `**${f.severity}** — ${sanitise(f.body)}\n\n<!-- ai-review:${id} -->`,
    });
  }

  return { posted, unplaced, dropped, files };
}

// Re-runs are normal: a push triggers another review. The hidden marker is the only reliable way to tell "we
// already said this" from "we are saying it again", so it is written into every body and read back here.
// Only comments this token wrote count as "we already said that". The marker is a hash of path, line and severity — values
// readable from the diff — so anyone who can comment on the pull request can compute one and suppress a real finding by
// posting it first. `login` is the account the token resolves to.
//
// Word overlap, so "already said" can be checked against what was actually said. The marker is a place, and two different
// defects can share one; posting the second is right, posting the same one twice is not.
export function similar(a, b) {
  const words = (text) =>
    new Set(
      String(text || "")
        .replace(/<!--[\s\S]*?-->/g, " ")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .split(" ")
        .filter((word) => word.length > 2),
    );
  const left = words(a);
  const right = words(b);
  if (!left.size || !right.size) return false;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / Math.min(left.size, right.size) >= 0.6;
}

export function existingMarkers(comments, { login = null } = {}) {
  // Marker -> the bodies already carrying it. Every marker in a body is read: a review summary can carry several, and a
  // single `exec` saw only the first, so all but one were re-posted on every push.
  const found = new Map();
  for (const c of comments) {
    // Ours by name, and nothing counts if we cannot name ourselves. Trusting any bot was the earlier fallback and it is
    // not safe: a GitHub App the attacker controls is type "Bot" too, and the marker is a hash of values visible in the
    // diff. Failing closed here means a run that cannot identify its own token re-posts findings rather than letting one
    // be suppressed — noise instead of silence.
    if (!login || c.user?.login !== login) continue;
    const text = String(c.body || "");
    for (const m of text.matchAll(/<!-- ai-review:([0-9a-f]{16}) -->/g)) {
      // The text that belongs to THIS marker, not the whole comment: a review summary carries several markers, and
      // comparing a new finding against all of them would call two unrelated statements similar.
      const around = text.slice(Math.max(0, m.index - 400), m.index);
      if (!found.has(m[1])) found.set(m[1], []);
      found.get(m[1]).push(around);
    }
  }
  return found;
}

// Has this exact finding already been posted? A shared marker is a shared place, not a duplicate: a later run can find a
// different defect on the same line, or a different sentence about the same untouched file.
export function wasReported(found, marker, body) {
  const prior = found.get(marker);
  return Boolean(prior && prior.some((text) => similar(text, body)));
}

export function summarise({ posted, unplaced = [], dropped, turns, clamped = 0 }) {
  const lines = [`AI review: ${posted.length} inline comment${posted.length === 1 ? "" : "s"}.`];
  // A clamped comment is not on the line the model named. It is posted anyway, and the reader is told how many moved,
  // because a comment that silently drifts is worse than one that says it drifted.
  if (clamped) {
    lines.push(`${clamped} of them ${clamped === 1 ? "is" : "are"} on the nearest line in the diff, not the line named.`);
  }
  // Findings the diff cannot carry, named by path. The model is expected to exercise judgement about what belongs to a
  // pull request at all, so a defect it decided was caused by this change has to be readable even when GitHub will not
  // let a comment land on the line.
  if (unplaced.length) {
    lines.push(
      "",
      `**Outside the change** (${unplaced.length}) — the line is not in this pull request, so it is reported here:`,
      "",
      ...unplaced.slice(0, 15).map((u) => {
        const sev = u.severity ? `**${inline(u.severity, 40)}** ` : "";
        const where = u.path ? `\`${inline(u.path, 200)}\` ` : "";
        const quote = u.quote ? `\`${inline(String(u.quote).split("\n")[0], 120)}\`` : "";
        // The marker lets the next run tell "already reported" from "new", so this paragraph is not repeated every push.
        const marker = u.marker ? ` <!-- ai-review:${u.marker} -->` : "";
        return `- ${sev}${where}${quote}\n  ${sanitise(u.body || "").slice(0, 400)}${marker}`;
      }),
      unplaced.length > 15 ? `- …and ${unplaced.length - 15} more` : "",
    );
  }
  if (dropped.length) {
    lines.push(
      "",
      `<details><summary>${dropped.length} finding${dropped.length === 1 ? "" : "s"} not posted</summary>`,
      "",
      // The body, not just the quote: severity is the model's own rating and it is not stable — the same defect came
      // back medium, medium and low across three runs of one diff. A low that is really a medium has to be readable
      // here, because the artifact is not where anyone looks.
      ...dropped.slice(0, 25).map((d) => {
        // Every part of this line is agent-controlled: `findings.jsonl` is a writable bind, so a line with an invalid
        // severity is dropped and then printed here — severity and path included. Sanitised and capped like the rest,
        // and backticks removed from the path so a code span cannot be closed early.
        const sev = d.severity ? `**${inline(d.severity, 40)}** ` : "";
        const where = d.path ? ` — \`${inline(d.path, 200)}\`` : "";
        const head = `${sev}${d.reason}${where}`;
        // Model output, in a rendered review body: the same sanitiser as a posted comment, and capped. A dropped finding
        // is not a safe finding, and an uncapped list of them is a way to make the POST fail entirely.
        if (d.body) return `- ${head}\n  ${sanitise(d.body).slice(0, 400)}`;
        if (d.raw) return `- ${head}: \`${inline(d.raw, 200)}\``;
        return `- ${head}${d.quote ? `: \`${inline(d.quote, 120)}\`` : ""}`;
      }),
      dropped.length > 25 ? `- …and ${dropped.length - 25} more` : "",
      "",
      "</details>",
    );
  }
  if (turns) lines.push("", `<sub>${turns} turns, advisory only — this never blocks a merge.</sub>`);
  return lines.join("\n");
}

// The anchor: one comment per pull request, edited by every review.
//
// A review body cannot be edited — GitHub has no PATCH for a review — so a *current* state can only live in an issue
// comment. Without it every push leaves another "AI review: 0 inline comments" and the pull request turns into a wall of
// the bot talking to itself. The anchor is that comment, and it is keyed by commit: a commit appears once, and a later
// review of the same commit replaces its row rather than adding a second one.
export const ANCHOR = "ai-review-anchor";

// Below-floor findings are stored with the anchor, compactly, so the list survives the run that found them: they have no other
// durable copy - the review body that would carry them is only posted when there is something inline to say.
export function anchorBelow(body) {
  const marked = String(body || "").match(new RegExp(`ai-review:${ANCHOR}:below:([A-Za-z0-9_-]+)`));
  if (!marked) return [];
  try {
    const items = JSON.parse(Buffer.from(marked[1], "base64url").toString("utf8"));
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

export function anchorBody({ entries, cap = 10, total = entries.length, below = [] }) {
  const recent = entries.slice(0, cap);
  const lines = [
    // The marker is how the next run finds this comment again, and it carries the count of reviews this table has ever held:
    // the rows are capped for readability, so the rows alone cannot say how many there were. The login check is separate: the
    // marker alone would let a pull request author point the bot at a comment of their own.
    `<!-- ai-review:${ANCHOR} total=${total} -->`,
    `**AI review** — ${total} review${total === 1 ? "" : "s"}, last at \`${recent[0]?.sha || "?"}\``,
    "",
    "| commit | result |",
    "|---|---|",
    ...recent.map((e) => `| \`${inline(e.sha, 40)}\` | ${inline(e.result, 60).replace(/\|/g, "\\|")} |`),
  ];
  // What was found and not posted. The anchor is edited in place, so this is the one channel that can say it without adding a
  // comment per push - a review cannot be edited, and one review per commit saying "1 finding not posted" is the wall of bot
  // comments the anchor exists to prevent. The list is cumulative and keyed by commit, because a finding reported for commit A
  // has no other durable copy: dropping it when B is reviewed loses it silently.
  if (below.length) {
    // Stored whole (bounded), rendered in full only for the first few: the summary counts what is stored, so a count can never
    // exceed the list behind it.
    const stored = below.slice(0, 20);
    const recentBelow = stored.slice(0, 6);
    lines.push(
      "",
      `<details><summary>${stored.length} not posted</summary>`,
      "",
      ...recentBelow.map((d) => {
        const sev = d.severity ? `**${inline(d.severity, 40)}** ` : "";
        const where = d.path ? `\`${inline(d.path, 200)}\` ` : "";
        const why = d.reason ? ` _(${inline(d.reason, 40)})_` : "";
        return `- \`${inline(d.sha || "?", 7)}\` ${sev}${where}${inline(d.body || "", 300)}${why}`;
      }),
      stored.length > recentBelow.length ? `- …and ${stored.length - recentBelow.length} more` : "",
      "",
      "</details>",
      `<!-- ai-review:${ANCHOR}:below:${Buffer.from(JSON.stringify(stored)).toString("base64url")} -->`,
    );
  }

  const hidden = total - recent.length;
  if (hidden > 0) {
    lines.push("", `<sub>${hidden} earlier review${hidden === 1 ? "" : "s"} not shown.</sub>`);
  }
  lines.push("", "<sub>advisory only — this never blocks a merge</sub>");
  return lines.join("\n");
}

// Read the table back out. The anchor is the state: the service keeps no second copy of the history.
export function anchorEntries(body) {
  // Unescaped on the way in: `anchorBody` escapes a pipe for the table, and reading the escaped form back as the value means the
  // next write escapes the escape, so each review added a backslash to any result that contained one.
  return [...String(body || "").matchAll(/^\| `([0-9a-f]{7,40})` \| (.+?) \|$/gm)].map((m) => ({
    sha: m[1],
    // Both escapes `inline()` adds to a table cell: a pipe for the table, and `@` so a result cannot mention anyone. Reading
    // back only one of them re-escaped the other on every write.
    result: m[2].replace(/\\\|/g, "|").replace(/\\@/g, "@"),
  }));
}

// How many reviews this table has held, which is more than the rows it shows once the cap is reached.
// The row that says what this commit's review found. `outsideAlreadyReported` counts findings the summary already carries from an
// earlier run: they were found, and a re-run that suppresses the duplicate must not rewrite the row as "clean". `dropped` is
// everything below a floor - severity or confidence - because the row is a count of findings that exist, not of one reason.
export function anchorRow({ fresh = 0, skipped = 0, dropped = 0, outside = 0, outsideAlreadyReported = 0 }) {
  // The row describes the commit's review, not this run: a comment that was already there and one posted now both mean the commit
  // has one inline comment, so a re-run does not rewrite the row into "already posted" and the anchor stays as it was.
  const inline = fresh + skipped;
  const found = inline + dropped + outsideAlreadyReported;
  const result = [
    inline ? `${inline} inline comment${inline === 1 ? "" : "s"}` : null,
    dropped ? `${dropped} not posted` : null,
    outside + outsideAlreadyReported ? `${outside + outsideAlreadyReported} outside` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return { row: found || outside ? result : "clean" };
}

// Ours by name, and nothing if we cannot name ourselves: every identity check in this file fails closed, because a review body
// carries the only copy of an outside-the-diff finding and a stranger's identical words must not suppress it.
export const oursOnly = (reviews, me) => (me ? reviews.filter((r) => r.user?.login === me) : []);

export function anchorTotal(body, rows = anchorEntries(body)) {
  const text = String(body || "");
  const marked = text.match(new RegExp(`ai-review:${ANCHOR} total=(\\d+)`));
  // The count lives in the marker, but an anchor written before it existed still says its total in the header. Reading that as a
  // fallback is what stops the number going backwards the first time a new deployment updates an old comment.
  const header = text.match(/\*\*AI review\*\* — (\d+) review/);
  return Math.max(marked ? Number(marked[1]) : 0, header ? Number(header[1]) : 0, rows.length);
}
