# Deferred

Open issues, dated. Each one is a real defect or a decision that is not made yet, kept here so the code can stay
honest about what it does not do.

## 2026-12-07 — rules are dynamic, and reachable by the pull request that they judge

pi-rules discovers rules from fixed paths in the working tree (`.pi/rules/`, `.claude/rules/`, `AGENTS.md`, …)
plus the user home, and its only configuration is disable / mode / widget / size caps: no custom directory, no
way to ignore the built-in ones. The precedence rule makes the obvious workaround useless — the closest
directory wins, so the checkout's rules beat anything placed in the user home.

The harness enforces the parts that decide what is posted (the severity floor, the confidence gate, the filing
contract), so a rule cannot loosen the review. It can still steer it: the agent reads rule text from the
checkout it is reviewing.

What is wanted: teams keep naming their standards dynamically, and the agent cannot edit what judges it. That
means a small rules plugin of our own — load the rule files from a path outside the checkout, match paths and
globs, inject the same way pi-rules does — at which point a pull request's rule *changes* are reviewable as a
diff like anything else.

Until then: the review follows the repository as it is, and a rule file changed by the pull request is part of
the change.

## 2026-12-11 — a review cannot install anything

`agentNetwork: "socket"` gives the agent no network, so `npm install`, `pip install` and any test that reaches
the internet fail. The prompt says so, and a failed install is not filed as a defect, but the review still
cannot run those tests. A deployment serving such a repository sets `agentNetwork: "full"`, which gives the agent
this container's network — and reaches the admin API with it.

What is wanted: the agent reaches the model and nothing else, with the admin API unreachable either way. A
per-port filter inside the sandbox (Landlock's network rules, if the runtime implements them) or a transport
that is not TCP would both do it; neither is chosen.
