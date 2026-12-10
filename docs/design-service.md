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

One container. The review is a child process of the service, in the same container, and the container's own runtime is the
boundary:

```
image: ai-review-service        node + git + the action's src + pi + bubblewrap
  /app            the action's code, baked in, read only
  /data           volume: GitHub App key, ledger, sessions, logs, run folders
  /data/runs/<id> one review: the checkout and its output — deleted afterwards
```

```
docker run --runtime=runsc …    gVisor is the boundary, and the default. Unprivileged on the host, no capabilities,
                               works under rootless Docker.
"boundary": "bwrap"            bubblewrap inside a plain container. Needs SYS_ADMIN and unconfined seccomp, which
                               rootless Docker cannot give.
"boundary": "none"             a development machine, said out loud once at start.
```

The fence is established where it is built, not claimed at start: `review.mjs` refuses to run when bubblewrap is missing or
`runsc` cannot be executed, because an agent unfenced inside a container that holds the App key is not a review.

Nothing in this container runs as root. The sandbox's uid 0 is the service's own unprivileged uid mapped through a user
namespace, so the agent is root inside a world that contains only its workspace and the run's io: `/data` is masked, and
`/proc/1/environ` inside the fence shows only the whitelisted child environment — measured on the apps VM under `runsc`.
The separation is the sandbox, not a second uid: an unprivileged process cannot change uid, and Node throws when you try.

The admin page and API require a bearer token from `AI_REVIEW_ADMIN_TOKEN`. "The network in front is the auth" holds for a
peer on the network and fails for a process inside this container, which is exactly what the agent is.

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

The review is a child process of the service, so the key and the ledger are in the same filesystem as the review — which
is why the fence matters: `bwrap` gives the agent the checkout and the run's `/io` and nothing else, and `sandbox:
"container"` means the service container itself runs under gVisor. `/data` is where the key is; the agent never sees it.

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
container path's boundary is the runtime the service itself was started with, and nothing inside re-checks it: that is
exactly why the deployment's word is a setting the repository cannot override.

A host with gVisor starts the service with `docker run --runtime=runsc` and sets `"sandbox": "container"` in
`service.json`; bwrap is then redundant. Where gVisor is not available the default `"sandbox": "bwrap"` puts bubblewrap
around the agent, and `"none"` exists for a machine you trust.

## Deployment check

The service has run on a Windows box with Docker, one sandboxed review at a time, and nowhere else. Before it is trusted
with anybody's repository, these are the things that have never been exercised:

1. **gVisor actually runs.** `docker info | grep -i runc` shows `runsc` registered, the service is started with
   `--runtime=runsc`, and `service.json` says `"sandbox": "container"`. Force a review and confirm the container was
   `runsc` — `docker run --runtime runsc` fails outright on a host without it, so a completed review is not nothing.
2. **The agent cannot reach the key.** With `sandbox: "bwrap"`, the agent sees the checkout and its own `/io` and no
   `/data`: from inside a run, `ls /data` fails and `cat /data/app.pem` fails. This is the claim the design leans on and
   nothing has tested.
3. **A killed review leaves nothing that confuses the next one.** Kill the service mid-review, start it again, and the
   leftover folder is either reused by the next review of that pull request or harmless. Nothing sweeps at startup: a run
   cleans up after itself, and a killed run's folder is its own debris.
4. **The review cannot reach the admin port.** The service creates its review network with
   `com.docker.network.bridge.enable_icc=false` and joins it at start, so there is nothing to configure.
   From inside a container on that network try the poller's container IP on `:8080`: it must time out, while the host's
   published port still answers. Desktop does the first part and fails the second — `host.docker.internal` reaches the
   published port regardless of the bind address, which is why this check belongs on the host that will run it. Start a review, then from inside a container on the review network
   (`docker run --rm --network ai-review-net <review image> …`) try the poller's container IP on `:8080`. It must fail. On
   Docker Desktop it will not — measured, no isolation between bridge networks there — which is why this check belongs on
   the host that will run it, not on a laptop.
5. **A clean review leaves one comment that updates**, not a comment per push. `dryRun: true` first, so nothing lands on
   somebody's pull request while checking.

## Running it

```bash
# once, for testing: one poll, then exit
docker run --rm -v /srv/ai-review/data:/data \
  --cap-add SYS_ADMIN --cap-add SYS_PTRACE \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  --entrypoint node ai-review-service:local /app/src/service/main.mjs --once

# as a service, bubblewrap as the boundary
docker run -d --restart unless-stopped --name ai-review \
  -v /srv/ai-review/data:/data -p 127.0.0.1:8080:8080 \
  --cap-add SYS_ADMIN --cap-add SYS_PTRACE \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  ai-review-service:local

# as a service, the container runtime as the boundary
docker run -d --restart unless-stopped --name ai-review \
  -v /srv/ai-review/data:/data -p 127.0.0.1:8080:8080 \
  --runtime=runsc ai-review-service:local
```

`/data` holds `service.json`, `app.pem`, `ledger.json`, `logs/` and `runs/`. It is the only mount, and the image needs no
Docker socket: the review is a child process of the service, in the same container, and the boundary is the one named in
`sandbox`.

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

Set `admin.port` in `service.json` and `AI_REVIEW_ADMIN_TOKEN` in the environment. A port without a token is a startup
error: the agent shares this container, so "the network in front is the auth" holds for a peer on the network and fails for a
process inside it.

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
