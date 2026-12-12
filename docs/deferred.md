# Deferred

Open issues, dated. Each one is a real defect or a decision that is not made yet, kept here so the code can stay
honest about what it does not do.

## 2026-12-12 — rules are not read at all

Repositories keep their standards in rule files (`AGENTS.md`, `.pi/rules/**`, `.claude/rules/**`), and those were injected
into the review by a third-party extension loaded from git. A git package has to be fetched, and the agent's sandbox now has
no network, so the extension was removed rather than kept as a package that quietly failed to load.

What a rewrite has to solve, in order: it works with no network; it reads rules from a path the agent cannot write, because
pi-rules re-reads them after every tool result and a pull request could otherwise put its own text back and be judged by it;
and it matches paths and globs the same way for every review.

Until then, a review follows the change and the harness's own prompt, and the repository's standards are not part of it.

## 2026-12-11 — a review cannot install anything

`agentNetwork: "socket"` gives the agent no network, so `npm install`, `pip install` and any test that reaches
the internet fail. The prompt says so, and a failed install is not filed as a defect, but the review still
cannot run those tests. A deployment serving such a repository sets `agentNetwork: "full"`, which gives the agent
this container's network — and reaches the admin API with it.

What is wanted: the agent reaches the model and nothing else, with the admin API unreachable either way. A
per-port filter inside the sandbox (Landlock's network rules, if the runtime implements them) or a transport
that is not TCP would both do it; neither is chosen.

## 2026-12-12 — the reading policy steers the wrong way

The prompt opens its working section with "read narrowly first: search for the name beside the change, then read the lines
around it", and `src/extensions/no-progress.js` counts every path a command mentions and steers when one is touched again. Both
police a symptom. A run re-reads because it is working something out, and the turn that looks redundant from the outside is
often the one that finds the defect; the bounds that actually cost money already exist — turn cap, wall clock, context budget —
and they do not need help from a heuristic that cannot tell thinking from spinning.

What is wanted: tell the agent to read a whole file when the change touches it, and to re-read whatever it needs while a
suspicion stands. The guard should count *identical repeated commands*, which is a sign of a loop, rather than repeated
targets, which is a sign of a review. Revisit the prompt line and the extension together, since they were written to agree.

## 2026-12-12 — coverage is a turn counter wearing a name it no longer earns

Files-opened coverage was removed because `bash` reads files in ways the event stream cannot see, so the report was wrong more
often than it was right. `src/lib/coverage.mjs` survives it, and the only caller is `post.mjs`:

```js
turns = eventsFile ? openedFiles(eventsFile, { root: process.cwd() }).turns : 0;
```

That is a whole event-stream parse and a per-path set, for one number in the review body. Replace it with a turn count — the
outcome already counts `calls` — and move `normalisePath` to wherever it belongs, then delete the module. Until then the name
suggests a check that no longer exists, which is how a reader concludes the wrong thing about what is enforced.
