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
function summarise(dir, name) {
  const meta = readMeta(join(dir, DIR, name));
  return { id: name, ...meta };
}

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

export function readSession({ workdir, id }) {
  const live = String(id).startsWith("live:");
  const dir = live ? join(workdir, "runs", String(id).slice(5), "io") : join(workdir, DIR, String(id));
  const meta = live ? {} : readMeta(dir);
  if (!existsSync(dir)) throw new Error(`no session ${id}`);
  const transcript = join(dir, "transcript.md");
  if (existsSync(transcript)) return { ...meta, live, markdown: readFileSync(transcript, "utf8") };
  const events = join(dir, "events.jsonl");
  if (!existsSync(events)) throw new Error(`session ${id} has no trace yet`);
  return { ...meta, live, markdown: renderTranscript(readFileSync(events, "utf8").split(String.fromCharCode(10))) };
}
