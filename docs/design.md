# Design

Why this is shaped the way it is. Every claim below was measured on real pull requests against real hardware; the
numbers are what decided the shape, and where a decision was later reversed it says so.

The short version: **an agent with tools, bounded by four things it cannot argue with, posting through a second process
that holds the credential.**

## What was measured

| Finding | Consequence |
|---|---|
| Asked to quote, a model anchors the enclosing function; asked for a line, it names the defect line | Findings carry `line` and an optional `to`, not quoted text (Qwen3.6: `labels.ts:9`→`6`, `stock.ts:9`→`10`) |
| A comment can only attach to a line the diff contains | A line outside every hunk is clamped to the nearest one and reported as clamped |
| A finding on an untouched file has no line to attach to | It is reported in the review summary, not dropped: 0 of 16 runs could deliver a README defect any other way |
| Thinking level counts toward the output ceiling | The ceiling is set in both places it can be set; a model that thinks without room returns nothing |
| Decode speed depends on what is generated (67 tok/s counting, ~24 prose on the same model) | Plan on the slow number; wall time is what a review costs |
| A prompt cache survives an append-only transcript but not a mid-conversation *system* message | Governance messages are sent as user messages |
| An agent loop has no step limit, and one turn can cost minutes | Four bounds, below |
| A 66-minute review was a two-file change | Uniform effort, one budget; path class orders attention and never scales it |
| The agent reports nothing, then reports four findings ten turns later | Silence is not evidence of anything; no guard fires on "no findings yet" |
| The client gives up after five minutes of silence by default | `providerTimeoutMs` exists, and the client's timeout — not the device's — is usually the one you hit |
| A 201k-token context made each turn take five minutes and then time out | Result caps per tool; `contextBudget` for deployments that need it |
| Low temperature makes a model re-emit its highest-probability continuation | Samplers are the deployment's, and a looping model needs repetition controls (DRY, frequency penalty) rather than a colder temperature |
| One run reported the same concern 33 times, and another eight times on one file | Findings are a list the agent can see and edit; markers dedupe across runs |
| Of 51 scored runs with zero findings, 15 had made one to eleven tool calls and read as clean; 36 had made none | A review ends by calling `finish_review`; the harness records **reported / clean / stalled** and only stalled fails |
| A run that hit `server is shutting down` was scored as a model that found nothing | A run with no assistant message is `skipped`, excluded from the table |
| Two sweeps against different endpoints killed each other: one global lock, one global container prune | Lock and container label are per endpoint |
| A model that was not loaded answered `500 server is shutting down` and scored as a run that found nothing | The deployment names its backend in config and the action makes it ready; load time is recorded apart from review time |

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | An **agent over the whole pull request** with tools, not a prompt per file | A pipeline cannot follow a lead, and following a lead is the value |
| D2 | Findings arrive through a **tool during the run** | Structured by construction, and it lands while the agent still has context to correct itself |
| D3 | `report_finding` **creates or replaces by name**; `list_findings` reads the list | Five tools were four too many: across nine runs `update_finding` and `withdraw_finding` were never called, and naming is how a model revises without a second tool |
| D4 | **Line + optional range**, clamped into the diff when it falls outside | A comment can only land on a line the diff contains, and a number taken from a tool beats text that has to be matched |
| D5 | **Confidence 0–10 with bands**, and a floor the poster enforces | Severity alone was unstable: one unchanged defect came back high, medium and low. A number with a rubric can be compared to a threshold |
| D6 | One review, `COMMENT`, with all its comments; re-runs skip what a marker says is already posted | One call for N threads, and `COMMENT` cannot approve or block |
| D7 | Advisory (`continue-on-error`), in **its own workflow** | A model's opinion must not stop a merge, and CI's `cancel-in-progress` would kill a long review with the run |
| D8 | The agent runs in **bubblewrap**; a missing sandbox fails the job | A boundary the OS enforces, not one a prompt describes |
| D9 | The endpoint key lives in a **loopback proxy**, never in the child | Anything in the agent's environment is readable by anything it runs |
| D10 | The poster reads the diff and the floors from a **frozen copy resolved against the base ref** | `.git` lives in the tree the agent may write; a policy read from the working tree is a policy the pull request wrote |
| D11 | **Opt-in is a config file**; no file, no review | Legible in a diff, next to the decision being reviewed |
| D12 | Rules are restored from the **base ref** | A pull request must not rewrite what judges it |
| D13 | **Four bounds**: turns, wall clock, context tokens, client patience | Each exists because a measured run escaped the others |
| D14 | The bound that ends a run is **enforced**, not requested | A wrap-up nudge fired at turn 60 and the run continued to 120 |
| D15 | Output is **posted through a sanitiser**: no raw HTML, images, mentions or forged markers, and caps on length | Markdown is not inert, and a dropped finding is still model output |
| D16 | **Defaults describe a reviewer; deployments describe hardware** | A hardware-tuned default silently shortens every other deployment |
| D17 | A rule change in the diff is **acknowledged, not filed**: one line on what the rule now requires, no severity; a finding only when it contradicts another rule, grants an exemption the repository forbids, cannot fire, or contradicts its own frontmatter. The acknowledgement goes to the run log (clipped at 400 characters) and the transcript — nowhere else; the findings pipeline has no severity-free channel | Rules are restored from the base ref (D12), so the diff is the only place the reviewer sees the change that governs every future review — but a clean rule-only PR must not manufacture a defect to justify having read it |
| D18 | A review **ends by calling `finish_review`**; the harness names the outcome `reported`, `clean` or `stalled` | A zero without a reason is read as a clean pass, so a delivery failure and a capability result were the same row |
| D19 | Findings the diff cannot carry are reported in the **review summary** | GitHub carries an inline comment only on a line in the diff; the summary is the only channel that can name any file |
| D20 | The deployment names the **kind** of backend in config; the host is its `base-url` | A configuration file is written by the pull request under review. A host in it would point the loader at a server the branch chose, with the endpoint key attached |
| D21 | A loader that finds the box down **skips**; one that is refused **fails** | The two need different answers, and a regex over an error message got both wrong |
| D22 | The eval **writes config, runs the container, records the row** — nothing else | No locking (the caller owns it), no model loading (the action's loader does it from the config), no scoring. Findings are read against the defects and the verdict is written beside the row |


Model measurements and the sampler rows that came from them: [`model-testing.md`](model-testing.md).

## What is not solved

| | |
|---|---|
| The model can be convinced | These decisions bound what a convinced model can *do*, not whether it can be convinced |
| Comments are not context | The agent cannot see what earlier runs already said, so it re-derives findings the poster then suppresses, and the summary reads as a clean run |
| The prompt is one repository's | Sections should be overridable per repository while the facts — diff, files, tools — stay the harness's |
| Repetition is contained, not understood | A loop is now survivable (bounds, dedupe) and less likely (samplers), not impossible |

## Shape

```
action.yml                opt-in → configured → sandbox → review → render → post → artifacts
src/review.mjs            the review workflow: gates, diff, frozen policy, steps below, report
src/post.mjs              the posting workflow: frozen policy, findings, identity, one review, the anchor
src/steps/sandbox.mjs     bwrap availability and argv
src/steps/proxy.mjs       the loopback proxy holding the endpoint key
src/steps/loader.mjs      make the configured backend ready: none | tiiny | llama-swap
src/steps/agent-dir.mjs   the per-job client directory
src/steps/agent-run.mjs   spawn, the event watcher, signal handling
src/lib/posting.mjs       what is postable: floors, anchoring, sanitising, markers, the anchor body
src/lib/config.mjs        .ai-review.json: defaults, validation, globs
src/lib/prompt.mjs        prompt assembly — the facts and the policy
src/lib/rules.mjs         rule files, restored from the base ref
src/lib/diff.mjs          diff → per-file line maps; quote → line
src/lib/coverage.mjs      tool stream → the turn count
src/lib/outcome.mjs       event stream + findings → reported / clean / stalled
src/lib/triage.mjs        risk hints: which changed files deserve attention first
src/lib/trace.mjs         event stream → the run's trace, written as it arrives
src/lib/transcript.mjs    event stream → a readable transcript
src/lib/url.mjs           endpoint normalisation (the /v1 that is always missing)
src/render-transcript.mjs the always-run step that renders a checkable transcript
src/extensions/           report/list findings, finish, the budget, per-tool result caps
tools/proxy.mjs           dev only: logs what the client puts on the wire
tools/sweep.mjs           the sweep: fixture, settings matrix, container run, one row per run
tools/eval/metrics.mjs    event stream → the numbers on a row (no scoring: the report is read)
tools/report.mjs          a sweep as JSON: planted defects + everything filed
tools/tokrate.mjs         the server's own prefill and decode rates, and what they cost
tools/leak-audit.mjs      dev only: what a public copy would leak
```

## Test affordances

The seams are **function arguments**, not environment variables. `run(options)` takes a stand-in client or a dry stop, and
the CLI passes nothing — so nothing in the environment can change what the action enforces. A flag that can switch the
sandbox off is a flag that eventually gets set, and that failure is silent.

| seam | what it opens | used by |
|---|---|---|
| `run({ dry: true })` | steps up to the model call, then stops | the wiring test |
| `run({ sandbox: false, clientArgv })` | a stand-in client instead of `pi` in `bwrap` | the end-to-end test |
| `AI_REVIEW_SETTINGS_JSON` | merges over `modelSettings`, before validation | the tuning harness only |

The settings override is the only environment variable, and it is the only one that cannot weaken anything: it changes
samplers, it is validated like the config file, and it cannot reach the sandbox, the client, or the poster.

The harness (`tools/sweep.mjs`) runs in a container with bubblewrap, so a sweep tests the sandboxed path rather than a
bypass: `npm run eval -- --repo ../YourRepo --settings tools/eval/samplers.json --runs 2`.

## Verification

| Check | Result |
|---|---|
| A review runs inside the sandbox, end to end | **Proven** — turns, tool calls, findings reported from inside `bwrap`, posted inline, exited on its own |
| The endpoint key is not in the child | **Proven by construction** — the child's environment is a whitelist holding a per-run proxy token |
| A finished review exits | **Proven** — an `http` server once held the event loop open, leaving completed reviews to be cancelled |
| Quoted anchoring, CRLF and multi-line quotes | **Proven in tests**, and on every posted comment |
| Finding tools dedupe | **Proven** — 15 reports became 7 findings; 33 report/withdraw cycles became 2/1 |
| Line anchoring and clamping | **Proven in tests** — a line posts where it points, a base-branch line clamps to the nearest line in the diff |
| A finding outside the diff is delivered | **Proven in tests and in the review body** — filed as `Outside the change` with path and body |
| A stall is not a clean review | **Proven in tests** — reading and stopping fails the run; a clean finish passes it |
| Confidence gates posting | **Proven in tests**; live distribution not yet characterised |
| The wrap-up is enforced | **Proven** — the nudge alone was ignored for sixty more turns |
| The coverage gate names changed files the agent never opened | **Proven** — in tests, and in every run summary |
