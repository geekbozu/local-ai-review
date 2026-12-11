# The service

**Status:** running. This is the design and the intent behind it; the deployment checks are at the end.

## What it is

The review as a service instead of a job. A container polls GitHub for pull requests, reviews one at a time,
and posts the findings — the same `src/review.mjs` and `src/post.mjs` the action runs, called by a loop
rather than by a workflow.

A job runs once per push on a fresh machine, so every review starts with a cold model load inside the job's
clock, and a job that cannot get a model skips and leaves CI green. A service can wait, try again later,
and remember what it already reviewed.

## Shape

One container for the review. No root, no Docker socket, no second container.

```
/data                     App key, backend keys, ledger, sessions, logs, run folders
/data/runs/<repo>-<pr>    one review: the checkout, the findings, the trace, the agent's own directory
/app                      the code
```

For each pull request: clone into the run folder → read the repository's `.ai-review.json` **from the base
commit** → freeze the posting policy into a directory the agent never sees → run the review as a child
process → post from this process.

## The fence

The agent runs somebody else's code. One seam, `src/steps/fence.mjs`, two implementations, chosen by
`boundary` in `service.json`:

| `boundary` | what holds the agent | what it needs |
|---|---|---|
| `gvisor` (default) | `runsc` for the agent's process alone, on a bundle whose root holds the workspace and the run's io and nothing else | `runsc` and its sidecars on the container's PATH, `runscPath` naming it, `uidmap` and a subuid range, `--security-opt seccomp=unconfined --security-opt apparmor=unconfined` |
| `bwrap` | bubblewrap inside the container: `/data`, `/root`, `/run` and `/tmp` masked, a fresh `/proc`, a PID namespace | `--cap-add SYS_ADMIN --cap-add SYS_PTRACE` and the same two security options |
| `none` | nothing; the agent is a child of this process | a machine you trust, and it says so at start |

The fence is the deployment's, never the repository's: `.ai-review.json` arrives with the pull request being
reviewed, and a pull request must not choose what contains it. The worker copies the deployment's word into
the run as `deployment.json`, from outside the checkout.

`review.mjs` refuses rather than running with less: no bubblewrap, or a `runsc` that cannot be executed, or
an accepted boundary it cannot establish, is a failed review and not an unfenced one.

## The agent's network

The agent's only route to anything is one unix socket.

```
parent (this process)
  key proxy      listens on /data/runs/<id>/io/model.sock
  admin API      127.0.0.1:<port>, the operator's page, unchanged
sandbox
  no interfaces  gVisor: --network=none    bubblewrap: --unshare-net --unshare-user
  relay          127.0.0.1:<port> in the sandbox's own loopback, piping to model.sock
  agent          AI_REVIEW_BASE_URL=http://127.0.0.1:<port>
```

Two properties follow, and they are the reason for the shape:

- the admin API is **unreachable** from the agent rather than guarded by a sentinel, because the agent's
  `127.0.0.1` is the sandbox's own;
- the per-run proxy token stops mattering as a secret: the socket path is the capability, and the real key
  never leaves this process.

`agentNetwork` is the deployment's flag and the operator's risk:

| value | the agent gets |
|---|---|
| `socket` (default) | no interface at all; the model arrives through the socket |
| `full` | this container's network, which also reaches the admin API, and its token is then the only control |

`full` exists for a deployment whose repositories install packages or run tests that need the internet.
Choosing it is choosing that exposure.

The prompt tells the agent when there is no network, so a dependency that could not be downloaded is not
filed as defects: a locked sandbox changes what a review can conclude, and the agent should say what it
could not run rather than report the lock.

## What the pull request can and cannot do

It writes its own code, its rule files, its commit messages, and possibly the comment that asks for a review.
None of that reaches the App key, the backend keys, the admin token, the ledger, or another repository's
session. It cannot write the outcome file, the event stream, or the frozen policy — so it cannot claim its
own review was clean, and it cannot lower the floor its findings are judged against. Rule files are read from
its own checkout, which is a known exposure: `docs/deferred.md` has the shape of the fix.

`finish_review(clean: true)` without a single tool call is a stall, not a clean review: an injected "report
nothing" produces a retry, not a stamp.

## Retries, and what counts as progress

A review that fails is retried on a ladder — 2, 5, 15, 60, 240 minutes, `failed` at eight attempts — because a
model host that is busy now is usually free later. A force-push starts the ladder again. A review that stalls
is a failure, not a clean verdict, and it retries.

The ledger is the source of truth for what is owed. The GitHub listing cache is a validator: a 304 runs the
decision against the cached listing rather than skipping it.

## Surfaces

The page is the operator's: status, repositories, defaults, backends, review-now, the ledger, and a session
viewer showing a run's whole event stream. It is served over TCP and gated by `AI_REVIEW_ADMIN_TOKEN`,
because "the network in front is the auth" holds for a peer on the network and fails for a process inside
this container. A port without a token is a startup error.

A review triggered by an @-mention from a trusted author is a forced review: `draft`/fork/author rules still
apply, but the ledger and age do not.

## Deployment check

These are the things worth confirming on a new host before trusting it with a repository:

1. **The fences start.** `node --test test/fence.test.mjs` inside the image: each fence that this host
   provides is started for real and asked what it can reach — the workspace writable, the run's io not, a path
   outside it unreadable, this container's loopback refused.
2. **The agent cannot read the key material.** From inside the fence, `ln -l /data` and `cat /data/app.pem`
   both fail, and `/proc/1/environ` shows only the whitelisted child environment.
3. **The admin port answers only to the token.** It is reachable from inside the fence in `agentNetwork:
   "full"` and by design; the token is the control there, and the port is a startup error without one.
4. **A clean review leaves one comment that updates**, not a comment per push. `dryRun: true` first, so
   nothing lands on somebody's pull request while checking.
5. **A killed review leaves nothing that confuses the next one.** Kill the service mid-review and start it
   again: the leftover folder is reused by the next review of that pull request, or harmless.
