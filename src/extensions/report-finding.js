// The finding tools.
//
// One tool files a finding, and the model names it. Filing the same name again replaces it — so "I worded that badly",
// "that severity is wrong", and "on reflection the two entries are one defect" are all the same call, and there is no
// second tool to learn, no id to carry between turns, and nothing to withdraw. `list_findings` is the only other one:
// names are how a model remembers what it has already said.
//
// Measured reason for the collapse: the previous surface was five tools (report, list, update, withdraw, finish), and
// across nine scored runs the model withdrew nothing and updated nothing while using list once. update_finding and
// withdraw_finding existed to fix a 33-report/33-withdraw loop; the loop is gone because the files are a list the model
// can see, not because a model was ever taught to withdraw.
//
// What deliberately did NOT survive: the hard cap of three findings per file per severity. It fired as an error at the
// fourth and cost a turn to work around. Replacing a name is now the cheap way out of a restatement, so the count is
// reported in the result text and never refused.
//
// The list is held in memory and the JSONL is rewritten on every change, so the poster still reads a file and never the
// model's prose, and the file always reflects the model's current opinion rather than its history.

import { writeFileSync } from "node:fs";
import { FINDING_TOOLS, alreadyFinishedResult, closedResult, finishedResult } from "./tool-names.mjs";
// `typebox` is host-provided: pi maps it for extensions, and its packages doc says explicitly not to list it in dependencies (a
// physical copy bypasses that mapping). The devDependency in package.json exists for the suite, which imports this file outside
// pi. A review that reports a missing npm install in the image is measuring a tree without the host's module mapping.
import { Type } from "typebox";

const SEVERITY = Type.Union(
  [Type.Literal("critical"), Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")],
  { description: "critical = data loss, security bypass, or the feature does not work" },
);

const oneLine = (text, limit) => String(text).replace(/\s+/g, " ").trim().slice(0, limit);

export default function (pi) {
  const out = process.env.AI_REVIEW_FINDINGS;
  if (!out) throw new Error("AI_REVIEW_FINDINGS is not set; the finding tools have nowhere to write");

  // Insertion order is the order the model filed them, so the list reads as the review's shape.
  const items = new Map();
  let finished = false;

  // Rewrite rather than append: a replacement must not leave the superseded version in the file for the poster to read.
  const flush = () =>
    writeFileSync(out, [...items.values()].map((item) => JSON.stringify(item)).join("\n") + (items.size ? "\n" : ""));

  // Two entries are the same defect when they point at the same place at the same severity. Used only to point at the
  // other name — never to refuse a filing, because a model that has to argue with an error spends turns on the harness.
  const identity = (f) => JSON.stringify([f.path, f.line, f.severity]);

  const summary = (item) =>
    `${item.name}  ${item.severity.padEnd(8)} ${String(item.confidence ?? "?").padStart(2)}  ${item.path} — ${oneLine(item.body, 80)}`;

  // terminate, because a refusal is an error and an error invites a retry: a model that called the ending and got "no" will
  // try again, and a run that ends in an argument instead of an ending is spent turns. See finish_review below for the same
  // reason on the success path.
  // Every tool this file registers has to be in the list the plan offers to pi, and nothing else may be. A registered tool
  // that the plan does not name is silently absent; a named tool that is not registered makes the model call nothing.
  const registered = [];
  const register = (spec) => {
    registered.push(spec.name);
    pi.registerTool(spec);
  };

  const closed = () => (finished ? closedResult() : null);

  register({
    name: "report_finding",
    label: "Report finding",
    description:
      "File one review finding, or replace one you filed earlier by using the same name. A name is yours to choose: a " +
      "short label for the defect, like unescaped-label or missing-await. Filing a name that already exists overwrites " +
      "that entry, so fix wording, severity or confidence by filing it again rather than filing a second copy. Give the " +
      "line the defect is on, taken from a tool rather than counted by hand.",
    parameters: Type.Object({
      name: Type.String({
        description: "Short stable label for this defect, e.g. missing-await. Reusing a name replaces that finding.",
      }),
      path: Type.String({ description: "File path exactly as it appears in the diff, e.g. src/services/events.ts" }),
      line: Type.Integer({
        minimum: 1,
        description:
          "The 1-based line in that file as it is after the change, where the defect is. Get it from a tool — grep -n " +
          "prints file:line:, and read shows the numbers — rather than counting: a wrong number puts the comment in the " +
          "wrong place, and this is the only anchor there is.",
      }),
      to: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "Last line, when the defect spans several lines. The comment attaches at `line`.",
        }),
      ),
      severity: SEVERITY,
      confidence: Type.Integer({
        minimum: 0,
        maximum: 10,
        description:
          "How certain you are that this is a real defect, from 0 to 10. 9-10: you traced it in the code in front of " +
          "you and can name the input or path that triggers it. 7-8: very likely, resting on a reasonable assumption " +
          "about code you can see. 5-6: plausible but you could not confirm it. 3-4: a suspicion. 0-2: a guess. Only " +
          "findings at 7 or above are posted, so a low number is not a failure — it is the difference between a " +
          "review and a rumour, and filing an existing name at a low confidence is how you take it back.",
      }),
      body: Type.String({ description: "One or two sentences: what is wrong and what it costs" }),
    }),
    async execute(_toolCallId, params) {
      const shut = closed();
      if (shut) return shut;

      const previous = items.get(params.name);
      items.set(params.name, { ...params, at: Date.now() });
      flush();

      const others = [...items.values()].filter((item) => item.name !== params.name);
      const twin = others.find((item) => identity(item) === identity(params));
      const siblings = others.filter((item) => item.path === params.path && item.severity === params.severity);
      return {
        content: [
          {
            type: "text",
            text:
              (previous
                ? `replaced ${params.name} (${items.size} finding(s) total)`
                : `recorded ${params.name} (${items.size} finding(s) so far; confidence ${params.confidence}/10` +
                  `${params.confidence < 7 ? ", which will not be posted" : ""})`) +
              (twin
                ? `. The same line and severity are already filed as ${twin.name} — if this is that defect, file ${twin.name} ` +
                  `instead and this name will not be posted twice.`
                : "") +
              (siblings.length
                ? `. ${siblings.length} other ${params.severity} finding(s) sit in ${params.path} ` +
                  `(${siblings.map((i) => i.name).join(", ")}). If this is one of them in different words, file that name ` +
                  `instead — three phrasings of one defect read as noise.`
                : ""),
          },
        ],
        details: { name: params.name, replaced: Boolean(previous), recorded: items.size },
      };
    },
  });

  let lists = 0;

  register({
    name: "list_findings",
    label: "List findings",
    description:
      "List every finding recorded so far, with its name and severity. Use this before finishing: the same defect " +
      "stated twice is one defect, and you are the only one who knows they are the same.",
    parameters: Type.Object({}),
    async execute() {
      lists += 1;
      const text = items.size ? [...items.values()].map(summary).join("\n") : "no findings recorded yet";
      // A measured run listed 35 times, reporting and withdrawing the same finding in a circle, and did one read in the
      // whole window: the list had become the thing it was working on instead of the review. It is the same list every
      // time, so past the third read the tool says so, in the result the model actually reads.
      const nudge =
        lists > 3
          ? "\n\nThis is the same list you have already been given. Filing a name and replacing it again is not a " +
            "review: decide once, then finish. If nothing here is a defect you are confident in, finish with clean: true."
          : "";
      return { content: [{ type: "text", text: text + nudge }], details: { count: items.size, lists } };
    },
  });

  // The ending. Without one, a review that analysed correctly and then stopped mid-thought was indistinguishable from a
  // review that concluded there was nothing to say — both are an empty findings file — and the harness counted the first
  // as the second. `clean` is required rather than optional so the empty case is a claim the harness can check.
  register({
    name: "finish_review",
    label: "Finish review",
    description:
      "End the review. Call it once, when you have filed every finding you are confident in, or with clean: true if you " +
      "read the change and there is nothing worth a comment. Nothing after it is posted, so file first.",
    parameters: Type.Object({
      clean: Type.Boolean({
        description: "true only when you are filing nothing; false after you have filed at least one finding",
      }),
    }),
    async execute(_toolCallId, params) {
      if (finished) {
        return alreadyFinishedResult();
      }
      if (params.clean && items.size) {
        return {
          content: [
            {
              type: "text",
              text:
                `${items.size} finding(s) are filed (${[...items.keys()].join(", ")}), so this review is not clean. ` +
                `Call finish_review with clean: false, or file those names at a low confidence if you no longer believe them.`,
            },
          ],
          isError: true,
        };
      }
      finished = true;
      return finishedResult({ clean: params.clean, findings: items.size });
    },
  });

  const missing = FINDING_TOOLS.filter((name) => !registered.includes(name));
  const extra = registered.filter((name) => !FINDING_TOOLS.includes(name));
  if (missing.length || extra.length) {
    throw new Error(
      `report-finding registers [${registered.join(", ")}] but tool-names declares [${FINDING_TOOLS.join(", ")}]: ` +
        `${missing.length ? `missing ${missing.join(", ")}` : `undeclared ${extra.join(", ")}`}`,
    );
  }
}
