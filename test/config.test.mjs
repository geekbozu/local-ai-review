import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, matchesAny, defaultConfig, CONFIG_FILE } from "../src/lib/config.mjs";

const repoWith = (config) => {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-config-"));
  if (config !== null) {
    writeFileSync(`${dir}/${CONFIG_FILE}`, typeof config === "string" ? config : JSON.stringify(config));
  }
  return dir;
};

test("no config file means not opted in", () => {
  assert.equal(loadConfig(repoWith(null)), null);
});

test("an empty object is enough to opt in, with defaults", () => {
  const config = loadConfig(repoWith({}));
  assert.ok(config);
  assert.equal(config.severityFloor, "low");
  assert.equal(config.maxTurns, 60);
});

// "No file" and "opted out" are different answers: the service reviews a repository with no file when it was told to, and must
// not review one that said no. Collapsing them into null made the opt-out inert in the service path.
test("enabled: false is an opt-out that keeps the file", () => {
  const config = loadConfig(repoWith({ enabled: false }));
  assert.ok(config, "the config is still read");
  assert.equal(config.enabled, false, "and it says the repository opted out");
  assert.equal(loadConfig(repoWith({})).enabled, true, "a file with no opinion is opted in");
});

test("declared values win over defaults", () => {
  const config = loadConfig(repoWith({ severityFloor: "high", maxTurns: 40, thinking: "off" }));
  assert.equal(config.severityFloor, "high");
  assert.equal(config.maxTurns, 40);
  assert.equal(config.thinking, "off");
});

test("bad config fails loudly rather than silently reviewing nothing", () => {
  assert.throws(() => loadConfig(repoWith("{ not json")), /not valid JSON/);
  assert.throws(() => loadConfig(repoWith({ severityFloor: "blocker" })), /severityFloor/);
  assert.throws(() => loadConfig(repoWith({ thinking: "mediumish" })), /thinking/);
  assert.throws(() => loadConfig(repoWith({ maxTurns: 0 })), /maxTurns/);
});

test("globs match the way a rule file expects", () => {
  assert.ok(matchesAny("src/services/scores.ts", ["src/**/*.ts"]));
  assert.ok(matchesAny("src/scores.ts", ["src/**/*.ts"]), "** matches zero directories");
  assert.ok(matchesAny("src/services/scores.ts", ["src/services/*.ts"]));
  assert.ok(!matchesAny("src/services/deep/scores.ts", ["src/services/*.ts"]), "* does not cross a slash");
  assert.ok(matchesAny("Docs/plans/x.md", ["Docs/**"]));
});

test("the endpoint base always ends in /v1", async () => {
  const { normaliseBaseUrl } = await import("../src/lib/url.mjs");
  assert.equal(normaliseBaseUrl("http://box:8080"), "http://box:8080/v1");
  assert.equal(normaliseBaseUrl("http://box:8080/"), "http://box:8080/v1");
  assert.equal(normaliseBaseUrl("http://box:8080/v1"), "http://box:8080/v1");
  assert.equal(normaliseBaseUrl("http://box:8080/v1/"), "http://box:8080/v1");
  assert.equal(normaliseBaseUrl("  http://box:8080  "), "http://box:8080/v1");
  assert.equal(normaliseBaseUrl(""), "");
  assert.equal(normaliseBaseUrl(undefined), "");
});

test("the default risk hints are domain words, not a repo's layout", async () => {
  const { riskHints } = await import("../src/lib/triage.mjs");

  const risky = riskHints(["db/migrations/0001.sql", "auth/session.ts", "billing/refund.ts", "README.md"]);
  assert.deepEqual(risky.highRisk, ["db/migrations/0001.sql", "auth/session.ts", "billing/refund.ts"]);

  // a layout the action has never seen must not be guessed at: this belongs to the repository's config
  assert.deepEqual(riskHints(["src/services/events.ts", "supabase/functions/send/index.ts"]).highRisk, []);
});

test("a repository can add its own risk patterns", async () => {
  const { riskHints } = await import("../src/lib/triage.mjs");
  const files = ["src/services/events.ts", "docs/notes.md"];
  const hints = riskHints(files, ["^src/services/", "\.pi/rules/"]);
  assert.deepEqual(hints.highRisk, ["src/services/events.ts"]);
});

test("a risk hint is a start-here, never a skim", async () => {
  const { riskHints } = await import("../src/lib/triage.mjs");
  const { thoroughBrief } = await import("../src/lib/prompt.mjs");
  const brief = thoroughBrief(riskHints([".pi/rules/frontend.md"], ["^\.pi/rules/"]));
  assert.match(brief, /## Risk/);
  assert.match(brief, /a one-line change carries as/);
  assert.doesNotMatch(brief, /skim/i, "nothing tells the agent to skim");
});

test("no high-risk areas means no brief at all", async () => {
  const { riskHints } = await import("../src/lib/triage.mjs");
  const { thoroughBrief } = await import("../src/lib/prompt.mjs");
  assert.equal(thoroughBrief(riskHints(["README.md"])), "");
});

test("the transcript keeps the whole reasoning and drops the framing", async () => {
  const { renderTranscript } = await import("../src/lib/transcript.mjs");
  const reasoning = "The service filters by judge_id. " + "Then it checks the caller. ".repeat(80);
  const events = [
    { type: "turn_start", timestamp: 1000 },
    {
      type: "message_end",
      message: {
        role: "assistant",
        timestamp: 30000,
        stopReason: "toolUse",
        usage: { output: 42, cacheRead: 500 },
        content: [
          { type: "thinking", thinking: reasoning },
          { type: "toolCall", name: "read", arguments: { path: "src/services/scores.ts" } },
          { type: "toolCall", name: "report_finding", arguments: { path: "a.ts", severity: "high", body: "boom" } },
        ],
      },
    },
    { type: "tool_execution_end", durationMs: 12, isError: false, result: { content: [{ type: "text", text: "file body" }] } },
    { type: "turn_end" },
  ].map((e) => JSON.stringify(e));

  const md = renderTranscript(events);
  assert.match(md, /--- turn 1 · 29s · 42 out · 500 cached · toolUse/);
  assert.ok(md.includes(reasoning.trim()), "thinking is kept whole, not clipped");
  assert.match(md, /\[thinking\]/);
  assert.match(md, /\[tool\] read path=src\/services\/scores\.ts/);
  assert.match(md, /\[tool\] report_finding/, "findings are visible as tool calls");
  assert.match(md, /\[result\] file body/);
  assert.match(md, /1 turn\(s\) · 42 tokens out · 500 cached · 1 finding\(s\)/);
  assert.ok(!md.includes('"type"'), "no JSON envelopes leak into the transcript");
});

test("a long tool result is clipped and says so", async () => {
  const { renderTranscript } = await import("../src/lib/transcript.mjs");
  const md = renderTranscript([
    JSON.stringify({
      type: "tool_execution_end",
      durationMs: 2,
      result: { content: [{ type: "text", text: "x".repeat(5000) }] },
    }),
  ]);
  assert.match(md, /4200 chars/);
});

test("a torn last line does not lose the transcript", async () => {
  const { renderTranscript } = await import("../src/lib/transcript.mjs");
  const lines = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "kept" }] } }),
    '{"type":"message_end","message":{"role":"assis',
  ];
  assert.match(renderTranscript(lines), /kept/);
});

test("a repository can supply instructions, and they land in the prompt", async () => {
  const { loadConfig } = await import("../src/lib/config.mjs");
  const { buildPrompt } = await import("../src/lib/prompt.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "ai-review-instr-"));
  writeFileSync(join(dir, ".ai-review.json"), JSON.stringify({ instructions: ["Do not review the vendored action."] }));
  const config = loadConfig(dir);
  assert.deepEqual(config.instructions, ["Do not review the vendored action."]);

  const prompt = buildPrompt({ baseRef: "origin/main", touched: ["a.ts"], instructions: config.instructions });
  assert.match(prompt, /## Repository/);
  assert.match(prompt, /Do not review the vendored action\./);
});

test("instructions must be non-empty strings", async () => {
  const { loadConfig } = await import("../src/lib/config.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ai-review-instr-bad-"));
  writeFileSync(join(dir, ".ai-review.json"), JSON.stringify({ instructions: ["ok", "  "] }));
  assert.throws(() => loadConfig(dir), /instructions must be an array of non-empty strings/);
});

test("the generic prompt names no runner path", async () => {
  const { buildPrompt } = await import("../src/lib/prompt.mjs");
  const prompt = buildPrompt({ baseRef: "origin/main", touched: ["a.ts"] });
  assert.doesNotMatch(prompt, /_work\/_actions/, "runner layout belongs to the repository's config, not here");
  assert.match(prompt, /git diff -U10 origin\/main\.\.\.HEAD/, "the diff is a command, not a payload");
});

test("model settings can be tuned per repo, and the rest of the defaults survive", async () => {
  const { loadConfig } = await import("../src/lib/config.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "ai-review-model-"));
  writeFileSync(
    join(dir, ".ai-review.json"),
    JSON.stringify({ modelSettings: { temperature: 0.2, contextWindow: 131072, reasoning: false, thinkingFormat: "none" }, timeBudgetMinutes: 15 }),
  );

  const config = loadConfig(dir);
  assert.equal(config.modelSettings.temperature, 0.2);
  assert.equal(config.modelSettings.contextWindow, 131072);
  assert.equal(config.modelSettings.reasoning, false);
  assert.equal(config.modelSettings.thinkingFormat, "none");
  assert.equal(config.modelSettings.topK, 20, "an unset field keeps its default");
  assert.equal(config.modelSettings.maxTokens, 0, "0 means the window; a repo that sets one keeps it");
  assert.equal(config.timeBudgetMinutes, 15);
});

test("a bad model setting fails the run rather than shipping a silent default", async () => {
  const { loadConfig } = await import("../src/lib/config.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const write = (v) => {
    const dir = mkdtempSync(join(tmpdir(), "ai-review-bad-"));
    writeFileSync(join(dir, ".ai-review.json"), JSON.stringify(v));
    return dir;
  };
  assert.throws(() => loadConfig(write({ modelSettings: { temperature: -1 } })), /temperature must be a non-negative number/);
  assert.throws(() => loadConfig(write({ modelSettings: { thinkingFormat: "wat" } })), /thinkingFormat must be/);
  assert.throws(() => loadConfig(write({ modelSettings: { reasoning: "yes" } })), /reasoning must be true or false/);
  assert.throws(() => loadConfig(write({ timeBudgetMinutes: -1 })), /timeBudgetMinutes must be a non-negative integer/);
});

test("every module the run imports resolves — a missing export is caught here, not on a board", async () => {
  // node --check validates syntax only. A wholesale rewrite of a module can drop an export and every syntax check
  // still passes, which is exactly how a review job failed in one minute with a SyntaxError from the import site.
  await import("../src/steps/agent-dir.mjs");
  await import("../src/post.mjs");
  const prompt = await import("../src/lib/prompt.mjs");
  for (const name of ["buildPrompt", "thoroughBrief"]) {
    assert.equal(typeof prompt[name], "function", `prompt.mjs must export ${name}`);
  }
});

test("the model entry is built from config, and a non-thinking model sends no shim", async () => {
  const { writeAgentDir } = await import("../src/steps/agent-dir.mjs");
  const { readFileSync } = await import("node:fs");
  const base = {
    contextWindow: 131072, maxTokens: 65536, temperature: 0.3, topP: 0.9, topK: 20,
    minP: 0, presencePenalty: 0, repeatPenalty: 1,
  };
  const read = (settings) => {
    const dir = writeAgentDir({ model: "m", baseUrl: "http://box/v1", apiKeyEnv: "K", settings });
    return {
      model: JSON.parse(readFileSync(dir + "/models.json", "utf8")).providers.local.models[0],
      compaction: JSON.parse(readFileSync(dir + "/settings.json", "utf8")).compaction,
    };
  };

  const thinking = read({ ...base, reasoning: true, thinkingFormat: "openai" });
  assert.deepEqual(thinking.model.compat, { thinkingFormat: "openai", supportsMidConvoSystemMessages: true });
  assert.equal(thinking.model.reasoning, true);

  const plain = read({ ...base, reasoning: false, thinkingFormat: "none" });
  assert.deepEqual(plain.model.compat, { supportsMidConvoSystemMessages: true }, "no reasoning_effort, but the cache-preserving flag stays");
  assert.equal(plain.model.reasoning, false);

  assert.equal(thinking.model.samplingParams.temperature, 0.3);
  assert.equal(thinking.model.samplingParams.presence_penalty, 0);
  assert.equal(thinking.model.maxTokens, 65536);
  assert.equal(thinking.model.contextWindow, 131072);
  assert.equal(thinking.compaction.reserveTokens, Math.round(131072 * 0.19), "compaction follows the model's window");
  assert.ok(!("max_tokens" in thinking.model.samplingParams), "no per-request cap is sent");
});

// chatTemplateKwargs was accepted by the validator and never written into the model entry, so a repository could set it
// and get nothing — measured on gemma, whose template needs `enable_thinking` to emit its thinking token at all.
test("chatTemplateKwargs reaches the model entry, and an empty object adds nothing", async () => {
  const { writeAgentDir } = await import("../src/steps/agent-dir.mjs");
  const { readFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const settings = (chatTemplateKwargs) => ({
    reasoning: true, thinkingFormat: "chat-template", chatTemplateKwargs,
    contextWindow: 1024, maxTokens: 16, temperature: 1, topP: 1, topK: 1, minP: 0,
    presencePenalty: 0, repeatPenalty: 1, frequencyPenalty: 0, dryMultiplier: 0, dryAllowedLength: 0,
  });
  const entryFor = (chatTemplateKwargs) => {
    const dir = mkdtempSync(join(tmpdir(), "agentdir-"));
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      writeAgentDir({ model: "m", baseUrl: "http://x/v1", apiKeyEnv: "K", settings: settings(chatTemplateKwargs) });
      return JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).providers.local.models[0];
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  };

  assert.deepEqual(
    entryFor({ enable_thinking: true }).compat.chatTemplateKwargs,
    { enable_thinking: true },
    "the kwargs must reach the model entry",
  );
  assert.equal(entryFor({}).compat.chatTemplateKwargs, undefined, "an empty object is omitted, not sent as {}");
});

// A repository cannot choose how the box loads its models, nor what contains it. Both are the deployment's, and both are
// asserted where the decision is made rather than by reading the code: the plan takes no repository config at all, and the
// loader is a property of the deployment's backend.
test("the fence and the loader come from the deployment, not the checkout", async () => {
  const { planFence } = await import("../src/steps/plan.mjs");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "trust-"));
  const paths = { workspace: dir, io: dir, agentDir: dir, findingsFile: join(dir, "f.jsonl"), argv: ["pi"] };

  // The only fence inputs are the deployment's boundary and the runtime this host has. There is no argument a repository's
  // config could arrive in - the signature is the guarantee.
  assert.deepEqual(Object.keys(planFence({ ...paths, boundary: "bwrap", available: { bwrap: true } })).sort(), ["argv", "childEnv", "file"]);
  assert.throws(() => planFence({ ...paths, boundary: "none" }), /boundary must be "gvisor" or "bwrap"/);

  // The loader kind comes from the deployment's backend, and a repository block naming one gets nothing.
  const config = loadConfig(repoWith({ loader: { kind: "tiiny" } }), { warn: false });
  assert.equal(config.loader, undefined, "a loader in a pull request's config is not carried");
});

// A finding held until the end has to be re-derived every turn, because reasoning is not carried between turns
// (chatTemplateKwargs.preserve_thinking is off). The trace that showed this re-thought six findings three times each.
test("the prompt files each finding as it is confirmed, not at the end", async () => {
  const { buildPrompt } = await import("../src/lib/prompt.mjs");
  const prompt = buildPrompt({ baseRef: "origin/main", touched: ["a.ts"], stats: { total: { added: 1, removed: 0 }, perFile: [] } });

  assert.match(prompt, /as soon as you have confirmed it/);
  assert.ok(!/Report once, at the end/.test(prompt), "the instruction that made the model carry findings is gone");
  assert.match(prompt, /list_findings/, "and it is told to ask the file rather than remember");
});

// The documented defaults and the shipped defaults are one contract, and they drifted: the docs said `thinking: "low"` and
// `maxTokens: 65536` long after the code said "high" and 0. A reader configuring a review from that table got different
// behaviour than the table described. Parsed from the table itself, so a doc edit cannot quietly disagree with the code.
test("the documented defaults are the shipped defaults", () => {
  const doc = readFileSync(join(import.meta.dirname, "..", "docs", "configuration.md"), "utf8");
  const from = doc.indexOf("## Repository:");
  const section = doc.slice(from, doc.indexOf("\n## ", from) === -1 ? doc.length : doc.indexOf("\n## ", from));
  const rows = section
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map((line) => line.split("|").slice(1, 3).map((cell) => cell.trim().replace(/`/g, "")))
    // `(off)` and friends are prose about a number, so the number is what is compared.
    .map(([key, value]) => [key, value.replace(/\s*\(.*\)$/, "").trim()]);

  const defaults = defaultConfig();
  const rendered = (value) => (typeof value === "string" ? `"${value}"` : JSON.stringify(value));
  let checked = 0;
  for (const [key, value] of rows) {
    if (!(key in defaults)) continue;
    if (value === "" || value === "—" || value.startsWith("see below")) continue;
    assert.equal(rendered(defaults[key]), value, `${key}: docs say ${value}, the code says ${rendered(defaults[key])}`);
    checked += 1;
  }
  assert.ok(checked >= 8, `expected the table to describe the repo settings, matched ${checked}`);

  // And the other direction: a row for a key the code no longer has is a promise nothing keeps.
  for (const [key] of rows) {
    if (key === "modelSettings") continue;
    assert.ok(key in defaults || key === "enabled", `docs/configuration.md documents ${key}, which config.mjs does not have`);
  }
});

// The whitelist drops what the schema does not have, which is right and silent - and silence is how a typo runs at a default
// for months. It says so when asked to; a caller that has already reported the same file - the review child, whose parent
// loaded it to freeze the posting policy - asks for silence, because a module-level guard cannot cross a process boundary.
test("an unknown key is reported when asked, and not carried", () => {
  const dir = mkdtempSync(join(tmpdir(), "unknown-"));
  writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({ rules: ["README.md"], maxTurn: 30, severityFloor: "medium" }));

  const said = [];
  const real = console.error;
  console.error = (...args) => said.push(args.join(" "));
  try {
    const config = loadConfig(dir);
    assert.equal(config.rules, undefined, "a key the schema does not have is not carried into the run");
    assert.equal(config.maxTurn, undefined, "including a typo of one it does have");
    assert.equal(config.severityFloor, "medium", "the keys it does have still apply");
    loadConfig(dir, { warn: false });
  } finally {
    console.error = real;
  }

  assert.equal(said.length, 1, `one line when asked, none when told to be quiet: ${JSON.stringify(said)}`);
  assert.match(said[0], /ignoring unknown key\(s\) rules, maxTurn/);
});
