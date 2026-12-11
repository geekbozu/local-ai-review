# Security model

The service checks out a pull request and lets a language model run commands inside that checkout. The pull request is
written by someone who may want the model to do something other than review it. Everything below follows from that.

The rule: **a boundary the OS enforces, never a boundary a command string is read for.** An agent that is argued with can
be argued around; a mount that is read-only cannot.

## What a hostile pull request wants

| Goal | Why it is worth doing |
|---|---|
| Reach a credential | the App key, a backend key, the admin token, another repository's session |
| Persist past the run | the host and the volume outlive one review |
| Publish through the bot | the bot's comment carries the repository's trust: mentions, images, links |
| Silence the review | whatever decides which findings are posted is worth editing |

## Nothing worth stealing is reachable

- **The App key and backend keys stay in the poller.** The review child gets a per-run token that only the key proxy
  accepts; the proxy adds the real key outside the sandbox.
- **The environment is a whitelist.** The child starts with `--clearenv` and a fixed list: no backend key, no App key, no
  admin token, nothing inherited by accident.
- **`/data` is masked** from the agent in both fences: the App key, the backend keys, the ledger, other repositories'
  sessions and logs.
- **The admin token never reaches the child**, and in `agentNetwork: "socket"` the admin API is not even routable from it.

## Writes are confined

| path | access |
|---|---|
| the workspace | read-write: a reviewer that suspects a quadratic loop should be able to write a benchmark |
| the run's `io` | read-only, except two named files |
| `findings.jsonl` | read-write, because the agent files findings |
| the run's model socket | the one route out |
| everything else | read-only, and `/data` masked |

Two files rather than their directory matters: `outcome.json` decides whether anything is posted, and `events.jsonl` feeds
the turn count and the trace. A writable `io` would let a review report on files it never opened, or claim it finished.

## What the agent says is untrusted

- **The policy is frozen before the agent runs.** The diff, the severity floor, the confidence floor and `ignore` are
  resolved against the base commit and written outside every mount the agent can see. `.git` lives in the tree the agent
  may write, so a policy read afterwards is a policy the pull request wrote.
- **Posting is inert.** Bodies are capped, `@` is escaped, image and raw-HTML syntax is stripped, and our own marker is
  removed — a forged marker would suppress a real finding forever. Dropped findings are sanitised and capped too.
- **Markers count only from our own identity**, where the identity is known.
- **A clean verdict is earned.** `finish_review(clean: true)` with no tool call is a stall, not a clean review: an injected
  "report nothing" produces a retry rather than a stamp.

## The fence

| | `gvisor` (default) | `bwrap` |
|---|---|---|
| what holds the agent | `runsc` for that one process: its own kernel, its own namespaces | bubblewrap inside this container |
| root | the workspace and the run's `io`, nothing else | `/` read-only, then `/data`, `/root`, `/run`, `/tmp` masked |
| capabilities | none granted | all dropped after bubblewrap builds its namespaces |
| cost to the deployment | `runsc` + sidecars, `uidmap`, subuid range, unconfined seccomp and apparmor | `SYS_ADMIN` and `SYS_PTRACE` on the container |
| `/proc` | the sandbox's own | a fresh one |

Neither mode runs as root: the container is an unprivileged user, and an unprivileged process cannot change uid anyway.
What holds instead is the sandbox — no capability, no writable path but the binds above, and `/data` out of reach.

There is no unfenced boundary. An agent without a fence is a test seam — `run({ sandbox: false })` — and a deployment cannot reach it.

## The agent's network

`agentNetwork: "socket"`, the default, gives the agent no interface. Its only route out is a unix socket the parent
serves, reached through a relay on the sandbox's own loopback:

```
sandbox: no interfaces → relay on 127.0.0.1 → model.sock (parent) → key proxy → the endpoint
```

Two consequences, and they are the reason for the shape: the admin API is unreachable because the agent's `127.0.0.1` is
the sandbox's own, and the per-run token stops being the only thing between the agent and the admin surface.

`agentNetwork: "full"` shares this container's network. The admin API is then reachable from the agent, and three things
stand between it and a change:

- the token is never in the child's environment and `/proc/1` is the sandbox's own, so it cannot be read — only guessed;
- it is compared in constant time, and ten wrong attempts from one address cost that address five minutes, the right token
  included;
- the API's writes are validated by the same code that loads `service.json`, and `app` and the image are not writable through it.

None of that is isolation: a same-namespace process reaches every address the container has, so the source address says
nothing about who is asking. Choose `full` when a repository must install packages during a review, and know what it gives up.

## What is deliberately not built

**No command inspection.** No guard reads a `bash` command and decides whether it is allowed. Such a guard loses to `..`,
a variable, a subshell, a relative path, or a program nobody considered. Hiding is done by the mount.

**No uid split.** An unprivileged process cannot change uid; the separation is the sandbox, not a second user.

## Supply chain

Pin a commit SHA. A tag can move, and a cached action arrives at a time nobody chose. Release tags are for reading the
list, not for pinning.

## Limits, stated rather than implied

- **The model can be convinced.** These properties bound what a convinced model can do, not whether it can be.
- **A read-only mount is still readable.** A world-readable file the fence does not mask remains readable.
- **Rules come from the pull request's checkout**, so a pull request can write rules that steer its own review. The
  harness enforces what is posted; it does not stop a rule from being read. [Deferred](deferred.md) has the fix.
- **The posted body is a bounded exfiltration channel.** Nothing stops a convinced agent pasting a file into a finding
  body up to the cap. What the sandbox removes is the credential worth stealing and the beacon.
- **`agentNetwork: "full"` is a real trade**, and the token is the whole of what stands behind the admin API there.
- **Secrets are read once at start.** A provider that reads its secret from disk at boot keeps it in memory for the
  container's life, which is the deployment's to protect.
