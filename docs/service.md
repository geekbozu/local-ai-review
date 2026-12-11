# Service

The review as a service instead of a job: a container polls GitHub, reviews one pull request at a time, and posts.
The review itself is `src/review.mjs` and `src/post.mjs`; the service is the loop around them.

A service is worth the container when the model is on your own hardware: a job that cannot get a model skips and leaves
CI green, while a service waits, retries, and remembers what it already reviewed.

## What you need

- **Docker** on a Linux host. No Docker socket, no second container, no root.
- **The App key and id** — a GitHub App you create, below.
- **A fence runtime**: `runsc` (default) or `bubblewrap`.
- **A reachable endpoint** with an OpenAI-compatible `/v1/chat/completions` and tool calling.

## Build and run

```bash
docker build -t ai-review-service:local -f tools/service/Dockerfile .

docker run -d --restart unless-stopped --name ai-review \
  -e AI_REVIEW_ADMIN_TOKEN=<long random string> \
  -v /srv/ai-review/data:/data \
  -v /usr/bin/runsc:/usr/bin/runsc:ro \
  -v /usr/bin/gvisor-bin:/usr/bin/gvisor-bin:ro \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  -p 127.0.0.1:8080:8080 \
  --pids-limit 512 --memory 8g \
  ai-review-service:local
```

`chown -R 10001:10000 /srv/ai-review/data` once. The image runs as `10001:10000` and never as root.

One tick, without waiting for a pull request:

```bash
docker run --rm -v /srv/ai-review/data:/data \
  --entrypoint node ai-review-service:local /app/src/service/main.mjs --once
```

## The fence

`boundary` in `service.json` decides what holds the agent: `gvisor` or `bwrap`, and there is no third value. It is the deployment's word: a repository's `.ai-review.json`
cannot lower it, because that file arrives with the pull request being reviewed.

### `gvisor` — the default

The service invokes `runsc` for the agent's process alone, on an OCI bundle whose root holds the workspace and the run's
`io` and nothing else. The agent runs on its own kernel: no `/data` in its world, no capability to grant, its own PID and
network namespaces.

It needs, inside the container:

- `runsc` and its sidecars, mounted from the host (`/usr/bin/runsc`, `/usr/bin/gvisor-bin`) — a binary baked into the
  image has to match the host's kernel anyway, so the path is the deployment's: `runscPath`;
- `--security-opt seccomp=unconfined --security-opt apparmor=unconfined`, for `runsc`'s gofer. Docker's default profiles
  block the gofer's process and its chroot mount, and one without the other still fails;
- `uidmap` and a `subuid`/`subgid` range for the service user, both in the image, because a rootless `runsc` needs a user
  namespace to map into.

No capability is granted, and none is needed.

### `bwrap` — the fallback

Bubblewrap inside this container: `/data`, `/root`, `/run` and `/tmp` masked, a fresh `/proc`, its own PID namespace. For
a host without `runsc`, and it needs:

```
--cap-add SYS_ADMIN --cap-add SYS_PTRACE \
--security-opt seccomp=unconfined --security-opt apparmor=unconfined
```

`SYS_ADMIN` is what bubblewrap builds its namespaces with. That is a lot of privilege on a container that runs pull
request code, which is exactly why it is not the default.

Either fence refuses rather than reviewing unfenced: no bubblewrap, or a `runsc` that cannot be executed, fails the
review.

## The agent's network

`agentNetwork` decides what the agent can reach, and it is the operator's risk to choose.

**`socket` — the default.** The sandbox gets no network interface at all. The model arrives through one unix socket:

```
this process      key proxy on <run io>/model.sock
                  admin API on 127.0.0.1:<port>
the sandbox       no interfaces; a relay on its own loopback pipes to that socket
                  the agent points at the relay, and never sees a key
```

The admin API is unreachable from the agent rather than merely token-guarded, because the agent's `127.0.0.1` is the
sandbox's own. The cost: `npm install`, `pip install`, and any test that reaches the internet fail. The prompt tells the
agent so, and asks it to report what it could not run rather than file a finding about it.

**`full`.** The agent shares this container's network, which also reaches the admin API — the token is then the only
control. For a deployment whose repositories genuinely need to install packages during a review.

## The GitHub App

The service acts as a GitHub App, so reviews arrive as `<app>[bot]`. One per deployment:
**<https://github.com/settings/apps/new>**

| field | value |
|---|---|
| name | anything unique, e.g. `ai-review-acme` |
| Homepage URL | any; the App is never visited |
| Identifying and authorizing users | blank, and leave "Request user authorization (OAuth) during installation" unticked — the service never acts as a user |
| Post installation | blank, "Redirect on update" unticked |
| Webhook → Active | **unticked** — the service polls, so there is no inbound endpoint to secure |
| Where can this App be installed? | only on this account, unless it is meant for an organisation |

**Repository permissions** — exactly these:

| permission | setting | why |
|---|---|---|
| Contents | read-only | to fetch the pull request |
| Pull requests | read and write | to post the review |
| Metadata | read-only | required by GitHub |

No organisation or account permissions, no event subscriptions. "Expire user authorization tokens" governs user OAuth
tokens, which are never minted here; installation tokens are always one hour and re-minted from the App key.

Then: note the **App ID**, generate a **private key** and save it as `/data/app.pem` with mode `600`, and **install** the
App on the repositories you want reviewed.

```json
{
  "repos": ["owner/name"],
  "app": { "id": 1234567, "keyFile": "/data/app.pem" },
  "owners": ["your-login"],
  "backends": { "swap": { "type": "llama-swap", "baseUrl": "https://swap.example.internal/v1", "key": "..." } },
  "defaultBackend": "swap",
  "model": "swap/smalltide-qwen4",
  "boundary": "gvisor",
  "admin": { "port": 8080 }
}
```

Every key is in [Configuration](configuration.md#deployment-servicejson). Two that matter before the first poll:
`owners` narrows which installations this service will serve — GitHub has no per-App install allowlist, so an App that can
be installed anywhere will be — and `trust.authors` / `trust.sameRepo` decide whose pull requests are reviewed.

## The admin page and API

`admin.port` serves a page at `/` and a JSON API beside it. Both are gated by `AI_REVIEW_ADMIN_TOKEN`: the page asks once
and keeps it in the browser.

| | |
|---|---|
| `GET /` | status, repositories, defaults, backends, review-now, the ledger |
| `GET /health` | liveness, and how many rows are done / running / retrying / blocked / dry |
| `GET /state` | the ledger |
| `GET /config` | the effective settings, each backend key replaced by `hasKey` |
| `PUT /repos` | replace the watched repositories. Reads come from `GET /config` |
| `PATCH /config` | defaults; refuses `app` and the image |
| `POST /review` | `{"repo":"owner/name","pr":12}` — one review through the same path a poll uses |
| `GET /sessions` | stored traces, newest first |
| `GET /sessions/<id>` | one run: every event, the prompt, the findings, the transcript |

Publish it on the loopback (`-p 127.0.0.1:8080:8080`) and reach it through SSH or a reverse proxy. The token is required
because a process inside this container shares the loopback, whatever the network in front does.

Ten wrong tokens from one address are refused for five minutes, right token included: the source address is the container's
own when the agent shares the namespace, so this is a guess budget rather than an identity check. A successful request clears
the count.

## Retries and what counts as progress

| state | when |
|---|---|
| `running` | a review holds the only worker |
| `done` | posted, with the commit it reviewed |
| `dry` | reviewed, nothing posted; the same commit is still reviewed for real later |
| `retrying` | failed, and owed again: 2, 5, 15, 60, 240 minutes |
| `failed` | eight attempts |
| `blocked` | the deployment cannot resolve a model for this repository; quiet until the configuration changes |

A force-push starts the ladder again. A review that stalls — the agent stops mid-thought instead of calling
`finish_review` — is a failure, not a clean verdict, and it retries. The ledger is the source of truth for what is owed;
the GitHub listing cache only validates it.

## Operating it

- **Sessions** live in `/data/sessions`: one folder per review, pruned by `sessions.days` and `sessions.max`. They hold
  the full trace, including tool output, so treat them as source code.
- **Runs in flight** live in `/data/runs/<repo>-<pr>` and are removed when the review finishes. A killed review leaves
  its folder behind; the next review of that pull request replaces it.
- **Logs** go to stdout, which is the container log. `--log-opt max-size` is worth setting.
- **Upgrading** is `docker pull` and restart. `service.json` is re-read on every poll, so most changes need no restart.

### Checks on a new host

1. `node --test test/fence.test.mjs` inside the image: each fence this host provides is started for real and asked what
   it can reach.
2. From inside the fence, `/data` is unreadable and `cat /data/app.pem` fails.
3. With `agentNetwork: "full"`, the admin port answers only to the token; with `"socket"`, it is unreachable.
4. `dryRun: true` for the first review, then read the session before letting it post.
5. A clean review leaves one comment that updates, not a comment per push.

## Failure modes, in the order they happen

| Symptom | Cause |
|---|---|
| `startup: no service settings at /data/service.json` | `/data` is not mounted |
| `admin.port needs a token` | `AI_REVIEW_ADMIN_TOKEN` is unset |
| `app.id must be the GitHub App's numeric id` | the slug was used instead of the number |
| `boundary is "gvisor", so runsc must be runnable at …` | `runsc` is not mounted, or `runscPath` points nowhere |
| `owners must name at least one account` | `owners` is empty; name the accounts, or set `allowAnyInstallation: true` deliberately |
| reviews fail at the first model call, `relay.log` says `cannot reach …/model.sock` | `runsc` refused the socket: check `--host-uds` is reaching the sandbox, and that the run's `io` is writable |
| reviews retry forever with "no model" | the backend is down; the know-nothing state is `blocked`, the rest is the ladder |
| a review posts nothing and the session shows one turn | the agent stalled; the row retries |
