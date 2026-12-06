# Review as a service

A small process that watches GitHub and reviews pull requests. It is the same review the action does. It just stops
being a one-shot job.

## Why

A GitHub job runs once per push, on a fresh machine, and then disappears. On this box that means two bad things:

- every review starts with a cold model load, inside the job's clock
- if the card is busy, the job skips and CI stays **green** — no review, no signal

A service can wait. It can try again later, keep a list of what it already reviewed, and stay out of the way when the
card is in use.

## Shape

One Docker image. The host needs Docker and nothing else.

```
image: ai-review-service        poller + bwrap + node + git + the action's src/
  /app            the action's code, baked in, read only
  /data           volume: GitHub App key, ledger, git mirrors
  /runs/<id>/     one review: the checkout and its output — deleted afterwards
```

## One review, step by step

1. **Poll.** Every couple of minutes, list the open PRs. Skip drafts, closed PRs, PRs we already reviewed at this
   commit, and PRs that fail the trust rule.
2. **Stage.** Fetch the PR into `/runs/<id>/work`. Hooks off. No submodules. Nothing from the repo is executed here.
3. **Run.** Under gVisor, and under bwrap where it works: `node /app/src/review.mjs`, then `node /app/src/post.mjs`.
   Same code, same env as the action uses today.
4. **Clean.** Delete `/runs/<id>`. Always, even after a crash — the poller also sweeps old folders at start.

One review at a time. A lock file stops a second one from starting.

## What lives where

| where | what | deleted? |
|---|---|---|
| `/data` | GitHub App key, ledger, git mirrors | no |
| `/runs/<id>` | checkout, findings, transcript, logs | yes, every review |
| `/app` | the action's code | no |

The App key and the ledger live outside every mount the model can see.

## Trust

The code being reviewed is trusted, and config says which PRs count:

```json
"trust": { "sameRepo": true, "authors": ["geek", "teammate"] }
```

- `sameRepo` — skip PRs from forks
- `authors` — only review these logins
- both empty — review everything, like today

The poller checks this before it fetches anything, and logs one line when it skips: `skipping #12 (author not allowed)`.

## Isolation

Three layers, three jobs:

- **Proxmox VM** keeps the service off the rest of the network.
- **Docker** keeps it off the VM's own files: no host paths, no host node, no host keys.
- **gVisor (`runsc`)** keeps it off the VM's kernel. Every syscall the model makes goes to a user-space kernel, so a
  kernel bug is not reachable from the review.
- **bwrap** keeps the model out of the rest of the container: `/data`, `/app`, `/run`.

The isolation mechanism is named in config, not switched off by an environment variable — the repo's rule is that
nothing in the environment may weaken the sandbox:

```json
"sandbox": "bwrap"      // the default: bwrap inside the container
"sandbox": "container"  // the runtime around the container is the boundary; no bwrap
```

`sandbox: container` exists because bwrap may not run inside gVisor (it needs user namespaces, which gVisor supports
only partly). Which one applies is decided by one probe on the host, not by preference:

```bash
docker run --rm --runtime=runsc ai-review:service bwrap --unshare-pid true
```

Exit 0 means bwrap survives and stays the inner layer. A failure means the runtime is the boundary, and the review runs
with `sandbox: container` — recorded in the run, so a row always says which isolation produced it.

Either way `src/steps/sandbox.mjs` keeps its rule: a review that cannot establish its declared boundary fails, rather
than quietly running with less.

## When something goes wrong

| what happened | what the service does |
|---|---|
| card busy, or the load timed out | wait, try again later |
| device locked (needs a person) | try again slowly, and say so in the log |
| model refused, config wrong | drop it, log once |
| review posted | record the commit, done |

## Files

```
src/service/main.mjs      poll, queue, run one at a time
src/service/github.mjs    App key → token, list PRs, post reviews
src/service/ledger.mjs    which PR at which commit was already reviewed
src/service/worker.mjs    stage, run under bwrap, clean up
src/service/poll.mjs      find PRs that need a review
```

The action keeps working. Both call `src/review.mjs`; the service is a caller, not a fork.

## Not doing

- webhooks — polling is enough and needs no public endpoint
- warm models — the card is also a gaming card, so the model loads per review as it does now
- more than one review at a time
- chroot — bwrap does the same trick without root, and with namespaces
