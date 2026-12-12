// What a review did, kept after it finished.
//
// The run folder is deleted when a review ends — the clone, the events, the findings — so the only record today is one
// line in the ledger and a log. The trace is the thing worth keeping: the turns, the tool calls, what came back, the
// findings and the model's own words. That is what answers "why did it say that" a week later.
//
// Kept per reviewed commit under /data/sessions, pruned by age and count on every save.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderTranscript } from "../lib/transcript.mjs";

const DIR = "sessions";

export const sessionId = (repo, pr, sha) => `${repo.replace("/", "__")}-${pr}-${String(sha).slice(0, 8)}`;

// Only what the viewer needs to list a session without reading a 3 MB trace.
// `dir` is already the sessions root; joining DIR again pointed at sessions/sessions/<id> and every list entry came back
// with an id and nothing else.
function summarise(dir, name) {
  return { id: name, ...readMeta(join(dir, name)) };
}

const hasTurns = (events) => {
  try {
    return /"type":"turn_end"/.test(readFileSync(events, "utf8"));
  } catch {
    return false;
  }
};

function readMeta(sessionDir) {
  try {
    return JSON.parse(readFileSync(join(sessionDir, "meta.json"), "utf8"));
  } catch {
    return {};
  }
}

export function saveSession({ workdir, settings, item, staged, outcome, model }) {
  const id = sessionId(item.repo, item.pr, staged.head);
  const dir = join(workdir, DIR, id);
  try {
    // The id is the commit, so a retry of the same commit lands on the same session. A retry that never reached the model
    // has nothing to say and must not overwrite a trace that does: measured, a forty-minute review was replaced by an
    // empty "skipped" from the attempt after it.
    const existing = readMeta(dir);
    if (Number(existing.turns || 0) > 0 && !hasTurns(join(staged.io, "events.jsonl"))) return null;
    mkdirSync(dir, { recursive: true });
    const events = join(staged.io, "events.jsonl");
    let turns = 0;
    if (existsSync(events)) {
      copyFileSync(events, join(dir, "events.jsonl"));
      turns = (readFileSync(events, "utf8").match(/"type":"turn_end"/g) || []).length;
      // Rendered here, once: the viewer and anything later reading the file get the readable form, and the events stay
      // for the detail the transcript clips.
      const lines = readFileSync(events, "utf8").split(String.fromCharCode(10));
      writeFileSync(join(dir, "transcript.md"), renderTranscript(lines));
    }
    if (existsSync(join(staged.io, "findings.jsonl"))) copyFileSync(join(staged.io, "findings.jsonl"), join(dir, "findings.jsonl"));
    // The prompt the review was given. It is not in the event stream — the client adds its own system prompt at request
    // time and never echoes it — so this file is the only copy of what the model was told.
    if (existsSync(join(staged.io, "prompt.txt"))) copyFileSync(join(staged.io, "prompt.txt"), join(dir, "prompt.txt"));
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify(
        { repo: item.repo, pr: item.pr, sha: staged.head, base: staged.base, outcome, model, turns, at: new Date().toISOString() },
        null,
        2,
      ),
    );
    prune({ workdir, settings });
    return id;
  } catch {
    // A trace that cannot be kept is not a reason to fail a review that already happened.
    return null;
  }
}

// Age first, then count: a session past its age goes whether or not the count would have kept it, and the count is what
// stops a busy repository from filling the volume faster than thirty days would.
export function prune({ workdir, settings }) {
  const root = join(workdir, DIR);
  if (!existsSync(root)) return { removed: 0 };
  const days = Number(settings.sessions?.days ?? 30);
  const max = Number(settings.sessions?.max ?? 100);
  const cutoff = Date.now() - days * 86400000;

  const entries = readdirSync(root)
    .map((name) => {
      const path = join(root, name);
      let at = 0;
      try {
        at = Date.parse(readMeta(path).at || "") || statSync(path).mtimeMs;
      } catch {
        at = 0;
      }
      return { name, path, at };
    })
    .sort((a, b) => b.at - a.at);

  let removed = 0;
  entries.forEach((entry, index) => {
    if (entry.at >= cutoff && index < max) return;
    rmSync(entry.path, { recursive: true, force: true });
    removed += 1;
  });
  return { removed };
}

// Every session, newest first. A review in flight is listed too, from its run folder, so the page can show a trace while
// it is being written rather than only afterwards.
export function listSessions({ workdir, runs = {} }) {
  const root = join(workdir, DIR);
  const stored = existsSync(root) ? readdirSync(root).map((name) => summarise(root, name)) : [];
  const live = Object.entries(runs).map(([id, info]) => ({ id: `live:${id}`, live: true, ...info }));
  return [...live, ...stored].sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
}

// The transcript is a plain-text format this repository produces (see lib/transcript.mjs): a `--- turn n · meta` header,
// then the model's own words, [thinking] blocks, [tool] calls and [result]s, closed by `===` and a summary line. Parsing
// it here keeps the format in one place — the writer — and lets the page show turns, tools and results as such.
export function parseTrace(text) {
  const turns = [];
  const lines = String(text || "").split(String.fromCharCode(10));
  let current = null;
  let summary = null;
  let inThinking = false;

  const block = (current, kind) => {
    const b = { kind, text: [] };
    current.blocks.push(b);
    return b;
  };

  for (const line of lines) {
    const turn = /^--- turn (\d+) · (.*)$/.exec(line);
    if (turn) {
      current = { n: Number(turn[1]), meta: turn[2].split(" · ").filter(Boolean), blocks: [] };
      turns.push(current);
      inThinking = false;
      continue;
    }
    if (line.trim() === "===") {
      current = null;
      continue;
    }
    if (!current) {
      if (line.trim() && !summary) summary = line.trim();
      continue;
    }
    if (line.trim() === "[thinking]") {
      block(current, "thinking");
      inThinking = true;
      continue;
    }
    const tool = /^\[tool\] (\S+)\s*(.*)$/.exec(line);
    if (tool) {
      // A tool block's text is its name, not lines to join: the name is one token and joining it produced `["bash"]`.
      current.blocks.push({ kind: "tool", text: tool[1], args: tool[2] || "" });
      continue;
    }
    const result = /^\[result( ERROR)?\] (.*)$/.exec(line);
    if (result) {
      const b = block(current, "result");
      b.error = Boolean(result[1]);
      b.text.push(result[2]);
      continue;
    }
    // A blank line is part of the block that is open. Ending the block here pushed every paragraph after the first into a
    // visible text block, so a reader saw raw reasoning as if it were the model talking to them. A block ends at the next
    // marker: a turn header, a [tool], a [result], or the closing ===.
    if (!line.trim()) {
      const last = current.blocks[current.blocks.length - 1];
      if (last?.kind === "thinking" || last?.kind === "text") last.text.push("");
      continue;
    }
    const last = current.blocks[current.blocks.length - 1];
    if (inThinking && last?.kind === "thinking") last.text.push(line);
    else if (last?.kind === "text") last.text.push(line);
    else block(current, "text").text.push(line);
  }

  for (const t of turns) {
    for (const b of t.blocks) {
      if (b.kind === "tool") continue;
      b.text = b.text.join("\n").trim();
    }
  }
  return { summary, turns };
}

export function readSession({ workdir, id }) {
  // An id is used as a path. `..%2F..%2Fapp.pem` walked out of the sessions directory and read whatever happened to be
  // called transcript.md or events.jsonl; only names this module can produce are accepted.
  const raw = String(id);
  const name = raw.startsWith("live:") ? raw.slice(5) : raw;
  // `..` is made of the same characters as an id, so the class alone lets it through and `join(root, "..")` walks out of the
  // sessions directory. An id this module produced never contains a path segment that means "up".
  if (!/^[\w.-]+$/.test(name) || name === "." || name === ".." || name.includes("..")) {
    throw new Error(`not a session id: ${raw.slice(0, 80)}`);
  }
  const live = raw.startsWith("live:");
  const dir = live ? join(workdir, "runs", String(id).slice(5), "io") : join(workdir, DIR, String(id));
  const meta = live ? {} : readMeta(dir);
  if (!existsSync(dir)) throw new Error(`no session ${id}`);
  const transcript = join(dir, "transcript.md");
  const text = existsSync(transcript)
    ? readFileSync(transcript, "utf8")
    : existsSync(join(dir, "events.jsonl"))
    ? renderTranscript(readFileSync(join(dir, "events.jsonl"), "utf8").split(String.fromCharCode(10)))
    : null;
  if (text === null) throw new Error(`session ${id} has no trace yet`);
  const parsed = parseTrace(text);
  const promptFile = join(dir, "prompt.txt");
  const prompt = existsSync(promptFile) ? readFileSync(promptFile, "utf8") : null;
  return { ...meta, live, summary: parsed.summary, turns: parsed.turns, prompt, markdown: text };
}
