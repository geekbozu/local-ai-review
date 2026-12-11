# local-ai-review

Reviews pull requests with a language model running on your own hardware, and posts what it finds as inline comments.
Advisory: it never blocks a merge.

It is an agent, not a prompt pipeline. The model gets the diff, tools, and as many turns as it needs to follow a lead —
reading a caller, checking a value, writing a benchmark — and files findings through tools rather than prose. A separate
step posts them, so the process that comments never holds a credential the agent can read.

```
pull request → checkout → the agent, in a sandbox → findings as JSONL → one PR review, inline comments
```

## What it needs

**An OpenAI-compatible endpoint**: `/v1/chat/completions` with tool calling. Anything that speaks that — a llama.cpp
server, llama-swap, a device on your desk, a hosted API.

The endpoint has to be reachable **from where the review runs**:

- the service container on the same network as the model — the usual case, nothing leaves your network;
- a tunnel (cloudflared, tailscale, a WireGuard peer) if the two are apart;
- or the endpoint published publicly, which makes authentication and rate limiting your problem.

**A runtime for the fence.** `runsc` for the default boundary, or `bubblewrap` for the fallback. The review refuses to
start without one: a run that quietly dropped its boundary is worse than one that failed. See
[Service](docs/service.md) for what each needs.

Nothing else outbound is required.

## Running it as a service

A container polls the repositories you name, reviews one pull request at a time, and remembers what it has already
reviewed. A container that cannot reach a model retries later instead of skipping, which is the difference between a
service and a CI job on a busy device.

```bash
docker run -d --restart unless-stopped --name ai-review \
  -e AI_REVIEW_ADMIN_TOKEN=<long random string> \
  -v /srv/ai-review/data:/data \
  -v /usr/bin/runsc:/usr/bin/runsc:ro \
  -v /usr/bin/gvisor-bin:/usr/bin/gvisor-bin:ro \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  -p 127.0.0.1:8080:8080 \
  --pids-limit 512 --memory 8g \
  ai-review-service:<tag>
```

`/data` holds `service.json`, the App's private key, the ledger, sessions, logs and one folder per review in flight. It
must belong to the unprivileged user the image runs as: `chown -R 10001:10000 /srv/ai-review/data`.

Then [create a GitHub App](docs/service.md#the-github-app), write `service.json`, and open the admin page. The full
walkthrough, every setting, and the failure modes are in [Service](docs/service.md); the reference for every key is
[Configuration](docs/configuration.md).

## What lands on the pull request

One review per commit, with up to a few inline comments, and **one summary comment that is edited in place** — a pull
request accumulates a table of reviews, not a wall of bot comments. Findings below the severity or confidence floor are
folded into the summary rather than posted inline, and a defect the diff cannot carry (a README the change made wrong)
is reported there too, with its path.

## As a GitHub Action

The same review runs as an action in the repository that owns it, for a deployment that does not want a service. It needs
a self-hosted runner that can reach the endpoint and has `bubblewrap` installed, and it is used with
`continue-on-error: true` so its verdict never blocks a merge. `action.yml` documents the inputs; the review itself is the
same code.

## Limits, stated rather than implied

- **The model can be convinced.** The sandbox bounds what a convinced model can *do*, not whether it can be.
- **A locked sandbox cannot install anything.** `agentNetwork: "socket"` — the default — gives the agent no network at
  all, so `npm install` and network tests fail; the prompt says so and the agent reports what it could not run.
  `agentNetwork: "full"` is the alternative and shares this container's network.
- **Rule files come from the pull request's checkout**, so a pull request can write rules that steer its own review.
  Deliberate, and tracked in [Deferred](docs/deferred.md).
- **Retries, not certainties.** A review that fails is retried on a backoff ladder and gives up after eight attempts.

## More

| | |
|---|---|
| [Service](docs/service.md) | deploying, the GitHub App, the admin API, operating it |
| [Configuration](docs/configuration.md) | every key: repository config, deployment settings, environment |
| [Security](docs/security.md) | the threat model, what each fence enforces, what it does not |
| [Design](docs/design.md) | the architecture and the decisions behind it |
| [Model testing](docs/model-testing.md) | what each engine did, the conditions it needed, and how to reproduce |
| [Testing](docs/testing.md) | what is worth a test here, and what is not |
| [Deferred](docs/deferred.md) | known open issues, dated |
| [models and devices](docs/reference/tiiny.md) | the device this was built against |
