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

// GitHub logins are case-insensitive: `owners: ["Acme"]` refusing `acme` is an allowlist that does not allow the account it names.
// Empty owners means every installation, unless the deployment said so explicitly either way.
export function ownerAllowed({ owners = [], allowAnyInstallation = false, account = "" }) {
  if (allowAnyInstallation || !owners.length) return true;
  const allowed = owners.map((owner) => String(owner).toLowerCase());
  return allowed.includes(String(account).toLowerCase());
}

export function github({ appId, keyFile, owners = [], allowAnyInstallation = false, log = console.error }) {
  const key = readFileSync(keyFile);
  // One token per installation: a repo in another org belongs to another installation, and that installation's token is
  // the only one that can read it. A single cached token worked on one account and 404s across two.
  const tokens = new Map(); // installation id -> { token, expiresAt }

  let me = null;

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

  // An App that can be installed anywhere will be installed somewhere by strangers. GitHub offers no allowlist for that,
  // so the service keeps one: a repo whose installation belongs to an account that is not listed is refused before a
  // token is ever minted for it. Empty owners means any installation is served, and `allowAnyInstallation` says so out loud
  // when owners are also named.
  const installationOf = async (repo) => {
    const res = await call(`/repos/${repo}/installation`, { token: appJwt(appId, key) });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} asking for the installation of ${repo}: ${res.body.slice(0, 160)}`);
    const installation = JSON.parse(res.body);
    const account = installation.account?.login ?? "";
    if (!ownerAllowed({ owners, allowAnyInstallation, account })) {
      throw new Error(
        `${repo} belongs to ${account || "an unknown account"}, which is not in owners; refusing to review it`,
      );
    }
    return installation.id;
  };

  // Cached per installation until a minute before it dies. A 401 mid-run means the cache lied or the clock did; either way
  // it stops rather than looping.
  const tokenFor = async (repo) => {
    const installation = await installationOf(repo);
    const held = tokens.get(installation);
    if (held && held.expiresAt - 60_000 > Date.now()) return held.token;
    const res = await call(`/app/installations/${installation}/access_tokens`, {
      method: "POST",
      token: appJwt(appId, key),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} minting a token for installation ${installation}: ${res.body.slice(0, 160)}`);
    const { token, expires_at } = JSON.parse(res.body);
    tokens.set(installation, { token, expiresAt: Date.parse(expires_at) });
    log(`[github] minted a token for installation ${installation} (${repo}), valid until ${expires_at}`);
    return token;
  };

  return {
    tokenFor,
    // The bot's own login, from the App: a comment that mentions it is a request. Cached, because it does not change.
    async botLogin() {
      if (me) return me;
      // /app is an App-level endpoint: it wants the JWT, not an installation token. An installation token gets a 401, which
      // is how the first two attempts at this failed.
      const res = await call("/app", { token: appJwt(appId, key) });
      if (!res.ok) throw new Error(`GitHub answered ${res.status} asking who this App is: ${res.body.slice(0, 120)}`);
      const slug = JSON.parse(res.body).slug;
      // Comments are authored by `slug[bot]`, and the poster compares its own name against that. The bare slug made every
      // comparison fail: de-duplication matched nothing and each review created another anchor.
      me = `${slug}[bot]`;
      return me;
    },

    // The comments on a pull request, newest last. `since` is an ISO time, so a quiet pull request costs one cheap call.
    async issueComments(repo, pr, since = null) {
      const token = await tokenFor(repo);
      const query = `per_page=100${since ? `&since=${encodeURIComponent(since)}` : ""}`;
      const res = await call(`/repos/${repo}/issues/${pr}/comments?${query}`, { token });
      if (!res.ok) throw new Error(`GitHub answered ${res.status} listing comments on ${repo}#${pr}: ${res.body.slice(0, 120)}`);
      return JSON.parse(res.body);
    },

    // Open pull requests, with the ETag kept so a quiet poll costs no rate limit.
    async openPulls(repo, etag = null) {
      const token = await tokenFor(repo);
      const pulls = [];
      let tag = etag;
      for (let page = 1; page <= 10; page += 1) {
        const res = await call(`/repos/${repo}/pulls?state=open&per_page=100&page=${page}`, {
          token,
          headers: tag ? { "if-none-match": tag } : {},
        });
        // The tag only describes the first page; a second page means the listing is not complete and must not be cached.
        if (res.status === 304 && page === 1) return { notModified: true };
        if (!res.ok) throw new Error(`GitHub answered ${res.status} listing ${repo}'s pull requests: ${res.body.slice(0, 160)}`);
        const batch = JSON.parse(res.body);
        pulls.push(...batch);
        if (page === 1) tag = res.headers.get("etag");
        else tag = null;
        if (batch.length < 100) break;
        // A repository with more than a thousand open pull requests is not this service's problem, but the log should say
        // the list was cut rather than let the poller believe it saw everything.
        if (page === 10) log(`[poll] ${repo}: more than 1000 open pull requests; the rest are not polled`);
      }
      return { notModified: false, etag: tag, pulls };
    },
    // The comment thread and the review are posted by the poller itself, so it needs a token - and the review container
    // never gets one.
  };
}
