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
image: ai-review-service        poller + node + git + docker CLI + the action's src/
  /app            the action's code, baked in, read only
  /data           volume: GitHub App key, ledger, config, logs
  /data/runs/<id> one review: the checkout and its output — deleted afterwards
```

## One review, step by step

Nothing outlives a review except its log. Each review clones the repository into its own folder under `/data/runs/`,
works there, and the folder is deleted in a `finally` whether the review posted, skipped, failed or threw. Measured on
this repository: 1.1 s and 774 KB per clone, which is cheaper than keeping a mirror and pruning it.

1. **Poll.** Every couple of minutes, list the open PRs. Skip drafts, closed PRs, PRs we already reviewed at this
   commit, and PRs that fail the trust rule.
2. **Stage.** Fetch the PR into `/data/runs/<id>/work`. Hooks off. No submodules. Nothing from the repo is executed
   here.
3. **Run.** In a container started for this review and removed with it: `node /app/src/review.mjs`, then
   `node /app/src/post.mjs`. Same code, same env as the action uses today. That container is the boundary — the
   deployment picks its runtime, `runtime: "runsc"` for gVisor — and the repo's `sandbox` key decides whether bwrap adds
   a second fence inside it.
4. **Clean.** Delete `/data/runs/<id>`. Always, even after a crash — the poller also sweeps old folders at start.

One review at a time, and it is the poller's own guard rather than a lock file: a poll and a forced
review share one worker, and the admin API answers 409 rather than starting a second review.

## What lives where

| where | what | deleted? |
|---|---|---|
| `/data` | GitHub App key, ledger, config, logs | no |
| `/data/runs/<id>` | checkout, findings, transcript, logs | yes, every review |
| `/app` | the action's code | no |

The review container is given `/work` — the checkout — and `/io`, where findings and the transcript land, and nothing
else. `/data` is not one of its mounts, so the App key and the ledger are unreachable from the model whether or not
bwrap is on. bwrap is what hides the rest of the container from it.

## Trust

The code being reviewed is trusted, and the *service's* config says which PRs count — `service.json` in `/data`, which
a pull request cannot write:

```json
"trust": { "sameRepo": true, "authors": ["geek", "teammate"] }
```

- `sameRepo` — skip PRs from forks
- `authors` — only review these logins
- both empty — review everything, like today

It is service-side for the same reason as `owners`: a repository's own config is written by the PR under review, and a
PR must not decide whether it is reviewed.

The poller checks this before it fetches anything, and logs one line when it skips: `skipping #12 (author not allowed)`.

## Isolation

Four layers, four jobs:

- **Proxmox VM** keeps the service off the rest of the network.
- **Docker** keeps it off the VM's own files: no host paths, no host node, no host keys.
- **gVisor (`runsc`)** keeps it off the VM's kernel. Every syscall the model makes goes to a user-space kernel, so a
  kernel bug is not reachable from the review.
- **bwrap** keeps the model out of the rest of the container: `/app`, `/run`, and anything else the container mounts.

The inner fence is named in the repository's `.ai-review.json`:

```json
"sandbox": "bwrap"      // the default: bwrap inside the container
"sandbox": "container"  // the runtime around the container is the boundary; no bwrap
```

That file is written by the pull request under review, so `container` is not a claim a PR can make on its own: the
review refuses unless the launcher set `AI_REVIEW_BOUNDARY=container`, and only the worker does, and only when
`runtime` is `runsc`. A PR that names an isolation the deployment does not provide fails its own review. What it cannot
do is get less than the deployment gives it — a PR asking for `bwrap` under `runsc` is still inside gVisor.

`src/steps/sandbox.mjs` is the bwrap fence, and it fails rather than running unfenced when bwrap is missing. The
container path's boundary is the worker's `--runtime`, and nothing inside the container re-checks it: that is exactly
why `container` requires the launcher's word instead of taking the repository's.

A host with gVisor sets `runtime: "runsc"` in `service.json` and `sandbox: "container"` in the repository's
`.ai-review.json`; bwrap is then redundant. Where gVisor is not available the default `bwrap` stays, and the Docker
container is the outer boundary.

## Deployment check

The service has run on a Windows box with Docker and bwrap inside it, and nowhere else. Before it is trusted with
anybody's repository, these are the things that have never been exercised. Each one fails loudly if it is wrong, which
is why they can be checked in an afternoon:

1. **gVisor actually runs.** `docker info | grep -i runc` shows `runsc` registered; `service.json` says
   `"runtime": "runsc"`; the repository's `.ai-review.json` says `"sandbox": "container"`. Force a review and confirm the
   container was `runsc`, not the default runtime — `docker inspect` while it runs, and `docker run --runtime runsc` fails
   outright on a host without it, so a completed review is not nothing.
2. **The key is unreachable from a review.** Inside the review container, `/data` does not exist and `ls /` shows only
   `/work`, `/io`, `/action`. This is the claim the doc makes twice and nothing tests.
3. **Cleanup after a kill.** Start a review, kill the poller, start it again: the log says how many run folders it removed,
   `runs/` is empty, and `docker ps --filter label=ai-review-worker` shows nothing.
4. **A clean review leaves one comment that updates**, not a comment per push. `dryRun: true` first, so nothing lands on
   somebody's pull request while checking.

## Running it

```bash
# once, for testing: one poll, then exit
docker run --rm \
  -v /srv/ai-review/data:/data \
  --entrypoint node ai-review-service:local /app/src/service/main.mjs --once

# as a service
docker run -d --restart unless-stopped --name ai-review \
  -v /srv/ai-review/data:/data \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -p 8080:8080 \
  ai-review-service:local
```

`/data` holds `service.json`, `app.pem`, `ledger.json`, `logs/` and `runs/`. Mount it at the same path in the poller
and on the host (`dataHostPath`), because sibling containers are started by the host daemon and a mount has to name a
host path.

The Docker socket is what lets the poller start a review container. That is root on the host for anything that can
reach it, so the poller is the only thing that gets it, and it runs no model code: reviews are siblings.

### Admin API

| | |
|---|---|
| `GET /` | the page: status, repositories, defaults, backends, review-now, the ledger |
| `GET /health` | liveness, and how many rows are done / running / retrying / blocked / dry |
| `GET /state` | the ledger |
| `GET /config` | the effective settings, with each backend's key replaced by `hasKey` |
| `PUT /repos` `{"repos":[…]}‌` | replace the watched list |
| `PATCH /config` | the defaults: model, defaultBackend, backends, trust, dryRun, pollSeconds, maxAgeMinutes, timeBudgetMinutes, reviewTimeoutMinutes, owners |
| `POST /review` `{"repo":"owner/name","pr":12}` | force one review now, through the same path a poll uses; 409 if one is already running |

A write is validated before it is renamed into place, so an edit that would not load changes nothing and the service
keeps the last good configuration. The poller re-reads the file every tick, so a change takes effect on the next poll
without a restart. What the page may change is a list: `image` and the App id are the deployment's, and a PATCH naming
them is refused rather than ignored.

Set `admin.port` in `service.json`. There is no token: whoever can reach the port can already read the App
key from `/data`, so authentication belongs to whatever sits in front of this. Do not publish the port.

## The anchor comment

A review body cannot be edited — GitHub has no PATCH for one — so every push that posted a summary left another one
behind. Instead the bot keeps **one** comment per pull request and edits it: a table of reviewed commits, newest first,
`clean` or the count it posted. A commit appears once; a later review of the same commit replaces its row.

Inline comments are unaffected: they hang off the commit they describe, with their own dedupe markers. A clean review
creates no review object at all — the anchor is where it says so — and editing a comment sends no notification, which
is the point.

## When something goes wrong

| what happened | what the service does |
|---|---|
| card busy, or the load timed out | wait, try again later |
| device locked (needs a person) | try again slowly, and say so in the log |
| model refused, config wrong | retry on the next poll, and say so: the poller cannot tell a broken config from a busy card, and a review that is owed stays owed |
| review posted | record the commit, done |

## Files

```
src/service/main.mjs      poll, queue, run one at a time
src/service/github.mjs    App key → token, list PRs, post reviews
src/service/ledger.mjs    which PR at which commit was already reviewed
src/service/worker.mjs    stage, run one container, clean up
src/service/poll.mjs      find PRs that need a review
```

The action keeps working. Both call `src/review.mjs`; the service is a caller, not a fork.

## Not doing

- webhooks — polling is enough and needs no public endpoint
- warm models — the card is also a gaming card, so the model loads per review as it does now
- more than one review at a time
- chroot — bwrap does the same trick without root, and with namespaces
