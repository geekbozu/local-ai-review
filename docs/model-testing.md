# Model testing

Produced by `tools/sweep.mjs` against a pinned fixture. Commands at the bottom.

## Fixtures

Two, same six defects, no shared vocabulary:

| fixture | stack | defects |
|---|---|---|
| `vending-supabase` | supabase-js, service-role key | strict single-row read where a tolerant one was used · query builder never awaited · request input into markup unescaped · `pull_request_target` with secrets and a head checkout · comment saying "twenty minutes" above a timeout of 90 · README the change falsified without touching it |
| `vending` | plain TypeScript | the same six |

Numbers are only comparable within one fixture, prompt and preset.

## Method

- Each row is a whole `.ai-review.json`; the harness writes it into the fixture and runs the action in the container, so the sandboxed path is what is measured.
- `tokPerSec` is aggregate throughput — `outputTokens / wall`, prefill and tool time included — not a decode rate.
- `found` = the six planted defects a run reported, judged by reading each comment and its line. `beyond` = findings that answer none of them. There is no matcher: a token list scored `missing await` differently from a backticked variant and read 1 of 6 on a run whose five comments were all correct.
- Rows recorded before the harness stopped writing into the work tree were measured on a tree that also held the previous run's transcript and findings. A model that read it could see a review of the same diff — one said "already reviewed by someone else" and stopped — so a pre-fix row that looks unusually good is a row to re-measure, not a result.
- `contextBudget` is **64k for every row**, and `maxTokens` is named on every row: a row measured at a different budget is not comparable.
- Two to five runs per row. Identical settings span one to two defects, so a single run cannot rank two models.
- Wall time compares only within one endpoint. A 4060 Ti at IQ2 and an NPU at higher precision are not the same machine.
- Every score on quantised local inference is a floor for that model, not a verdict.
- A frontier model (GLM-5.3) reviews each fixture as an oracle check: `vending-supabase` 5 of 5, `vending` 5 of 6, no fabrications. A fixture the oracle cannot answer is a broken test, not a bad model.

## Engines

A row names the model **and** the engine that ran it. They are not interchangeable: the same weights at a different
quantisation are a different measurement, and the sampler defaults differ.

| engine | weights | what it is |
|---|---|---|
| **SmallTide** | native NVFP4, no GGUF re-quantisation | Rust inference engine for `Qwen4-35B-A3B-NVFP4` (35B total / 3B active, text+vision, 1M context) and `Inkling-2-Mini` (30B / 3.8B active). Adaptive expert loading onto a 16 GB card, DFlash 2 speculative decoding, OpenAI-compatible `/v1`. [raspy135/SmallTide](https://github.com/raspy135/SmallTide) |
| **llama.cpp** | GGUF, `iq2` / `iq4` | quantised weights through llama-server's OpenAI API |

Both are fronted by llama-swap, so the action sees one OpenAI endpoint either way. What differs is the weights and the
sampling.

**SmallTide samples by phase, and only when the request omits samplers**: `temperature=0.9` inside `<think>` to keep
reasoning loop-free, `0.6` after it, `top_p=0.95`, `top_k=20`. Sending a temperature suppresses that — so a SmallTide row
sends none, and a row that sends one is measuring something the deployment does not run.

## Results

`vending-supabase`, six defects, three runs per arm. Judged by reading every comment against the defects; `filed` counts
what reached the model's list, which is not what a reader sees when a model restates itself.

| model · engine | mode · samplers | limits | found | filed | out tokens | wall |
|---|---|---|---|---|---|---|
| **Qwen4-35B-A3B-NVFP4 · SmallTide** | server phase-aware · none sent | ctx 64k · mt 64k | **6 · 6 · 6** | 6 · 6 · 6 | **1.5–1.7k** | 107–108 s warm |
| Qwen4-35B-A3B-IQ2 · llama.cpp | thinking · 1.0 / 0.95 / 20 / pres 0 | ctx 64k · mt 64k | 6 · 6 · 5 | 7 · 6 · 5 | 1.8–3.1k | 108–196 s |
| **Inkling-2-Mini · SmallTide** | server phase-aware · none sent | ctx 64k · mt 64k | **5 · 5 · 5** | 5 · 6 · 6 | **5.3–6.8k** | 191–260 s |
| Qwen3.6-35B-Turbo · tiiny (NPU) | thinking · 0.6 / 0.95 / 20 / pres 0 | ctx 64k · mt 32k | 5 · 5 · 4 | 5 · 5 · 4 | — | 177–317 s |
| Qwen3-Coder-Next · tiiny (NPU) | non-thinking · 1.0 / 0.95 / 40 / pres 0 | ctx 64k · mt 32k | 6 · 6 · 6 | 9 · 8 · 7 | — | 276–347 s |
| gemma-4-31B-it · tiiny (NPU) | thinking · 0.6 / 0.95 / 20 / pres 0 | ctx 64k · mt 16k | 5 · 5 · 5 | 5 · 13 · 13 | — | 585–729 s |

Per defect over the twelve llama.cpp and NPU runs — **a different contract**: those predate #34, which changed findings
to `path` + `line`, so their counts compare within that group and not against the SmallTide rows:
`stale-timeout-comment` 12, `pull-request-target` 11, `missing-await` 10, **`readme-drift` 6**.

Across the six SmallTide runs the split is the one that matters: **`Qwen4` finds all six in every run; `Inkling` finds
five in every run, and the miss is always `strict-single-read`** — the `.maybeSingle()` → `.single()` rename, which
changes what a missing row does behind a call site that did not change. Inkling spends 3.5× the tokens and twice the
turns to find one defect less, and in one run of three it named lines past the end of two files (`stock.ts:28` on a
12-line file), which the clamp pulls back into the diff.

### Verdicts

**Use: `Qwen4-35B-A3B-NVFP4` on SmallTide, server samplers.** Six of six in three of three runs, one filing per defect,
every comment correct, `pull-request-target` at `critical`/10 every time, at 1.5–1.7k output tokens — a third of what the
same model costs on GGUF `iq2` for the same fixture, with a variance of 13 tokens between two of the runs.

**Do not use for review: `Inkling-2-Mini` on SmallTide.** Reliable and capped at five: it never files the semantic-diff
defect, at 3.5× the token cost. Kept in the table because the failure is specific and reproducible, and because it is the
clearest evidence that coverage here is per defect class rather than per model quality.

**Fallback on the NPU box: `Qwen3.6-35B-Turbo` in thinking mode.** Fast and cheap, and the only arm that *skipped
`pull-request-target` outright* — one run in three spent 19 turns on the README and the stale comment and never filed
the one defect that matters. Its severity for that defect drifted medium → high → absent. Usable; not trustworthy as
the default.

**Do not use: `Qwen3-Coder-Next`.** It finds six of six every run and files 24 comments for 18 defects, and the
restatements move between runs — so a maintainer gets two or three comments per defect and stops reading. A review
nobody reads is worse than one that misses a defect they would have caught.

**Do not use: `gemma-4-31B-it`.** Ten minutes per review, and it will not use the naming field: two runs of three put
floating-point values in `name` (`1.2424242424242424` …), which turns create-or-replace into append — five findings
became thirteen filings. The poster's content dedupe still posts five comments, but the model spent eight turns
filing nothing. It also never filed the README.

The `name` field looks loosely specified in `src/extensions/report-finding.js` because the two models that abuse it
are discarded, not because nobody considered it: on Qwen4 and Qwen3.6 there is exactly one filing per defect.

### Cost

Measured from the server's own `timings`, at 45 W and $0.25/kWh. **Both rows are the NPU box**, not the 4060 Ti that
runs the llama-swap and SmallTide arms above — they price a different machine.

| model | decode | prefill | $/1M output | $/1M input |
|---|---|---|---|---|
| Qwen3.6-35B-A3B | 34.2 tok/s | 684 tok/s | $0.091 | $0.0046 |
| Qwen3.8-27B-heretic-ara-Turbo | 30.7 tok/s | 394 tok/s | $0.102 | $0.0079 |

A review is ~125k tokens, ~93% of it prefill, and the prompt cache serves most of that: electricity is dominated by
context size, not by what the model writes — the opposite of API pricing.

## Measuring

Per-comment judgements for each arm are in `out/bench-*.judged.json`, written by whoever read the runs. They are
untracked artifacts: the table is the record, the JSON is the working.

```bash
npm run eval -- --fixture vending-supabase --settings tools/eval/settings/qwen36-thinking.json --runs 3 --loader tiiny --out out/sweep.jsonl
node tools/report.mjs --out out/sweep.jsonl --write
```

- A **fixture** holds `base/`, `head/` and `expect.json`; the harness commits both sides so every run sees the same diff, and scores rows against the planted defects by name.
- A **combo** is a whole `.ai-review.json`; every sampler in it is the one that runs, so a row can be reproduced from its own file.
- `--loader tiiny|llama-swap|none` goes into the row's `.ai-review.json`; the action's loader makes the backend ready, so a row records which backend produced it. `none` assumes the endpoint already serves the model.
- The sweep prints a line per row and nothing else. `tools/report.mjs` prints the planted defects beside every filed finding as JSON; the verdict is a reader's, not a matcher's.
- Rows append with a `sweep` id, their `work` dir, the `prompt` hash and the `limits`, so a sweep can be re-scored from disk instead of re-run.
- One sweep at a time (lock file); orphaned containers are pruned before each sweep.

To see what the client sends, run the proxy:

```bash
UPSTREAM=http://<device>:<model port> HOST=0.0.0.0 PROXY_LOG=out/requests.jsonl node tools/proxy.mjs 8788
```
