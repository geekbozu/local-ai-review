# Design

An agent with tools, bounded by things it cannot argue with, posting through a second process that holds the credential.

## Components

```
service (poller)          lists pull requests, keeps the ledger, owns the keys
  └ worker                clone, stage, fence, run, post — one pull request at a time
      └ review            the agent's parent: prompt, frozen policy, key proxy, sandbox, outcome
          └ the agent     a pull request's code, read and executed
      └ post              findings → inline comments and one summary comment
```

The review is one process either side of the agent. Everything the agent can reach is decided before it starts; everything
it says is judged after it stops.

| path | what it is |
|---|---|
| `src/service/` | poller, ledger, worker, settings, admin API and page, sessions |
| `src/review.mjs` | the review: gates, diff, frozen policy, prompt, fence, outcome |
| `src/post.mjs` | the poster: frozen policy, findings, identity, one review, the anchor comment |
| `src/steps/plan.mjs` | what will run: the tool list, the launcher, and the fence — decided as a value |
| `src/steps/fence.mjs` | the two sandboxes: `runsc` bundle or bubblewrap argv |
| `src/steps/relay.mjs` | inside the sandbox: the loopback relay to the model socket |
| `src/steps/proxy.mjs` | the key proxy: holds the endpoint key, accepts one per-run token |
| `src/steps/loader.mjs` | make the configured backend ready: `none`, `tiiny`, `llama-swap` |
| `src/lib/posting.mjs` | what is postable: floors, anchoring, sanitising, markers |
| `src/lib/config.mjs` | `.ai-review.json`: defaults, validation, globs |
| `src/lib/prompt.mjs` | prompt assembly — the facts and the policy |
| `src/lib/outcome.mjs` | event stream + findings → `reported` / `clean` / `stalled` |
| `src/lib/diff.mjs` | diff → per-file line maps |
| `src/lib/transcript.mjs`, `src/lib/trace.mjs` | event stream → a transcript and a trace |
| `src/extensions/` | the finding tools, the completion tool, the budget |
| `src/lib/events.mjs` | the one decoder for pi's event stream |
| `tools/` | the eval and sweep harness behind `model-testing.md` |

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | An **agent over the whole pull request**, not a prompt per file | A pipeline cannot follow a lead, and following a lead is the value |
| D2 | Findings arrive through a **tool during the run** | Structured by construction, and filed while the agent still has context to correct itself |
| D3 | `report_finding` **creates or replaces by name**; `list_findings` reads the list | Naming is how a model revises without a second tool; a five-tool surface was never used |
| D4 | **Line + optional range**, clamped into the diff | A comment can only land on a line the diff contains; a number taken from a tool beats text to be matched |
| D5 | **Confidence 0–10 with bands**, and a floor the poster enforces | Severity alone is unstable between runs; a number with a rubric can be compared to a threshold |
| D6 | One review, `COMMENT`, with all its comments; a re-run skips what a marker says is posted | One call for N threads, and `COMMENT` can neither approve nor block |
| D8 | The agent runs behind a sandbox — `runsc`, or bubblewrap — and a missing one fails the run | A boundary the OS enforces, not one a prompt describes |
| D9 | The endpoint key lives in a **proxy the agent cannot read**, never in the child | Anything in the agent's environment is readable by anything it runs |
| D10 | The poster reads the diff and the floors from a **frozen copy resolved against the base ref** | `.git` lives in the tree the agent may write; a policy read from the working tree is a policy the pull request wrote |
| D7 | **Opt-in is a config file**; no file, no review | Legible in a diff, next to the decision being reviewed |
| D12 | **Four bounds**: turns, wall clock, context tokens, client patience | Each exists because a run escaped the others |
| D13 | The bound that ends a run is **enforced**, not requested | A reminder can be answered and ignored; a terminal tool call ends the run |
| D14 | Output is posted through a **sanitiser**: no raw HTML, images, mentions or forged markers, and caps on length | Markdown is not inert, and a dropped finding is still model output |
| D15 | **Defaults describe a reviewer; deployments describe hardware** | A hardware-tuned default silently shortens every other deployment |
| D16 | A review **ends by calling `finish_review`**; the outcome is `reported`, `clean` or `stalled` | A zero without a reason reads as a clean pass, so a delivery failure and a capability result looked the same |
| D17 | Findings the diff cannot carry are reported in the **review summary** | GitHub carries an inline comment only on a line in the diff |
| D18 | The deployment names the **kind** of backend; the address is its `baseUrl` | A repository's config arrives with the pull request; an address in it would point the loader at a server the branch chose |
| D19 | A loader that finds the box down **skips**; one that is refused **fails** | The two need different answers |
| D20 | The agent's world is chosen by the **deployment**, never the repository | A pull request must not choose what contains it |
| D21 | With `agentNetwork: "socket"` the agent has **no interface** and one unix socket | It removes the admin API as a reachable surface instead of guarding it, and one file is a smaller grant than one port |
| D22 | The agent is told **when it has no network** | Otherwise the first thing it does is file the sandbox as nine defects |
| D23 | **No reading guard.** Nothing steers the agent for re-reading a file or repeating a command | A repeated call is not evidence of spinning: the run that re-reads is usually the run working something out, and the costs that matter are already bounded by turns, wall clock and context budget |
| D24 | **Files are read whole**, and re-read whenever a suspicion needs it | A hunk read in isolation is a hunk whose caller is unseen, and the defect is usually one line outside it |

## What is not solved

| | |
|---|---|
| The model can be convinced | These decisions bound what a convinced model can *do*, not whether it can be convinced |
| The prompt is one repository's | Sections should be overridable per repository while the facts — diff, files, tools — stay the harness's |
| Repetition is contained, not understood | A loop is survivable, and less likely with the right samplers, not impossible |
| A locked sandbox cannot install anything | [Deferred](deferred.md) has the trade and the shape of a fix |

## Test affordances

The seams are **function arguments**, not environment variables. `run(options)` takes a stand-in client or a dry stop, and
the CLI passes nothing — so nothing in the environment can change what the run enforces. A flag that can switch the
sandbox off is a flag that eventually gets set, and that failure is silent.

| seam | what it opens |
|---|---|
| `run({ dry: true })` | every step up to the model call, then stop |
| `run({ sandbox: false, clientArgv })` | a stand-in client instead of `pi` in the fence |

Nothing in the environment changes what a review enforces. The two seams above are arguments, so a deployment, a repository, or
a stale variable cannot reach them.
