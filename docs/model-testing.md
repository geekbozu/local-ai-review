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

## Results

`vending-supabase`, six defects, three runs per row, each model at its own card's samplers. `mt` = `maxTokens`.

| model | endpoint | mode · samplers | limits | found | wall |
|---|---|---|---|---|---|
| **Qwen4-35B-A3B-IQ2** | llama-swap | thinking · 1.0 / 0.95 / 20 / pres 0 | ctx 64k · mt 64k | 5 · 5 · 6 | 116 s |
| **Qwen3.6-35B-Turbo** | tiiny | thinking · 0.6 / 0.95 / 20 / pres 0 | ctx 64k · mt 32k | 6 · 5 · 2 | 286 s |
| Qwen4-35B-A3B-IQ2 | llama-swap | non-thinking · 0.7 / 0.80 / 20 / pres 1.5 | ctx 64k · mt 32k | 6 · 4 · 5 | 115 s |
| Qwen3-Coder-Next | tiiny | non-thinking · 1.0 / 0.95 / 40 / pres 0 | ctx 64k · mt 32k | 5 · 5 · 5 | 255 s |
| gemma-4-31B-it | tiiny | thinking · 0.6 / 0.95 / 20 / pres 0 | ctx 64k · mt 16k | 5 · 5 · 3 | 536 s |

Per defect over the 15 runs: `unescaped-markup` 15, `stale-timeout-comment` 15, `pull-request-target` 14,
`strict-single-read` 12, `missing-await` 12, **`readme-drift` 4**. Five defects are solved by every model worth keeping;
the README is the only one that separates them, and it separates them on judgement, not ability: models mention the
drift inside the `stock.ts` comment instead of filing it.

### What to run

- **Qwen4-35B-A3B-IQ2 in thinking mode**: five, five and six of six, every comment factually right, ~2 minutes.
- **Qwen3.6-35B-Turbo in thinking mode**: six of six once, five, then two — with one comment that inverts the severity
  of the `pull_request_target` risk. Fast, and uneven.
- **Not recommended:** Qwen3-Coder-Next posts three comments on one line every run; gemma-31B is accurate but files
  five comments in nine minutes.

### Settings that changed

- **Thinking on vs off, same model, same endpoint**: Qwen3.6 filed both `stock.ts` defects in two of three thinking
  runs and one of three with thinking off, at no wall-time cost on that box. Qwen4's coverage was the same either way
  with better depth when thinking. The cards specify different samplers per mode and both were being mixed.
- **Card samplers vs a neighbour's row**: Coder-Next at `top_k` 40 filed 15 times in 255 s; at a copied `top_k` 20 it
  filed 24 times in 380 s. Qwen3.6 was measured on its *instruct* row while running thinking mode.

### Cost

Measured from the server's own `timings` on an idle box, at 45 W and $0.25/kWh.

| model | decode | prefill | $/1M output | $/1M input |
|---|---|---|---|---|
| Qwen3.6-35B-A3B | 34.2 tok/s | 684 tok/s | $0.091 | $0.0046 |
| Qwen3.8-27B-heretic-ara-Turbo | 30.7 tok/s | 394 tok/s | $0.102 | $0.0079 |

A review is ~125k tokens, ~93% of it prefill, and the prompt cache serves most of that: electricity is dominated by
context size, not by what the model writes — the opposite of API pricing.

## Measuring

```bash
npm run eval -- --fixture vending-supabase --settings tools/eval/settings/qwen36-thinking.json --runs 3 --loader tiiny --out out/sweep.jsonl
node tools/report.mjs --out out/sweep.jsonl --write
```

- A **fixture** holds `base/`, `head/` and `expect.json`; the harness commits both sides so every run sees the same diff, and scores rows against the planted defects by name.
- A **combo** is a whole `.ai-review.json`. `"deviceDefaults": true` fills the sampler block from the device's live `/props`.
- `--loader tiiny|llama-swap|none` goes into the row's `.ai-review.json`; the action's loader makes the backend ready, so a row records which backend produced it. `none` assumes the endpoint already serves the model.
- The sweep prints a line per row and nothing else. `tools/report.mjs` prints the planted defects beside every filed finding as JSON; the verdict is a reader's, not a matcher's.
- Rows append with a `sweep` id, their `work` dir, the `prompt` hash and the `limits`, so a sweep can be re-scored from disk instead of re-run.
- One sweep at a time (lock file); orphaned containers are pruned before each sweep.

To see what the client sends, run the proxy:

```bash
UPSTREAM=http://<device>:<model port> HOST=0.0.0.0 PROXY_LOG=out/requests.jsonl node tools/proxy.mjs 8788
```
