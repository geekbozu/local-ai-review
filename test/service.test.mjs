import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appJwt } from "../src/service/github.mjs";
import { decide } from "../src/service/poll.mjs";
import { ledger as openLedger } from "../src/service/ledger.mjs";
import { loadSettings } from "../src/service/settings.mjs";

const pull = (over = {}) => ({
  number: 7,
  state: "open",
  draft: false,
  title: "t",
  created_at: new Date().toISOString(),
  user: { login: "geek" },
  head: { sha: "a".repeat(40), repo: { full_name: "geek/repo" } },
  ...over,
});

const trust = { sameRepo: true, authors: [] };
const freshLedger = () => openLedger(join(mkdtempSync(join(tmpdir(), "ledger-")), "ledger.json"));

test("the app JWT is RS256 over iat/exp, with the app id as issuer", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const [header, payload] = appJwt(12345, privateKey).split(".");
  const decode = (part) => JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
  assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT" });
  const claims = decode(payload);
  assert.equal(claims.iss, "12345", "the app id identifies the app, so it is a string as far as GitHub cares");
  assert.equal(claims.exp - claims.iat, 60 * 9, "nine minutes, the maximum GitHub accepts");
});

test("a PR from a fork is skipped when only this repository is trusted", () => {
  const { queue, skipped } = decide({
    repo: "geek/repo",
    pulls: [pull(), pull({ number: 8, head: { sha: "b".repeat(40), repo: { full_name: "stranger/repo" } } })],
    ledger: freshLedger(),
    trust,
    maxAgeMinutes: 720,
  });
  assert.equal(queue.length, 1);
  assert.equal(skipped[0].reason, "from a fork");
});

test("an author allowlist is the other half of the same rule", () => {
  const { queue, skipped } = decide({
    repo: "geek/repo",
    pulls: [pull(), pull({ number: 8, user: { login: "stranger" } })],
    ledger: freshLedger(),
    trust: { sameRepo: true, authors: ["geek"] },
    maxAgeMinutes: 720,
  });
  assert.equal(queue.length, 1);
  assert.equal(skipped[0].reason, "author stranger not allowed");
});

test("drafts, closed and stale PRs are not reviewed", () => {
  const old = new Date(Date.now() - 1000 * 60 * 60 * 24).toISOString();
  const { queue, skipped } = decide({
    repo: "geek/repo",
    pulls: [pull({ number: 1, draft: true }), pull({ number: 2, state: "closed" }), pull({ number: 3, created_at: old })],
    ledger: freshLedger(),
    trust,
    maxAgeMinutes: 720,
  });
  assert.equal(queue.length, 0);
  assert.deepEqual(skipped.map((s) => s.reason), ["draft", "not open", "older than 720 minutes"]);
});

test("the same commit is reviewed once; a new commit is new work", () => {
  const l = freshLedger();
  const sha = "c".repeat(40);
  assert.equal(decide({ repo: "geek/repo", pulls: [pull({ head: { sha, repo: { full_name: "geek/repo" } } })], ledger: l, trust, maxAgeMinutes: 720 }).queue.length, 1);

  l.start("geek/repo", 7, sha);
  assert.equal(decide({ repo: "geek/repo", pulls: [pull({ head: { sha, repo: { full_name: "geek/repo" } } })], ledger: l, trust, maxAgeMinutes: 720 }).queue.length, 1, "in flight is not done, so a crash is retried");

  l.finish("geek/repo", 7, sha, "reviewed");
  assert.equal(decide({ repo: "geek/repo", pulls: [pull({ head: { sha, repo: { full_name: "geek/repo" } } })], ledger: l, trust, maxAgeMinutes: 720 }).queue.length, 0);

  const next = "d".repeat(40);
  assert.equal(decide({ repo: "geek/repo", pulls: [pull({ head: { sha: next, repo: { full_name: "geek/repo" } } })], ledger: l, trust, maxAgeMinutes: 720 }).queue.length, 1);
});

test("a busy box retries the same commit instead of forgetting it", () => {
  const l = freshLedger();
  const sha = "e".repeat(40);
  l.start("geek/repo", 7, sha);
  l.retry("geek/repo", 7, sha, "the box is serving someone else");
  // decision takes the offered SHA from GitHub, not the ledger, so a retried row is simply not "done"
  assert.equal(l.done("geek/repo", 7, sha), false);
});

test("settings refuse a config that cannot work", () => {
  const dir = mkdtempSync(join(tmpdir(), "svc-"));
  const write = (s) => writeFileSync(join(dir, "service.json"), JSON.stringify(s));
  write({ repos: ["geek/repo"], app: { id: 1 } });
  assert.ok(loadSettings(dir).pollSeconds, "a valid config loads with defaults");

  write({ repos: [], app: { id: 1 } });
  assert.throws(() => loadSettings(dir), /repos must be a non-empty array/);
  write({ repos: ["nope"], app: { id: 1 } });
  assert.throws(() => loadSettings(dir), /is not owner\/name/);
  write({ repos: ["geek/repo"], app: {} });
  assert.throws(() => loadSettings(dir), /app\.id is required/);
});
