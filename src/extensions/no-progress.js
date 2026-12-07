// No progress: the guard against re-reading the same ground.
//
// The turn cap bounds how long a review may run. It says nothing about whether the run is getting anywhere, and those are
// not the same. Measured on this repository: a review of a two-file patch spent 22 of 26 turns re-reading the same
// README and the same two source files with slightly different greps — hunting for stale references to behaviour the patch
// had changed. Each of those turns re-prefilled ~50 k of context to think about a file it had already read.
//
// The signal is the *target*, not the command. The model never repeated a command: it asked a different question of the
// same file, which is why an identical-command check would never have fired. So each path a command mentions is counted,
// and a file read four times is a file the run is not learning from.
//
// Weak on purpose. A wrong nudge costs findings, so nothing fires before MIN_TURNS, each path is called out once, and a
// run gets at most two nudges. A review that files a finding and then re-reads is doing its job, which is why the nudge
// asks for what is already confirmed rather than telling the model it is wrong.

const PATHS = /[\w./-]+\.(?:mjs|cjs|js|jsx|ts|tsx|json|md|ya?ml|toml|py|go|rs|sh|java|rb|php|cs|swift|kt|c|h|cpp|txt|html|css|sql|vue|svelte|tf|proto)\b/g;
const LIMIT = Number(process.env.AI_REVIEW_REPEAT_LIMIT || 4);
const MIN_TURNS = Number(process.env.AI_REVIEW_REPEAT_MIN_TURNS || 8);

export default function (pi) {
  const touched = new Map(); // path -> times asked about
  const calledOut = new Set();
  let turns = 0;
  let nudges = 0;

  pi.on("turn_end", async () => {
    turns += 1;
  });

  // Reads count too. Counting only bash missed the exact loop this exists to stop - the model re-reading one file with the
  // read tool - and an agent that never shells out was invisible to it.
  pi.on("tool_result", async (event) => {
    const tool = event?.toolName || event?.tool;
    const args = event?.args ?? event?.arguments ?? {};
    const command = tool === "bash" || tool === "grep" || tool === "find" ? String(args.command ?? args.pattern ?? "") : "";
    const explicit = tool === "read" ? [String(args.path ?? "")] : [];
    if (!command && !explicit.length) return;

    // One file has several spellings: `./src/x.mjs` and `src/x.mjs` are the same file, and counting them apart let a run
    // read the same file seven times without ever reaching the limit. Measured: 5 + 2 for one test file.
    // `cd src && cat x.mjs` and `cat src/x.mjs` are one file. The directory a command changes into is joined onto the
    // paths that follow it, which is how the model actually writes them.
    const cd = /(?:^|&&|;)\s*cd\s+(\S+)\s*&&?/.exec(command);
    const base = cd ? cd[1].replace(/\/$/, "") : "";
    const paths = new Set(
      [...(command.match(PATHS) || []), ...explicit]
        .filter((p) => p && !p.includes("node_modules"))
        .map((p) => {
          // Report the path the way a reader knows it: the run's own absolute prefix is noise in a nudge.
          const clean = p.replace(/^.*?\/work\//, "").replace(/^\.\//, "").replace(/\/{2,}/g, "/");
          const joined = base && !clean.startsWith("/") && !clean.startsWith(base) ? `${base}/${clean}` : clean;
          // Report the path as a reader knows it: the run's absolute prefix is noise in a nudge.
          return joined.replace(/^.*?\/work\//, "").replace(/\/{2,}/g, "/");
        }),
    );
    let worst = null;
    for (const path of paths) {
      const times = (touched.get(path) || 0) + 1;
      touched.set(path, times);
      if (times >= LIMIT && !calledOut.has(path) && turns >= MIN_TURNS && nudges < 2) worst = [path, times];
    }

    if (!worst) return;
    const [path, times] = worst;
    calledOut.add(path);
    nudges += 1;
    console.error(`[no-progress] ${path} has been read ${times} times; steering`);

    pi.sendUserMessage(
      `You have read ${path} ${times} times now, asking it slightly different questions. More greps of it will not tell ` +
        `you anything new. Report what you have already confirmed with report_finding, call finish_review when you are ` +
        `done, and stop. If something is genuinely unresolved, say so in your final summary instead of looking again.`,
      { deliverAs: "steer" },
    );
  });

  pi.on("agent_end", async () => {
    const read = [...touched.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (read.length) console.error(`[no-progress] most-read: ${read.map(([p, n]) => `${p}×${n}`).join(" ")}; ${nudges} nudge(s)`);
  });
}
