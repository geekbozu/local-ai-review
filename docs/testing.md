# Testing

How to run the suite, and what is worth a test.

## Running it

```bash
npm test                                   # everything
node --test test/fence.test.mjs            # the fences, for real - needs bwrap or runsc
```

Six tests skip where the runtime is missing: the two fence suites and the relay round trip exist only on a host with a
sandbox, and one unix-socket test skips on Windows. `npm test` on a laptop therefore reports passes and skips, and the
skips are the sandbox tests rather than a gap.

Inside the service image, where both sandbox tests can run:

```bash
docker run --rm --user 0 --cap-add SYS_ADMIN --cap-add SYS_PTRACE \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  --entrypoint node -v "$PWD:/repo:ro" -w /repo ai-review-service:local \
  --test test/fence.test.mjs test/nonet.test.mjs
```

## What each file covers

| file | what it holds |
|---|---|
| `test/fence.test.mjs` | each fence started for real: workspace writable, `io` not, a path outside unreadable, no network by default |
| `test/plan.test.mjs` | what will run, as a value: the tool list and the extension list, the launcher, the fence's mounts and flags, the extension's own registration check |
| `test/nonet.test.mjs` | the network mode reaching both fences, the relay round trip, the deployment setting |
| `test/service.test.mjs` | the poller's decisions, the ledger, the admin API, the settings validation |
| `test/workflow.test.mjs` | one review end to end against a stand-in client, and the reporting contract |
| `test/post.test.mjs`, `test/post-e2e.test.mjs` | anchoring, floors, dedupe, sanitisers, and one poster run with nothing mocked |
| `test/config.test.mjs` | `.ai-review.json` validation, the prompt's contract |
| `test/outcome.test.mjs` | `reported` / `clean` / `stalled` from an event stream |
| `test/watch.test.mjs`, `test/loader.test.mjs`, `test/turncap.test.mjs` | the event watcher, backend loaders, the budget |

## What is worth a test, and what is not

## Worth it

- **Confusing business logic.** The trust rule that decides whether a pull request is reviewed at all; the dedupe marker
  that decides whether a finding is new; the severity floor and clamping that decide where a comment lands; the model
  name that resolves to a backend. If a reader has to hold three facts at once to see why the code is right, a test earns
  its place.
- **Critical behaviour.** Something whose failure is silent, or expensive, or lies in the artifact: a skip that is
  recorded as a clean review, a ledger row that marks unreviewed code reviewed, a key in a file that gets served.
- **A bug that happened.** The regression test for a real defect is the cheapest test there is, because someone already
  paid for it once.

## Not worth it

- **Libraries and language features.** No tests for `JSON.parse`, `fs.renameSync`, `AbortSignal`, or that an array sorts.
  The runtime has those.
- **Third-party APIs.** Nothing here regresses GitHub. A test that asserts GitHub's JSON shape tests GitHub, and it will
  be wrong the day they change it and silent until then. Where the network is involved, use a stand-in when the value is
  in *our* decision (what we post, what we skip, what we retry), not in the wire.
- **Integration for its own sake.** An end-to-end test is justified only when something is exceptionally fragile — a path
  whose wiring has silently broken before. `test/post-e2e.test.mjs` exists because a `ReferenceError` in the poster cost a
  full review with nothing posted, and no unit test could see it.
- **Coverage as a number.** A test that exists to touch a line is a maintenance cost with no return.

## Shape

- One assertion about behaviour, named after the behaviour. `it returns 2` says nothing; `a model naming an unconfigured
  backend fails to resolve` says what broke.
- Test the seam the caller uses. If the only way to test something is to reach into its internals, that is a design
  complaint, not a test to write.
- A slow test has to be doing something a fast one cannot. A test that sleeps to prove timing is usually proving the
  clock.
