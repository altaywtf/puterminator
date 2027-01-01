import { Effect, Layer, Match, Schema } from "effect";
import type { View } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { PlanRecord, RuleRecord } from "../../shared/actions";
import { Library } from "../../shared/contract";
import { planCard, questionCard, runCard } from "../components/actions";
import { toolCard } from "../components/cards";
import { Message } from "../main";
import { selectMedia } from "../domain/media-selection";
import { ruleCard } from "../components/rules";
import {
  audits,
  downloadLinks,
  feedbackDrafts,
  folders,
  library,
  plans,
  questions,
  rulePlans,
  rules,
  runs,
  searches,
  undos,
} from "./fixtures";

const Model = Schema.Struct({
  expanded: Schema.Array(Schema.String),
  library: Library,
  plans: Schema.Record(Schema.String, PlanRecord),
  rules: Schema.Record(Schema.String, RuleRecord),
});

type Model = typeof Model.Type;

type H = Html.H<Message>;

type El = View.Content<Message>;

const CASES: Array<{ tool: string; group: string; name: string; output: string }> = [
  ...audits.map(([name, a]) => ({
    tool: "scan_library",
    group: "score",
    name,
    output: JSON.stringify(a),
  })),
  ...folders.map(([name, o]) => ({
    tool: "list_folder",
    group: "folder",
    name,
    output: JSON.stringify(o),
  })),
  ...searches.map(([name, o]) => ({
    tool: "search_files",
    group: "search",
    name,
    output: JSON.stringify(o),
  })),
  ...downloadLinks.map(([name, o]) => ({
    tool: "make_download_links",
    group: "download links",
    name,
    output: JSON.stringify(o),
  })),
  ...feedbackDrafts.map(([name, o]) => ({
    tool: "draft_feedback",
    group: "feedback",
    name,
    output: JSON.stringify(o),
  })),
];

const labelled = (h: H, label: string, card: El) =>
  h.div.class("grid gap-2").children(h.span.class("text-[13px] text-fg-3").children(label), card);

const specimen = (h: H, model: Model, c: (typeof CASES)[number], i: number): El =>
  labelled(
    h,
    `${c.tool} · ${c.name}`,
    toolCard(h, model, { name: c.tool, key: `lab${i}`, id: `lab${i}`, output: c.output }, false) ??
      h.p
        .class("m-0 rounded-2xl border border-dashed border-line p-5 text-[13px] text-fg-4")
        .children("no card: the thread shows only the step line"),
  );

const section = (h: H, title: string, children: Array<El>) =>
  h.section
    .class("grid gap-8")
    .children(
      h.h2.class("m-0 border-b border-line pb-2 text-[13px] font-normal text-fg-3").children(title),
      children,
    );

const actionSections = (h: H, model: Model) => [
  section(
    h,
    "plan",
    plans.map(([name, p]) => labelled(h, `propose_changes · ${name}`, planCard(h, model, p))),
  ),
  section(
    h,
    "question",
    questions.map(([name, q]) => labelled(h, `ask_user · ${name}`, questionCard(h, model, q))),
  ),
  section(
    h,
    "run",
    runs.map(([name, r]) =>
      labelled(h, `apply · ${name}`, runCard(h, model, r, false, { undoable: true })),
    ),
  ),
  section(
    h,
    "undo",
    undos.map(([name, r]) =>
      labelled(h, `undo · ${name}`, runCard(h, model, r, false, { undo: true })),
    ),
  ),
  section(
    h,
    "rule",
    rules.map(([name, r]) => labelled(h, `propose_rule · ${name}`, ruleCard(h, model, r))),
  ),
];

const view = (h: H, model: Model) =>
  h.main.class("h-dvh overflow-y-auto bg-bg text-fg").children(
    h.div.class("mx-auto grid w-full max-w-[calc(46rem+40px)] gap-12 px-5 py-12").children(
      h.h1.class("m-0 font-display text-[28px] font-medium text-accent").children("lab"),
      actionSections(h, model),
      ["score", "folder", "search", "download links", "feedback"].map((group) =>
        section(
          h,
          group,
          CASES.flatMap((c, i) => (c.group === group ? [specimen(h, model, c, i)] : [])),
        ),
      ),
    ),
  );

const Lab = Html.component({ name: "Lab", model: Model, message: Message }).make({
  init: () => ({
    expanded: [...plans, ...questions, ...runs].flatMap(([, , keys]) => keys),
    library,
    plans: rulePlans,
    rules: {},
  }),
  update: ($, message) =>
    Match.value(message).pipe(
      Match.tag("ToggledStep", ({ key }) =>
        $.evolve({
          expanded: (ks) => (ks.includes(key) ? ks.filter((k) => k !== key) : [...ks, key]),
        }),
      ),
      Match.tag("SelectedMedia", (change) =>
        $.evolve({ expanded: (ks) => selectMedia(ks, change) }),
      ),
      Match.tag("RestoredGroup", ({ keys }) =>
        $.evolve({ expanded: (ks) => ks.filter((k) => !keys.includes(k)) }),
      ),
      Match.orElse(() => $.model),
    ),
  view,
});

const root = document.getElementById("root");

if (root) Layer.launch(BrowserHost.mount(Lab, {}, root)).pipe(Effect.runFork);
