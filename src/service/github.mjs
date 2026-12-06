// Just enough GitHub for a poller: prove who we are, get a token, list open pull requests.
//
// A GitHub App rather than a personal token: the token is minted per installation, lives an hour, and posts as
// `<app>[bot]`. `src/post.mjs` already resolves its own login (`/app`, then `/user`) and `existingMarkers` only trusts
// comments authored by that login, so nothing downstream changes when the identity does.

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const API = "https://api.github.com";

const b64url = (input) => Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Nothing here is a credential: `iat`/`exp` are 9 minutes apart, and a minute in the past to survive a slow clock.
export function appJwt(appId, privateKey, now = Date.now()) {
  const iat = Math.floor(now / 1000) - 60;
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 60 * 9, iss: String(appId) }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKey, "base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

export function github({ appId, keyFile, log = console.error }) {
  const key = readFileSync(keyFile);
  let cached = null; // { token, expiresAt, installation }

  const call = async (path, { method = "GET", token, body, headers = {} } = {}) => {
    const res = await fetch(path.startsWith("http") ? path : `${API}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30000),
    });
    return { status: res.status, ok: res.ok, headers: res.headers, body: res.ok || res.status !== 204 ? await res.text() : "" };
  };

  const installationOf = async (repo) => {
    const res = await call(`/repos/${repo}/installation`, { token: appJwt(appId, key) });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} asking for the installation of ${repo}: ${res.body.slice(0, 160)}`);
    return JSON.parse(res.body).id;
  };

  // Cached until a minute before it dies. A 401 mid-run means the cache lied or the clock did; either way it stops.
  const tokenFor = async (repo) => {
    if (cached && cached.expiresAt - 60_000 > Date.now() && cached.repos.has(repo)) return cached.token;
    const installation = await installationOf(repo);
    const res = await call(`/app/installations/${installation}/access_tokens`, {
      method: "POST",
      token: appJwt(appId, key),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} minting a token: ${res.body.slice(0, 160)}`);
    const { token, expires_at } = JSON.parse(res.body);
    cached = { token, expiresAt: Date.parse(expires_at), repos: (cached?.repos || new Set()).add(repo) };
    log(`[github] minted an installation token for ${repo}, valid until ${expires_at}`);
    return token;
  };

  return {
    tokenFor,
    // Open pull requests, with the ETag kept so a quiet poll costs no rate limit.
    async openPulls(repo, etag = null) {
      const token = await tokenFor(repo);
      const res = await call(`/repos/${repo}/pulls?state=open&per_page=100`, {
        token,
        headers: etag ? { "if-none-match": etag } : {},
      });
      if (res.status === 304) return { notModified: true };
      if (!res.ok) throw new Error(`GitHub answered ${res.status} listing ${repo}'s pull requests: ${res.body.slice(0, 160)}`);
      return { notModified: false, etag: res.headers.get("etag"), pulls: JSON.parse(res.body) };
    },
    // The comment thread and the review are posted by src/post.mjs inside the review container, so the worker only needs
    // a token to hand it.
    token: tokenFor,
  };
}
