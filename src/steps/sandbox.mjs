// The sandbox: what the OS enforces around the agent.
//
// Not a guard that reads commands — a mount the agent cannot argue with. Required: a runner without bubblewrap is
// misconfigured, and a green run that quietly dropped its boundary is worse than a red one.

import { execFileSync } from "node:child_process";
import { existsSync, accessSync, constants } from "node:fs";
import { join, dirname, delimiter } from "node:path";

export function resolveExecutable(name, path = process.env.PATH || "") {
  if (name.includes("/")) return name;
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return name;
}


// Root is read-only; the workspace and a per-job directory are writable; the action's own checkout is hidden rather
// than forbidden; the environment is cleared and rebuilt from the whitelist below.

// The endpoint key must not exist inside the sandbox: with `bash` available, anything in the environment is readable by
// whatever the model was talked into running. This holds the key, listens on loopback, and accepts one per-run token.
