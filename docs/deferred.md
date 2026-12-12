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
