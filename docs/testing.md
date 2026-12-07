# Tests

What is worth a test, and what is not.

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
