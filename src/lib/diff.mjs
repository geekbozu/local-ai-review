// Turns `git diff -U<n>` into the line maps the poster needs: which new-file line numbers were added, and
// which are context. A review comment can only attach to one of those two, so this is the filter that decides
// whether a finding can be posted at all.

const FILE_HEADER = /^diff --git a\/(.+) b\/(.+)$/;
const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

// Line endings are inconsistent by nature here: the checkout is Windows, the diff may be CRLF, mixed, or LF, and
// the model quotes whatever it read. Every comparison in this file and in the poster goes through one of these,
// so no code path depends on which ending turned up.
export const stripCr = (s) => (s.endsWith("\r") ? s.slice(0, -1) : s);
export const normalise = (s) => stripCr(String(s)).trimEnd();

export function parseDiff(text) {
  const files = new Map();
  let file = null;
  let newLine = 0;
  let oldLine = 0;
  let hunkSeen = false;

  for (const line of text.split("\n")) {
    const raw = stripCr(line);
    const header = FILE_HEADER.exec(raw);
    if (header) {
      file = { path: normalise(header[2]), added: [], context: [], removed: 0, hunks: 0, removedAt: [] };
      files.set(file.path, file);
      hunkSeen = false;
      continue;
    }
    if (!file) continue;
    // Everything before a hunk is metadata: `index`, `old mode`, `new file mode`, `rename from/to`, `similarity index`,
    // `Binary files ... differ`. Any of it landing in `context` invents a line number, and a quote matching that text
    // would anchor a finding to line 1.
    if (!hunkSeen && !HUNK.test(raw)) continue;
    if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("index ")) continue;

    const hunk = HUNK.exec(raw);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      hunkSeen = true;
      file.hunks += 1;
      continue;
    }

    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    // A diff that ends with a newline splits into a trailing empty element. Counting it as a context line invents a line
    // past the end of every file — measured on a 12-line file, which offered line 13 — and `resolveLine` then clamps a
    // finding onto it, where GitHub answers 422 and the whole review is lost. A genuinely blank context line is " ", not "".
    if (raw === "") continue;
    if (raw.startsWith("+")) {
      file.added.push({ line: newLine++, text: normalise(raw.slice(1)), hunk: file.hunks });
      continue;
    }
    if (raw.startsWith("-")) {
      oldLine++;
      file.removed += 1;
      // The new-file position a removal sits at. A deletion-only hunk adds nothing, and a comment still belongs
      // beside the deletion.
      file.removedAt.push(newLine);
      continue;
    }
    file.context.push({ line: newLine++, text: normalise(raw.startsWith(" ") ? raw.slice(1) : raw), hunk: file.hunks });
  }

  return files;
}

// The legacy path: findings written before the schema changed carry a quote, and it still resolves. New findings carry
// a line, which is what `resolveLine` handles.
// Trailing whitespace and line endings are ignored on both sides, because neither survives a round trip through a model
// reliably. Full match first, then leading-whitespace-insensitive — each only when it lands on exactly one line, because
// two candidates is the same failure as none and is dropped rather than guessed.
// A line the model names, resolved against the diff.
//
// GitHub carries an inline comment only on a line it considers part of the pull request's diff, which is computed with
// three lines of context — not the ten this review asks `git diff` for. A line that only exists in the wider context is
// rejected by the API with a 422 that fails the whole review, so the candidates here are the lines GitHub accepts:
// added lines, and context lines within `context` of one.
//
// A number outside those has to become the nearest line that does exist rather than a refusal: a comment two lines off
// is a comment, and the alternative is losing the finding. `clamped` says it moved, and the report counts it.
export function resolveLine(files, path, line, { context = 3 } = {}) {
  const file = files.get(normalise(path));
  const wanted = Number(line);
  if (!file || !Number.isFinite(wanted)) return null;

  const added = file.added.map((l) => ({ ...l, side: "added" }));
  const postable = new Set(added.map((l) => l.line));
  // Seeded from both additions and removals: a hunk that only deletes has no added line, and GitHub still shows its
  // surroundings, so a finding about a deletion has somewhere to land.
  for (const at of [...added.map((l) => l.line), ...(file.removedAt || [])]) {
    for (let d = 0; d <= context; d += 1) {
      postable.add(at - d);
      postable.add(at + d);
    }
  }
  const candidates = [...added, ...file.context.filter((l) => postable.has(l.line)).map((l) => ({ ...l, side: "context" }))];
  if (!candidates.length) return null;

  const exact = candidates.find((c) => c.line === wanted);
  if (exact) return exact;

  let best = null;
  for (const c of candidates) {
    const distance = Math.abs(c.line - wanted);
    if (!best || distance < best.distance || (distance === best.distance && c.side === "added" && best.candidate.side !== "added")) {
      best = { candidate: c, distance };
    }
  }
  return best ? { ...best.candidate, clamped: true } : null;
}

// The last line of a range, resolved the same way. Returns null when the end is not in the same hunk as the start, which
// is the only case a multi-line comment cannot express.
export function resolveRange(files, path, from, to, options = {}) {
  const start = resolveLine(files, path, from, options);
  if (!start || to === undefined) return start ? { start } : null;
  const end = resolveLine(files, path, to, options);
  // A multi-line comment cannot span hunks: GitHub rejects the whole review for it. Fall back to the single line the
  // start resolved to, which is always postable.
  if (!end || end.line <= start.line || end.hunk !== start.hunk) return { start };
  return { start, end };
}

export function resolveQuote(files, path, quote) {
  const file = files.get(normalise(path));
  if (!file) return null;

  const postable = new Set(file.added.map((l) => l.line));
  for (const at of [...file.added.map((l) => l.line), ...(file.removedAt || [])]) {
    for (let d = 0; d <= 3; d += 1) {
      postable.add(at - d);
      postable.add(at + d);
    }
  }
  const candidates = [
    ...file.added.map((l) => ({ ...l, side: "added" })),
    ...file.context.filter((l) => postable.has(l.line)).map((l) => ({ ...l, side: "context" })),
  ];

  // A model quoting two lines is quoting the line it means plus the one under it. Only the first can carry the
  // anchor, and the uniqueness rules below still refuse to guess. Dropping multi-line quotes instead lost the one
  // medium finding on the planted-defect run — it was reported, correct, and thrown away at posting.
  const wanted = normalise(String(quote).split("\n")[0]);
  if (!wanted) return null;

  const exact = candidates.filter((c) => normalise(c.text) === wanted);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;

  const loose = wanted.trimStart();
  const trimmed = candidates.filter((c) => normalise(c.text).trimStart() === loose);
  return trimmed.length === 1 ? trimmed[0] : null;
}

// Every file the diff touches. The coverage gate asks which of these the agent never opened, so a review that
// read one third of a change cannot present itself as a review of the change.
export function touchedPaths(files) {
  return [...files.keys()];
}

// The size of the change, per file and in total. A file list says what was touched; this says how much, which is what
// an agent needs to decide whether to read around or read the file.
export function diffStats(files) {
  const perFile = [...files.values()].map((f) => ({
    path: f.path,
    added: f.added.length,
    removed: f.removed,
  }));
  const total = perFile.reduce((n, f) => ({ added: n.added + f.added, removed: n.removed + f.removed }), { added: 0, removed: 0 });
  return { perFile, total };
}
