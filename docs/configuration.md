# Configuration

Three files and a few environment variables. A repository's `.ai-review.json` arrives with the pull request; the
deployment's `service.json` and environment do not, and they win wherever the two can disagree.

## Repository: `.ai-review.json`

The file is the opt-in: no file, no review. It is read from the **base commit**, not the working tree, so a pull request
cannot change the floors it is judged by.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` opts out while keeping the file. A repository with no file is only reviewed when the deployment says to |
| `ignore` | `[]` | Paths the review will not comment on |
| `instructions` | `[]` | Lines appended to the prompt verbatim |
| `riskHints` | `[]` | Regexes that order attention; they do not scale effort |
| `severityFloor` | `"low"` | Nothing below this is posted inline |
| `confidenceFloor` | `7` | The agent's 0–10 certainty; below it a finding is listed in the anchor comment, not posted inline |
| `maxTurns` | `60` | Advisory turn cap; two reminders, then the wall clock is the bound |
| `contextBudget` | `0` (off) | Wrap up past this many tokens of context |
| `providerTimeoutMs` | `300000` | How long the client waits for the model to say anything; `0` for no limit |
| `timeBudgetMinutes` | `0` (off) | Wall clock for one review |
| `model` | — | Model id, as `backend/model`; the deployment's model is the fallback |
| `thinking` | `"high"` | `off` / `minimal` / `low` / `medium` / `high` / `xhigh` |
| `modelSettings` | see below | Everything the model call needs |

`modelSettings` defaults: `contextWindow 262144`, `maxTokens 0` (the whole window), `temperature null` (send no samplers at
all, for a server that samples by phase), `topP 0.95`, `topK 20`, `minP 0`, `presencePenalty 0`, `frequencyPenalty 0`,
`repeatPenalty 1`, `dryMultiplier 0`, `dryAllowedLength 0`, `reasoning true`, `thinkingFormat "openai"`,
`chatTemplateKwargs {preserve_thinking: false}` — the model's reasoning is not carried between turns, so a finding is filed when it is
confirmed rather than re-derived every turn.

`frequencyPenalty` and `dry*` are sent only when non-zero: a server that does not know a field may reject the whole
request. They exist because some models loop, and a looping model needs them set while its card will not say so.

A repository cannot choose its fence, its backend address, or anything else that would let a pull request weaken what
contains it. Those are the deployment's.

## Deployment: `service.json`

Read on every poll, so edits land without a restart. Written atomically by the admin API, never by hand while the service
is running.

| Key | Default | Meaning |
|---|---|---|
| `repos` | `[]` | `owner/name` of every repository to watch |
| `pollSeconds` | `120` | How often to list |
| `maxAgeMinutes` | `720` | A pull request older than this is dropped rather than reviewed late |
| `app` | `{"id":null,"keyFile":"/data/app.pem"}` | The GitHub App's numeric id and its private key |
| `owners` | **required** | The accounts whose installations this service serves. GitHub has no per-App install allowlist, so this is required rather than defaulted |
| `allowAnyInstallation` | `false` | Serve every installation, including strangers who install the App. Must be set in those words |
| `trust.sameRepo` | `true` | Skip pull requests from forks |
| `trust.authors` | `[]` | Limit reviews to these logins; empty reviews everyone |
| `backends` | `{}` | Where models live, see below |
| `defaultBackend` | `null` | Answers for a bare model name |
| `model` | `null` | The model this deployment reviews with |
| `boundary` | `"gvisor"` | `gvisor` or `bwrap` — what holds the agent. There is no unfenced value; that is a test seam |
| `agentNetwork` | `"socket"` | `socket` (no interface, one unix socket out) or `full` (this container's network) |
| `runscPath` | `"runsc"` | Where the runsc binary is, usually a host mount |
| `dryRun` | `false` | Review, record `dry`, post nothing |
| `reviewTimeoutMinutes` | `120` | The hard bound on one review |
| `timeBudgetMinutes` | `0` (off) | The agent's own wrap-up budget; the hard bound above still applies |
| `sessions.days` / `.max` | `30` / `100` | Retention for the stored traces |
| *(state directory)* | — | Not a key and not an environment variable: the state is `/data`, the volume. no environment variable and no flag can move it |
| `admin.port` | `null` | The admin page and API; needs `AI_REVIEW_ADMIN_TOKEN` |

### `backends`

A backend owns its address and its key, so neither a repository nor the deployment repeats them, and a model name carries
the backend in front of it:

```json
{
  "backends": {
    "swap":  { "type": "llama-swap", "baseUrl": "https://swap.example.internal/v1", "key": "..." },
    "tiiny": { "type": "tiiny", "baseUrl": "http://tiiny.example.internal:8080/v1" }
  },
  "defaultBackend": "swap",
  "model": "swap/smalltide-qwen4"
}
```

`type` is the loader this deployment runs: `llama-swap`, `tiiny`, or `none` for an endpoint that is always ready.
`baseUrl` includes `/v1`. `key` is optional and is never written to a review's session, a log, or the admin API — the API
reports `hasKey` instead.

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `AI_REVIEW_ADMIN_TOKEN` | when `admin.port` is set | The bearer token for the page and API. A port without one is a startup error |

The review child receives a short whitelist and nothing else: its own `PATH` and `HOME`, the findings file, the turn and
time and context budgets, its own `TMPDIR` and agent directory, and a per-run token standing where the model key would be. The boundary is decided by the parent and reaches the
child as the fence around it, and the relay port is an argument to the relay script rather than a variable. The App key,
the backend keys, and the admin token are never in it.

## Precedence

1. **The deployment** decides the fence, the backend addresses, the admin surface, and the model when a repository does
   not name one.
2. **The repository** decides its own floors, instructions, sampling and limits — read from the base commit, so a
   pull request cannot raise its own severity floor or lower its own confidence gate.
3. **Defaults** describe a reviewer, not your hardware. A device that needs minutes per turn sets `providerTimeoutMs` and
   `contextBudget`; a looping model sets `temperature`, `presencePenalty`, `frequencyPenalty` and `dryMultiplier`; a model
   that writes essays sets `maxTokens`. Those numbers belong in the repository's config, not in this repository.
