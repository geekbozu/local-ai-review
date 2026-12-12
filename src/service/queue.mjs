// What to do with a mention that arrives while the worker is busy.
//
// One worker, so a request that arrives mid-review cannot run now. It used to be answered "busy" and dropped - and because the
// mention cursor had already moved past the comment, nothing ever retried it. The decision is a value: a mention for the commit
// under review needs nothing, a duplicate is already queued, and anything else waits.
export const sameWork = (a, b) => Boolean(a && b && a.repo === b.repo && a.pr === b.pr && a.sha === b.sha);

export function queueDecision({ current = null, pending = [], item }) {
  if (sameWork(item, current)) return "already-running";
  if (pending.some((queued) => sameWork(queued, item))) return "already-queued";
  return "queue";
}
