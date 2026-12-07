// Repo-agnostic by construction: everything specific to a repo comes from `.ai-review.json` at its root, and
// everything specific to a deployment comes from the action's inputs. No path in this file names a repo.
//
// No config file means no review. That is the opt-in: a file you can see in a diff, next to the decision to be
// reviewed, rather than a workflow someone copied by hand.

import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { kinds as LOADER_KINDS } from "../steps/loader.mjs";

export const CONFIG_FILE = ".ai-review.json";

const DEFAULTS = {
  rules: [], // paths or globs, relative to the repo root, read from the base ref
  ignore: [], // paths the review should not comment on
  // Repo-specific risk patterns (regular expressions, case-insensitive). The action's own defaults are domain
  // words only; anything naming a layout belongs here, in the repository that has that layout.
  riskHints: [],
  // Lines appended to the prompt verbatim. Anything a repository wants the reviewer told that is not a rule
  // file and not a risk pattern: what is out of scope here, what it should ignore, how this codebase works.
  instructions: [],
  severityFloor: "low", // low | medium | high | critical
  // How certain the agent must be before a finding is posted. Its own rating, against the bands the prompt defines, so
  // this is a threshold on a number rather than another sentence to obey.
  confidenceFloor: 7, // 0-10
  maxTurns: 60, // a runaway stop, not a tuning knob: high enough to be obviously too high
  // Tokens of context before the run wraps up. Off by default: a system that serves its own context — a GPU running
  // llama.cpp answers a 128k prompt in seconds — needs no such bound, and a default that encodes one accelerator's
  // ten-minute cut would silently shorten reviews everywhere else. A deployment whose model box is slow sets a number,
  // in tokens, in its own config.
  contextBudget: 0, // 0 = off
  // How long the client waits for the model to send anything, in milliseconds; 0 means no limit. The client's own default
  // is five minutes, which is shorter than a slow device needs to read a large prompt — so it abandons runs that were
  // working. This is the timeout to raise first, before shortening a review to fit under it.
  providerTimeoutMs: 300000,
  // off | minimal | low | medium | high | xhigh. Which of these a model honours is the model's: Qwen4 documents
  // xhigh / high / low / off and defaults to high, so `minimal` and `medium` fall through to its default. The wire format
  // is modelSettings.thinkingFormat, and "openai" sends reasoning_effort, which is the documented control for Qwen4.
  thinking: "high",
  model: null, // null = the action input decides
  // Everything the model call needs that is a property of the model rather than of the repository's policy. These are
  // the numbers that change when the model changes, so they belong where they can be edited without a release.
  modelSettings: {
    contextWindow: 262144, // 256k: the equipment's limit, not the model's (Qwen4 is native 1M)
    // The output budget is the window: a turn truncated mid-thought returns no tool call at all, and the model card asks
    // for 262,144 tokens of reasoning content on agentic tasks. 0 means "whatever the window is", so raising one raises
    // the other. Qwen4-35B-A3B's card, thinking mode: temperature 1.0, top_p 0.95, top_k 20, min_p 0, presence 0,
    // repetition 1.0 — every one of these except temperature was already right.
    maxTokens: 0,
    // Null means: send no samplers at all, and let the server choose. That is what a SmallTide deployment needs — it
    // samples by phase (0.9 inside <think>, 0.6 after) and only while the request omits samplers, so sending a
    // temperature measures sampling the deployment does not run. A model with no phase-aware sampling of its own takes
    // its card's numbers instead: Qwen4-35B-A3B thinking mode is 1.0 / 0.95 / 20 / 0 / 0 / 1.0.
    temperature: null,
    topP: 0.95,
    topK: 20,
    minP: 0,
    presencePenalty: 0,
    // Repetition controls beyond presence: a frequency penalty, and DRY (which penalises repeated *sequences* rather
    // than tokens). Both default to off — a sampler preference is a deployment's, not a default's.
    frequencyPenalty: 0,
    dryMultiplier: 0, // 0 = off
    dryAllowedLength: 0,
    repeatPenalty: 1,
    // Fields handed to the server's chat template verbatim, e.g. { "enable_thinking": false }. `thinking` cannot express
    // this: some templates reason by default and take no effort parameter, so "off" has to be said in the template's own
    // vocabulary. Empty means send nothing.
    // Qwen4's template takes preserve_thinking, and it is on by default: carrying the reasoning of every past turn into
    // the next one is context we pay for repeatedly in a hundred-turn review and never read. Off.
    chatTemplateKwargs: { preserve_thinking: false },
    reasoning: true, // does the template accept a thinking/reasoning parameter at all
    thinkingFormat: "openai", // how it is spelled: openai | qwen-chat-template | chat-template | none
  },
  // Character cap on a single tool result. A backstop against one whole-file read owning the run, not a reading policy.
  // Above `read`'s own ceiling (2000 lines / 50 KB), because below it this cut legitimate whole-file reads: the only
  // truncation in a measured run was DEFERRED.md, a 59 KB ledger, trimmed to 39 KB. At 64k this fires only on `bash`
  // output — a recursive grep, a whole-file cat — which is what the backstop is for.
  resultChars: 64000,
  // Wall clock in minutes, 0 = off. Effort is allocated by the turn budget; this is for a genuinely wedged run.
  timeBudgetMinutes: 0,
  // What holds the agent in. "bwrap" needs bubblewrap installed, which a plain Docker runner has. "container" means the
  // runtime around the container is the boundary (gVisor) and bwrap is not used. Named here rather than in the
  // environment, because a variable can switch a sandbox off and a config file cannot.
  sandbox: "bwrap", // bwrap | container
};

// A repository with no config: the action treats that as "not opted in", but the service was told which repositories to
// watch, so the absence of a file means defaults rather than nothing to do.
export function defaultConfig() {
  return { ...DEFAULTS, modelSettings: { ...DEFAULTS.modelSettings } };
}

export function loadConfig(dir = process.cwd()) {
  const path = `${dir}/${CONFIG_FILE}`;
  if (!existsSync(path)) return null;

  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`${CONFIG_FILE} is not valid JSON: ${err.message}`);
  }

  return validate(raw, path);
}

// The poster reads the configuration from a commit, never from the working tree. The agent can write files, and the
// severity floor that decides what gets posted must not be one of them: an injected agent that raises the floor to
// `critical` suppresses its own findings. A PR's config change takes effect when it is merged, which is also when it
// would take effect for rules.
export function loadConfigFromRef(ref, dir = process.cwd()) {
  let text;
  try {
    text = execFileSync("git", ["-C", dir, "show", `${ref}:${CONFIG_FILE}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${ref}:${CONFIG_FILE} is not valid JSON: ${err.message}`);
  }

  return validate(raw, `${ref}:${CONFIG_FILE}`);
}

// Loader: which backend to make ready before the agent runs. Only the kind is configuration — the host is the
// deployment's `base-url`, because a configuration file is written by the pull request under review, and a host in it
// would point this code at a server of the branch's choosing with the endpoint key attached.
function validateLoader(raw, path) {
  if (raw === undefined) return { kind: "none" };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${path}: loader must be an object`);
  if (!LOADER_KINDS.includes(raw.kind)) {
    throw new Error(`${path}: loader.kind must be one of ${LOADER_KINDS.join(", ")}; got ${JSON.stringify(raw.kind)}`);
  }
  // Anything else in the block is ignored rather than forwarded: there is nothing else it may say.
  return { kind: raw.kind };
}

function validate(raw, path) {
  // Nested objects merge field by field: a repo that sets only `temperature` keeps every other default, which is
  // the difference between a config file and a trap.
  const config = {
    ...DEFAULTS,
    ...raw,
    modelSettings: { ...DEFAULTS.modelSettings, ...(raw.modelSettings || {}) },
    loader: validateLoader(raw.loader, path),
    path,
  };
  if (config.enabled === false) return null;


  if (!["bwrap", "container"].includes(config.sandbox)) {
    throw new Error(`${CONFIG_FILE}: sandbox must be "bwrap" or "container"; got ${JSON.stringify(config.sandbox)}`);
  }
  if (!Array.isArray(config.rules)) throw new Error(`${CONFIG_FILE}: rules must be an array of paths or globs`);
  if (!Array.isArray(config.ignore)) throw new Error(`${CONFIG_FILE}: ignore must be an array of paths or globs`);
  if (!Array.isArray(config.instructions) || config.instructions.some((i) => typeof i !== "string" || !i.trim())) {
    throw new Error(`${CONFIG_FILE}: instructions must be an array of non-empty strings`);
  }
  if (!Array.isArray(config.riskHints)) throw new Error(`${CONFIG_FILE}: riskHints must be an array of regular expressions`);
  for (const p of config.riskHints) {
    try {
      new RegExp(p);
    } catch {
      throw new Error(`${CONFIG_FILE}: riskHints contains an invalid regular expression: ${p}`);
    }
  }
  const numbers = [
    "contextWindow",
    "maxTokens",
    "temperature", // null = send none
    "topP",
    "topK",
    "minP",
    "presencePenalty",
    "frequencyPenalty",
    "repeatPenalty",
    "dryMultiplier",
    "dryAllowedLength",
  ];
  for (const key of numbers) {
    const value = config.modelSettings[key];
    // temperature: null is how a deployment says "send no samplers", for a model that samples by phase.
    if (key === "temperature" && value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`${CONFIG_FILE}: modelSettings.${key} must be a non-negative number`);
    }
  }
  if (!["openai", "qwen-chat-template", "chat-template", "none"].includes(config.modelSettings.thinkingFormat)) {
    throw new Error(`${CONFIG_FILE}: modelSettings.thinkingFormat must be openai, qwen-chat-template, chat-template or none`);
  }
  if (typeof config.modelSettings.chatTemplateKwargs !== "object" || config.modelSettings.chatTemplateKwargs === null) {
    throw new Error(`${CONFIG_FILE}: modelSettings.chatTemplateKwargs must be an object`);
  }
  if (typeof config.modelSettings.reasoning !== "boolean") {
    throw new Error(`${CONFIG_FILE}: modelSettings.reasoning must be true or false`);
  }
  for (const key of ["resultChars", "timeBudgetMinutes"]) {
    if (!Number.isInteger(config[key]) || config[key] < 0) {
      throw new Error(`${CONFIG_FILE}: ${key} must be a non-negative integer`);
    }
  }
  if (!Number.isInteger(config.providerTimeoutMs) || config.providerTimeoutMs < 0) {
    throw new Error(`${CONFIG_FILE}: providerTimeoutMs must be a non-negative integer (0 for no limit)`);
  }
  if (!Number.isInteger(config.contextBudget) || config.contextBudget < 0) {
    throw new Error(`${CONFIG_FILE}: contextBudget must be a non-negative integer`);
  }
  if (!Number.isInteger(config.confidenceFloor) || config.confidenceFloor < 0 || config.confidenceFloor > 10) {
    throw new Error(`${CONFIG_FILE}: confidenceFloor must be an integer from 0 to 10`);
  }
  if (!["low", "medium", "high", "critical"].includes(config.severityFloor)) {
    throw new Error(`${CONFIG_FILE}: severityFloor must be low, medium, high or critical`);
  }
  if (!["off", "minimal", "low", "medium", "high", "xhigh"].includes(config.thinking)) {
    throw new Error(`${CONFIG_FILE}: thinking must be off, minimal, low, medium, high or xhigh`);
  }
  if (!Number.isInteger(config.maxTurns) || config.maxTurns < 1) {
    throw new Error(`${CONFIG_FILE}: maxTurns must be a positive integer`);
  }

  return config;
}

// Globs are deliberately tiny: `**` and `*` only. A dependency for brace expansion or negation would be the
// largest thing in this repo, and the alternative — listing rule files explicitly — is always available.
//
// Escaped and expanded in one pass on purpose: substituting `**` first and `*` after rewrites the `.*` that the
// first substitution inserted, which silently turned `Docs/**` into `Docs/.[^/]*`.
const globToRegExp = (glob) => {
  const special = /[.+^${}()|[\]\\]/;
  let pattern = "";

  for (let i = 0; i < glob.length; ) {
    if (glob.startsWith("**/", i)) {
      pattern += "(?:.*/)?";
      i += 3;
    } else if (glob.startsWith("**", i)) {
      pattern += ".*";
      i += 2;
    } else if (glob[i] === "*") {
      pattern += "[^/]*";
      i += 1;
    } else {
      pattern += special.test(glob[i]) ? `\\${glob[i]}` : glob[i];
      i += 1;
    }
  }

  return new RegExp(`^${pattern}$`);
};

export function matchesAny(path, globs) {
  return globs.some((g) => {
    if (!g.includes("*")) return path === g || path.startsWith(`${g.replace(/\/$/, "")}/`);
    return globToRegExp(g).test(path);
  });
}

// A rule file with `paths:` frontmatter applies only to matching files; one without applies to the whole review.
// This is the same test pi-rules applies, so the reviewer and the coding agent judge by the same selection.
// Not called by the review: the rule matching that matters happens in the pinned pi-rules extension, against the base
// ref. This exists so a test can assert the two agree, and it is only ever correct for the commit that is pinned.
export function ruleApplies(content, file) {
  const fence = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!fence) return true;

  const paths = /^paths:\s*\r?\n((?:\s*-\s*.*\r?\n?)+)/m.exec(fence[1]);
  if (!paths) return true;

  const globs = paths[1]
    .split("\n")
    .map((l) => l.replace(/^\s*-\s*/, "").trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);

  return globs.length === 0 || matchesAny(file, globs);
}
