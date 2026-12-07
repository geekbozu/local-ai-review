#!/usr/bin/env node
// Token rates straight from the server, not inferred from turn timings.
//
// llama-server returns `timings` on every chat completion: prompt_per_second for prefill, predicted_per_second for
// decode, measured by the server itself. Deriving rates from wall-clock turn times is what produced an 18 tok/s
// "prefill" figure earlier — the residual included the agent's tool calls, not prefill.
//
// Run it against an IDLE box. A queued request reports the wait as prompt time: measured on a busy device,
// prompt_per_second came back at 15 for a 58-token prompt.
//
//   node tools/tokrate.mjs --base-url http://box.example.internal/v1 --model Qwen/Qwen3.6-35B-A3B-Turbo --loader tiiny
//   node tools/tokrate.mjs --base-url https://swap.example.internal/v1 --model qwen4-35b-a3b-iq2 --loader llama-swap

import { loader } from "../src/steps/loader.mjs";

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const baseUrl = arg("base-url", process.env.AI_REVIEW_BASE_URL);
const key = arg("key", process.env.AI_REVIEW_API_KEY || "local");
const model = arg("model");
if (!baseUrl || !model) {
  console.error("usage: node tools/tokrate.mjs --base-url <url>/v1 --model <id> [--loader tiiny|llama-swap|none]");
  process.exit(2);
}

const WATTS = Number(arg("watts", "45"));
const PER_KWH = Number(arg("per-kwh", "0.25"));
const base = baseUrl.replace(/\/$/, "");

// The same loader the action uses, so this measures a box in the state a review would find it.
const box = loader({ kind: arg("loader", "none"), baseUrl, key });
await box.ensure(model);

// A prompt of known size for prefill. Content does not matter; token count does, and the server reports it.
const filler = Array.from({ length: 400 }, (_, i) => `line ${i + 1}: the quick brown fox jumps over the lazy dog.`).join("\n");

const ask = async (body) => {
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
};

const run = async (label, messages, maxTokens) => {
  const j = await ask({ model, max_tokens: maxTokens, messages, temperature: 0 });
  const t = j.timings || {};
  return {
    label,
    prompt: t.prompt_n ?? j.usage?.prompt_tokens,
    predicted: t.predicted_n ?? j.usage?.completion_tokens,
    prefillTokPerSec: t.prompt_per_second,
    decodeTokPerSec: t.predicted_per_second,
    cachedN: t.cache_n,
  };
};

// Decode: a small prompt so prefill is noise, and enough output tokens for a stable average.
const decode = await run("decode", [{ role: "user", content: "Reply with the word ok, then count to forty in words." }], 400);
// Prefill: the big prompt, one output token, so the number is almost entirely prompt processing.
const prefill = await run("prefill", [{ role: "user", content: `${filler}\n\nReply with the single word ok.` }], 1);

const costPerMillion = (tokPerSec) => {
  if (!tokPerSec) return null;
  const whPerToken = WATTS / 3600 / tokPerSec;
  return (whPerToken * 1e6 / 1000) * PER_KWH;
};

console.log(`\n${model}`);
console.log(`  decode : ${decode.decodeTokPerSec?.toFixed(1)} tok/s   (${decode.predicted} tokens)`);
console.log(`  prefill: ${prefill.prefillTokPerSec?.toFixed(0)} tok/s   (${prefill.prompt} tokens, cached ${prefill.cachedN ?? 0})`);
console.log(`  at ${WATTS} W and $${PER_KWH}/kWh:`);
console.log(`    output $${costPerMillion(decode.decodeTokPerSec)?.toFixed(4)} per 1M`);
console.log(`    input  $${costPerMillion(prefill.prefillTokPerSec)?.toFixed(4)} per 1M`);
