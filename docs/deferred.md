# Deferred

Open issues, dated. Each one is a real defect or a design decision that is not made yet, kept here so the code can stay
honest about what it does not do.

## 2026-12-07 — rules are dynamic, and reachable by the pull request that they judge

pi-rules discovers rules from fixed paths in the working tree (`.pi/rules/`, `.claude/rules/`, `AGENTS.md`, …) plus the
user home, and its only configuration is disable / mode / widget / size caps: no custom directory, no way to ignore the
built-in ones. The precedence rule makes the obvious workaround useless — the closest directory wins, so the checkout's
rules beat anything placed in the user home.

The restore-from-base step was removed rather than fixed. It rewrote rule files in a checkout the agent can write, and
pi-rules re-reads them after every tool result, so a pull request could put its own rule text back and be judged by it. A
guarantee that holds only until the model runs a command reads like safety and is not.

What is wanted: teams keep naming their standards dynamically, and the agent cannot edit what judges it. That likely means
a small rules plugin of our own — load the rule files from a path outside the checkout, match paths and globs, inject the
same way pi-rules does — at which point the rule *changes* in a pull request are reviewable as a diff like anything else.

Until then: the review follows the repository as it is, and a rule file changed by the pull request is part of the change.

## 2026-12-07 — the reviewing agent shares a network namespace with the admin API

bwrap gives the review its own PID namespace and hides `/data`, but not its own network namespace: `127.0.0.1` inside the
fence is the container, and the admin server listens on `0.0.0.0` there. A pull request controls the agent's instructions,
so it can drive `GET /state`, `GET /sessions` (other pull requests' transcripts), `PATCH /config` and `POST /review`.

A separate container per review was the first answer, and it was wrong on its own: containers on the default bridge reach
each other by IP, so the review could still reach the poller's admin port (`{"ok":true}` from the poller's container IP,
measured). The review is a child process instead, so there is no bridge to build: the admin port is reachable from inside the
fence, and `AI_REVIEW_ADMIN_TOKEN` is what stops a request from it.

Measured on the apps VM under `runsc`: `/proc/1/environ` inside the sandbox showed only the whitelisted child environment, so
that path did not reproduce — the sandbox is its own kernel and the child env is a whitelist, key included as a per-run proxy
token rather than the real one.
