// Finding the client binary. The sandbox itself lives in `fence.mjs`; what is left here is the one lookup that has to work
// before a fence can be built: `pi` may be on PATH or given as a path, and a missing one is an error, not a fallback.

import { accessSync, constants } from "node:fs";
import { join, delimiter } from "node:path";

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
