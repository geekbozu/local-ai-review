# The agent's network: one file out

**Status:** design, not built.

## The problem

The agent runs a pull request's code unattended. Today it shares this container's network namespace,
because that is the only route from the model key to the model. Sharing it means the agent can also
reach `127.0.0.1:<admin port>`, so `/config` and `/review` are one guess of `AI_REVIEW_ADMIN_TOKEN`
away from a process running somebody else's code.

Socketing the admin API would remove that route, and it breaks the operator's browser. Filtering by
port would keep both — Landlock can express exactly it — but it needs a native helper in the image and
its gVisor support is unverified. Neither is the shape we want: the aim is not to filter the agent's
network, it is to give it none.

## The shape

The agent's world contains no network interface. Its only channel out is one socket file.

```
parent (this process)
  key proxy          listens on /data/runs/<id>/io/model.sock   (a unix socket, not a port)
  admin API          keeps 127.0.0.1:<port>                     (unchanged; the operator's page)
sandbox
  no interfaces      --network=none (runsc) | --unshare-net + lo up (bwrap)
  relay              listens on 127.0.0.1:<port> in the sandbox's own loopback,
                     pipes to model.sock
  agent              AI_REVIEW_BASE_URL=http://127.0.0.1:<port>, as it is today
```

Two things follow, and they are the point:

- The admin port is unreachable because the agent's `127.0.0.1` is the sandbox's own, not ours. No
  filter, no trust in a token's entropy for this property.
- The per-run proxy token disappears. The socket file is the capability: it is the only way to reach
  the model, it is bound in deliberately, and the real key never leaves this process.

## What it costs

- **The agent has no internet.** Package installs, DNS, fetches and any test that needs a network
  fail. That is the trade being bought, not a defect; a repository does not get to opt out, because
  its config file is part of the pull request it is reviewing.
- A relay process inside the sandbox, ~50 lines, plus `iproute2` in the image for bwrap's loopback.
- bwrap's `lo` starts down; `ip link set lo up` inside the userns is what fixes it.

## Refusals

- If the relay cannot reach `model.sock`, the run fails before the agent starts. A review that
  silently loses its model is worse than one that does not begin.
- `boundary: "none"` keeps the network it has today, and still says so at start.
- The relay is not in the agent's writable set, so it cannot be pointed elsewhere.

## The setting

`agentNetwork` in `service.json`:

| value | the agent gets |
|---|---|
| `socket` (default) | no interface at all; the model arrives through `model.sock` |
| `full` | today's behaviour: the container's network, the admin port reachable, the token the only control |

`full` exists so a deployment can compare, and so a repository whose tests genuinely need the network
has an answer that is not "review it elsewhere". Choosing it prints what it gives up.

It is the deployment's flag and the operator's risk. No `.ai-review.json` key reaches it, because that
file is part of the pull request being reviewed: a repository allowed to grant itself a network is a
repository allowed to bypass the fence.

## The prompt knows

Locking the network changes what a review can conclude, so the prompt says so when - and only when -
the agent has none:

> There is no network in this sandbox. `npm install`, `pip install`, a fetch, or a test that reaches
> the internet will fail for that reason and not because of a defect in the change. Do not file
> findings about a dependency that could not be downloaded; say in your summary what you could not
> run.

Without that line the first thing a locked agent does is report the lock as nine findings.

## Measured

On the apps VM, `runsc` release-20261130.0, kernel 6.12.118, inside the service image:

| claim | result |
|---|---|
| the sandbox has a working loopback of its own (the relay needs this) | works |
| this container's loopback is unreachable under `--network=none` | unreachable, `ECONNREFUSED` |
| the sandbox reaches a host unix socket bound into it | works, round trip `UDS_ROUNDTRIP_OK` — **with `--host-uds=open`** |

`--host-uds` defaults to `none`, and gVisor refuses by policy without it:

```
Rejecting attempt to connect to unix domain socket from host filesystem:
  "…/model.sock". If you want to allow this, set flag --host-uds=open
```

`open` is connect-only. `create` would additionally let the sandbox bind sockets onto host paths and
`all` is both; neither is needed for a proxy this process owns, so `open` is the whole permission, and
exposure is the one socket path in the mount set.

The fence adds `--host-uds=open` for this boundary only.

### The probe lied three times, and why

`tools/probe-nonet.mjs` reported the unix socket as unreachable twice, both times wrongly, before a
listener in a child process passed:

1. the socket path was interpolated into a shell-quoted `node -e` string, became a regex literal, and
   the verdict matched the marker inside its own echoed source;
2. the listeners were created in the same single-threaded process that then called `execFileSync` for
   the sandbox, so for the whole run nothing could `accept()`. `connect()` completed into the kernel
   backlog, the child saw no error, and a four-second timeout reported a failure that never happened.
   Own loopback worked for the same reason: both ends were inside the sandbox.

The probe now runs the sandbox asynchronously and requires a nonce echoed only by the listener, so
"the connect did not error" cannot pass as a round trip. Both lessons are the same one: a measurement
that contradicts the design is the moment to distrust the instrument, and the instrument here was
mine.

## Verification

1. bwrap: `--unshare-net`, `lo` up, relay binds, model answers. Same shape, host kernel, no flag needed.
2. `test/fence.test.mjs`, inside a real sandbox: a TCP listener on the container's loopback is
   refused from the fence; the relay reaches `model.sock` and the model answers.

## Open

- A repository whose tests need the network gets `agentNetwork: "full"` from its deployment, which
  applies to every repository that deployment serves. Per-repository policy is a PR-controlled file,
  so it cannot be the answer.
- If the host-UDS path is never fixed, the design needs a different exit, and the candidates cost
  more than this one did: a FIFO pair or a mailbox file (plain file I/O, which the sandbox is good at,
  but it needs a provider implementation that speaks the model protocol over it), or `--network=sandbox`
  with the proxy on the container's own address and the admin API on `127.0.0.1` - which brings the
  internet back for the agent, and that is the thing being avoided.
