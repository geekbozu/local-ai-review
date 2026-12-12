// Which open pull requests need a review.
//
// Pure: given what GitHub said and what the ledger remembers, this returns the work to do. Everything that decides
// scope lives here so it can be tested without a network, and so the answer to "why was that PR not reviewed" is one
// function.

const ageMinutes = (iso) => (Date.now() - Date.parse(iso)) / 60000;

export function decide({ repo, pulls, ledger, trust, maxAgeMinutes, dryRun = false }) {
  const queue = [];
  const skipped = [];
  for (const pull of pulls) {
    const skip = (reason) => skipped.push({ number: pull.number, reason });
    if (pull.state && pull.state !== "open") {
      skip("not open");
      continue;
    }
    if (pull.draft) {
      skip("draft");
      continue;
    }
    const sha = pull.head?.sha;
    if (!sha) {
      skip("no head commit");
      continue;
    }
    // A fork is somebody else's code. The allowlist is the other half of the same idea: review people you trust.
    // Fails closed: GitHub answers head.repo: null for a fork whose repository was deleted, and the old test skipped
    // only when a name was present, which let exactly that case through.
    if (trust.sameRepo && (pull.head.repo?.full_name || "").toLowerCase() !== repo.toLowerCase()) {
      skip("from a fork");
      continue;
    }
    // GitHub logins are case-insensitive, and the mention path already compares them that way.
    if (trust.authors.length && !trust.authors.map((a) => a.toLowerCase()).includes(String(pull.user?.login || "").toLowerCase())) {
      skip(`author ${pull.user?.login} not allowed`);
      continue;
    }
    if (ledger.done(repo, pull.number, sha)) {
      skip("already reviewed at this commit");
      continue;
    }
    // A dry run reviewed this commit without posting. It stays reviewed while the deployment is still dry; turning
    // dryRun off makes it eligible again, which is why it is recorded separately from done.
    if (dryRun && ledger.dryAt(repo, pull.number, sha)) {
      skip("reviewed in a dry run");
      continue;
    }
    // A pull request that has been pushed to is current work, however long ago it was opened. The commit guard above already
    // stops a second review of the same commit, so the age bound is only there to leave alone a pull request nobody has
    // touched - and measuring that from `created_at` dropped every long-lived branch: this service's own pull request aged out
    // at twelve hours and stopped being reviewed while it was still being pushed to.
    const touched = pull.updated_at || pull.created_at;
    if (ageMinutes(touched) > maxAgeMinutes) {
      skip(`untouched for ${maxAgeMinutes} minutes`);
      continue;
    }
    queue.push({
      repo,
      pr: pull.number,
      sha,
      title: pull.title || "",
      author: pull.user?.login || "",
      // The default branch is a property of the repository, not a constant: fetching refs/heads/main on a repository
      // that uses another name fails the fetch, and that failure aborted the whole poll for every repository.
      base: pull.base?.ref || "main",
    });
  }
  return { queue, skipped };
}
