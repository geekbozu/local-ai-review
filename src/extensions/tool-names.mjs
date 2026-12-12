// The tools this review files findings through, named once.
//
// `report-finding.js` registers them and `plan.mjs` tells pi which tools exist. Those are two lists that must agree - a
// tool registered but not offered is silently absent, and a tool offered but not registered makes the model call something
// that is not there. They were kept in step by a test that read both files as text, which is how a refactor could break the
// contract without failing anything. One list, imported by both, and a check at registration time.
export const FINDING_TOOLS = ["report_finding", "list_findings", "finish_review"];

// The ending, as a value. `terminate` is what tells the harness to skip the follow-up turn: without it the model is asked
// again after it has concluded, and answers by calling the ending a second time. Kept here, with the names, so a test can
// assert it without the extension's typebox dependency.
export const finishedResult = ({ clean, findings }) => ({
  content: [
    {
      type: "text",
      text: clean ? "review finished: nothing filed, recorded as a clean review" : `review finished with ${findings} finding(s) filed`,
    },
  ],
  details: { clean, findings },
  terminate: true,
});

export const alreadyFinishedResult = () => ({
  content: [{ type: "text", text: "already finished; the review is filed. Stop here." }],
  isError: true,
  terminate: true,
});

export const closedResult = () => ({
  content: [
    { type: "text", text: "the review is finished: finish_review was already called, so these are the findings that get posted" },
  ],
  isError: true,
  terminate: true,
});
