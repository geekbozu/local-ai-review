// Which open pull requests need a review.
//
// Pure: given what GitHub said and what the ledger remembers, this returns the work to do. Everything that decides
// scope lives here so it can be tested without a network, and so the answer to "why was that PR not reviewed" is one
// function.

const ageMinutes = (iso) => (Date.now() - Date.parse(iso)) / 60000;

export function decide({ repo, pulls, ledger, trust, maxAgeMinutes }) {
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
    if (trust.sameRepo && pull.head.repo?.full_name && pull.head.repo.full_name.toLowerCase() !== repo.toLowerCase()) {
      skip("from a fork");
      continue;
    }
    if (trust.authors.length && !trust.authors.includes(pull.user?.login)) {
      skip(`author ${pull.user?.login} not allowed`);
      continue;
    }
    if (ledger.done(repo, pull.number, sha)) {
      skip("already reviewed at this commit");
      continue;
    }
    if (ageMinutes(pull.created_at) > maxAgeMinutes) {
      skip(`older than ${maxAgeMinutes} minutes`);
      continue;
    }
    queue.push({ repo, pr: pull.number, sha, title: pull.title || "", author: pull.user?.login || "" });
  }
  return { queue, skipped };
}
