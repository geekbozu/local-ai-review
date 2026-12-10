# local-ai-review

A GitHub Action that reviews a pull request with a language model on your own hardware, and posts what it finds as
inline comments. Advisory: it never blocks a merge.

It is an agent, not a prompt pipeline. The model gets the diff, tools, and as many turns as it needs to follow a lead —
reading a caller, checking a value, writing a benchmark — and reports findings through tools rather than prose. A
separate step posts them, so the thing that comments never holds a credential the agent could read.

## How it works

```
pull request → own workflow → checkout (fetch-depth: 0, no persisted credentials)
             → pi agent in bubblewrap, model calls via a loopback proxy
             → findings as JSONL → line anchoring → one PR review, inline comments
```

## What it needs

This action calls an **OpenAI-compatible endpoint**: `/v1/chat/completions`, with tools. Anything that speaks that is fine —
a local runtime, a llama.cpp server, a device on your desk, a hosted API.

**1. The runner has to be able to reach it.** If the model is local, that is the whole problem, because a GitHub-hosted
runner is a machine in GitHub's cloud and your model is on your network — `runs-on: ubuntu-latest` will sit there timing out
against `http://192.168.x.x/v1`. So:

- **Run a self-hosted runner on the same network.** Any Linux box that can curl the endpoint, including the model host itself
  if it runs containers. Nothing leaves your network.
- **Or put a tunnel in front of the model** (cloudflared, tailscale, a WireGuard peer) and use a hosted runner. You are
  publishing an inference endpoint, so authentication and TLS are yours to add.
- **Or serve the endpoint publicly.** A hosted runner reaches it like any other remote endpoint. The trade is the same as
  above but larger: an inference server on the internet needs its own auth, rate limiting and monitoring, and a device that
  serves one request at a time will queue the second caller.

**2. The runner needs `bubblewrap`.** The agent runs inside it, and without it the job **fails** rather than running
unsandboxed — a green run that quietly dropped its boundary is worse than a red one.

```bash
apt-get update && apt-get install -y bubblewrap
bwrap --ro-bind / / true && echo ok          # needs CAP_SYS_ADMIN or unprivileged user namespaces
```

`ripgrep` and `fd` are recommended, not required: the agent's `grep` and `find` tools use them, and their absence makes it
fall back to shell greps with no output ceiling (`apt-get install ripgrep fd-find`; Debian names the binary `fdfind`).

Nothing else outbound is needed.

## Set up

```yaml
jobs:
  ai-review:
    runs-on: [self-hosted, linux, arm64]
    timeout-minutes: 90
    continue-on-error: true                  # advisory
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: geekbozu/local-ai-review@<40-character-sha>   # pin a commit, not a tag
        with:
          base-ref: origin/${{ github.base_ref || 'main' }}
          base-url: ${{ vars.AI_REVIEW_BASE_URL }}          # e.g. http://model-box.example/v1
        env:
          AI_REVIEW_API_KEY: ${{ secrets.AI_REVIEW_API_KEY }}
```

Then add a `.ai-review.json` at the repository root. No file, no review — that is the opt-in.

## Running as a service

The action reviews the pull request it was woken for. A service watches instead: it polls the repositories you name,
reviews one pull request at a time, and remembers what it has already reviewed. Same review underneath — the same
prompt, the same sandbox, the same poster.

`boundary: "gvisor"` needs `runsc` *inside* this container, because the service is the process that invokes it. Mount the
host's binary and its sidecars rather than baking a version into the image - it has to match the kernel it runs on. Point
`runscPath` at wherever you mounted it:

```bash
  -v /usr/bin/runsc:/usr/bin/runsc:ro \
  -v /usr/bin/gvisor-bin:/usr/bin/gvisor-bin:ro \
  --security-opt seccomp=unconfined \
  --security-opt apparmor=unconfined \
```

```bash
docker run -d --restart unless-stopped --name ai-review \
  -e AI_REVIEW_ADMIN_TOKEN=<a long random string> \
  -v /srv/ai-review/data:/data \
  -p 127.0.0.1:8080:8080 \
  --pids-limit 512 --memory 8g \
  ai-review-service:<tag>
```

No Docker socket: the review is a child process and the fence is bubblewrap or runsc. `--pids-limit` and `--memory` are
there because the agent runs a pull request's code in this container - a deployment's job, not the service's.

`"boundary": "gvisor"` is the default: the service invokes `runsc` for the agent alone, with an OCI bundle whose root holds
only the workspace and the run's io - no `/data` to mask, no capability to grant, its own network. It needs `runsc` on the
host and refuses to review without it.

`"boundary": "bwrap"` is the fallback: bubblewrap inside this container, which needs `--cap-add SYS_ADMIN --cap-add
SYS_PTRACE --security-opt seccomp=unconfined --security-opt apparmor=unconfined`, because `SYS_ADMIN` is what bubblewrap
needs to build its namespaces. That is a lot of privilege on a container that runs pull request code, which is why it is not
the default.

`"boundary": "none"` runs the agent unfenced and is a development machine, nothing else.

The image runs as an unprivileged user (`10001:10000`), never as root, and the review agent is fenced by bubblewrap inside
that container - its own user namespace, its own PID namespace, `/data` masked. The volume has to belong to the user:

```bash
chown -R 10001:10000 /srv/ai-review/data
```

On Docker Desktop for Windows that ownership cannot be set on a bind mount, so a local run needs `--user 0`; that is the one
place the container is not unprivileged, and it is not a deployment.

The admin page and API need `AI_REVIEW_ADMIN_TOKEN`: the page asks for it once and keeps it in the browser. The review
container never receives it, and the agent runs as a non-root uid so it cannot read this process's environment either.

`/data` holds `service.json`, `app.pem`, the ledger, the sessions and the logs. There is no Docker socket: the review is a
child process and the fence is bubblewrap or `runsc`, both invoked directly.

`--security-opt seccomp=unconfined --security-opt apparmor=unconfined` is for `runsc`'s gofer: Docker's default profiles
block the gofer's own process and its chroot mount, and one without the other still fails. Under `boundary: "bwrap"` the
container needs `--cap-add SYS_ADMIN --cap-add SYS_PTRACE` with the same two options instead. Neither mode needs a capability
for `runsc`.

### Bring your own GitHub App

The service acts as a GitHub App, not as you, so reviews arrive as `<app>[bot]`. Create one per deployment:

**<https://github.com/settings/apps/new>**

| field | value |
|---|---|
| GitHub App name | anything unique, e.g. `ai-review-acme` |
| Homepage URL | any URL; the App is never visited |
| Identifying and authorizing users | leave blank, and do **not** tick "Request user authorization (OAuth) during installation" — the service never acts as a user |
| Post installation | leave blank, "Redirect on update" unticked |
| Webhook → **Active** | **unticked** — the service polls, so there is no inbound endpoint to secure |
| Where can this App be installed? | only on this account, unless you want it on an organisation |

**Repository permissions** — these three, nothing else:

| permission | setting | why |
|---|---|---|
| **Contents** | read-only | to fetch the pull request |
| **Pull requests** | read and write | to post the review |
| **Metadata** | read-only | required by GitHub |

Leave organisation and account permissions at no access, and subscribe to no events. "Expire user authorization tokens"
only governs user OAuth tokens, which this never mints; installation tokens are always one hour and re-minted from the
App's key, so the setting does not matter here.

Then, on the App's page:

1. Note the **App ID** at the top — that is `app.id` in `service.json`.
2. **Private keys → Generate a private key**. Rename it `app.pem`, put it in `/data`, and `chmod 600` it. The poller
   reads it; the review process never sees it.
3. **Install App** → choose the account → pick the repositories → Install.

`service.json`:

```json
{
  "repos": ["owner/name"],
  "app": { "id": 1234567, "keyFile": "/data/app.pem" },
  "owners": ["your-login", "your-org"],
  "trust": { "sameRepo": true, "authors": [] },
  "backends": {
    "swap":  { "type": "llama-swap", "baseUrl": "https://swap.example.internal/v1", "key": "..." },
    "tiiny": { "type": "tiiny", "baseUrl": "http://tiiny.example.internal:8080/v1" }
  },
  "defaultBackend": "swap",
  "model": "swap/smalltide-qwen4",
  "boundary": "gvisor",
  "dryRun": false,
  "timeBudgetMinutes": 20,
  "admin": { "port": 8080 }
}
```

- `backends`: where models live. A backend owns its address and its key, so neither the repository nor the deployment
  repeats them; `type` is the loader this deployment runs — `llama-swap`, `tiiny` or `none`.
- `defaultBackend` and `model`: the model to review with, as `backend/model` or a bare name that means the default
  backend. A repository can name its own model in `.ai-review.json`, and there is no address to go with it.
- **Rules** are read from the pull request's own checkout, so a pull request can write rules that steer its own review. Known
  and deliberate - see `docs/deferred.md`; a rules plugin that loads them from outside the tree is the fix.
- `admin.port`: the management API and page. A port needs **`AI_REVIEW_ADMIN_TOKEN`** in the environment: the network in
  front of this is the right place for network-level policy, but the agent runs inside this container and shares loopback
  with the admin server, so the port needs a token as well.
- `owners` is the installations this service will serve. GitHub has no per-App install allowlist, so an App that can be
  installed anywhere will be installed by strangers; with `owners` set, a repository outside it is refused before a token
  is minted. Empty means any installation.
- `trust.sameRepo` skips pull requests from forks; `trust.authors` limits reviews to named logins. Both empty reviews
  everything.
- `sandbox`: what holds the agent in, inside this container. `bwrap` (the default) puts bubblewrap around it; `none` runs
  it unfenced on a machine you trust; `container` means this container itself runs under gVisor
  (`docker run --runtime=runsc`) and nothing inner is needed. The deployment states what it provides; a repository can ask
  for a stricter boundary, never a looser one.
- `dryRun: true` reviews and posts nothing: the findings and the container log land in `/data/logs`, and the ledger
  records `dry`, so the same commit is still reviewed for real later. Useful when a bot review on every push is noise.
- `timeBudgetMinutes`: a wall-clock bound on one review. The turn cap alone allows ninety minutes, and a slow model
  spends 60-90 s a turn on this repository, so the turn cap is not a time bound. `0` uses the action’s default.
- `admin`: the management page at `/` and its API — `GET /health`, `GET /state`, `GET /config`, `PUT /repos`,
  `PATCH /config`, and `POST /review {"repo":"owner/name","pr":12}` to force one review through
  the same path a poll uses. A token is required whenever a port is set — a container has no useful loopback.

Test a tick without waiting for a pull request:

```bash
docker run --rm -v /srv/ai-review/data:/data \
  --entrypoint node ai-review-service:local /app/src/service/main.mjs --once
```

## `.ai-review.json`

Everything is optional; the defaults are the tool's opinion about a reviewer, not about your hardware.

| Key | Default | Meaning |
|---|---|---|
| `rules` | `["AGENTS.md", ".pi/rules/**/*.md"]` | Rule files, restored from the **base ref** so a pull request cannot rewrite what judges it |
| `ignore` | `[]` | Paths the review will not comment on |
| `instructions` | `[]` | Lines appended to the prompt verbatim |
| `riskHints` | `[]` | Regexes that order attention; they do not scale effort |
| `severityFloor` | `"low"` | Nothing below this is posted inline |
| `confidenceFloor` | `7` | The agent's own 0–10 certainty; below this a finding is folded, not posted |
| `maxTurns` | `60` | Runaway stop |
| `contextBudget` | `0` (off) | Wrap up past this many tokens of context |
| `providerTimeoutMs` | `300000` | How long the client waits for the model to say anything; `0` for no limit |
| `timeBudgetMinutes` | `0` (off) | Wall clock |
| `resultChars` | `64000` | Cap on one `read` result; `bash` is capped at 16000 in the extension |
| `model` | — | Model id; the action input is the fallback |
| `thinking` | `"low"` | `off` / `minimal` / `low` / `medium` / `high` |
| `modelSettings` | see below | Everything the model call needs |

`modelSettings` defaults: `contextWindow 262144`, `maxTokens 65536`, `temperature 0.6`, `topP 0.95`, `topK 20`,
`minP 0`, `presencePenalty 0`, `frequencyPenalty 0`, `dryMultiplier 0`, `dryAllowedLength 0`, `repeatPenalty 1`,
`reasoning true`, `thinkingFormat "openai"`.

`frequencyPenalty` and `dry*` are sent only when non-zero, because a server that does not know a field may reject the
request. They exist because some models loop; a looping model needs them set, and the model card will not say so.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `base-url` | — | OpenAI-compatible endpoint, **including `/v1`** (added if missing) |
| `model` | — | Optional when `.ai-review.json` names one |
| `base-ref` | `origin/main` | Ref to diff against |
| `api-key-env` | `AI_REVIEW_API_KEY` | Name of the variable holding the key; the value is never written to disk |
| `max-tokens` | — | Optional output ceiling per turn; the config's `maxTokens` applies when unset |
| `time-budget-minutes` | `0` | Wall-clock backstop, `0` for off |
| `upload-events` | `false` | Upload the raw event stream. It records tool results — file contents — so it belongs off in a public repository |
| `pr-number` | event's | The PR to post to on a manual run |
| `post` | `true` | `false` reviews without commenting |

## Defaults and deployments

A default here assumes a system that serves its own context at speed. Numbers that describe *your* hardware belong in
your `.ai-review.json`, not in this repository:

- a device that needs minutes to read a large prompt sets `providerTimeoutMs` and `contextBudget`;
- a model that loops sets `temperature`, `presencePenalty`, `frequencyPenalty` and `dryMultiplier`;
- a model that writes essays sets `maxTokens`.

The defaults are the reviewer's own bounds: turn count, severity floor, confidence floor.

## What the artifact holds

`ai-review-run`: findings, the prompt, and a readable transcript. `ai-review-events`,
as a separate artifact, holds the raw event stream and is **off** unless `upload-events` is `true`: tool results are
file contents, and artifacts are as visible as the repository.

## Versioning

**Pin a commit**, not a tag. A tag can move, and a self-hosted runner caches the action under its ref, so a moved tag
arrives at a time nobody chose.

Releases are `MAJOR.MINOR.PATCH`. **0.1.0** is the current one: the action is usable and documented, and still young enough
that a breaking change is plausible.

## More

- [`docs/design.md`](docs/design.md) — the measurements behind these choices
- [`docs/security.md`](docs/security.md) — what the sandbox enforces, and what it does not
- [`docs/model-testing.md`](docs/model-testing.md) — what was tried on real hardware, what settings each model needed, and what did not work
- [`docs/reference/tiiny.md`](docs/reference/tiiny.md) — the model device this was built against: loading models, reading
  its real settings, and the traps
- `tools/eval/` — the harness and fixtures behind every number in `docs/model-testing.md`: `npm run eval -- --fixture vending-supabase --settings tools/eval/settings/qwen36-standard.json --runs 3`
