import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { art } from "./art";
import { toolCard } from "./cards";
import { audit, library } from "./demo";
import logoUrl from "../logo.svg?inline";
import type { Message, Model } from "../main";

type H = Html.H<Message>;

type El = View.Content<Message>;

const WIDE = "mx-auto grid w-full max-w-[72rem] px-5 max-[480px]:px-4";

const signIn = (h: H) =>
  h.a.attr("href", "/auth/login").class("btn btn-primary").children("continue with put.io ↗");

const header = (h: H) =>
  h.header
    .class(`${WIDE} flex! h-14 items-center gap-4`)
    .children(
      h.span
        .class("flex items-center gap-2.5 font-display text-[16px] text-accent")
        .children(
          h.img
            .attr("src", logoUrl)
            .attr("alt", "")
            .attr("width", "22")
            .attr("height", "22")
            .attr("draggable", "false")
            .class("block select-none [image-rendering:pixelated]"),
          "puterminator",
        ),
      h.span.class("grow"),
      h.a
        .attr("href", "/auth/login")
        .class("text-meta text-fg-3 no-underline transition-colors duration-160 hover:text-fg")
        .children("sign in"),
    );

const hero = (h: H) =>
  h.section
    .class(
      `${WIDE} grid-cols-[minmax(0,1fr)_auto] items-center gap-x-12 pt-14 pb-16 max-[860px]:grid-cols-1 max-[480px]:pt-8 max-[480px]:pb-12`,
    )
    .children(
      h.div
        .class("grid gap-7")
        .children(
          h.div.class("min-[861px]:hidden").children(art(h, "idle", 72)),
          h.h1
            .class(
              "m-0 max-w-[18ch] font-display text-[56px] leading-[1.02] font-medium text-fg-strong max-[480px]:text-[36px]",
            )
            .children("clean up your ", h.span.class("text-accent").children("put.io"), " library"),
          h.p
            .class("m-0 max-w-[50ch] text-[17px] text-fg-2 max-[480px]:text-[15px]")
            .children(
              "find duplicates, clear out junk and sort messy downloads into folders your media player understands. review the changes before you run them.",
            ),
          h.div
            .class("grid justify-items-start gap-3")
            .children(
              signIn(h),
              h.p
                .class("m-0 text-meta text-fg-3")
                .children(
                  "AI sees your chat and relevant file details. ",
                  h.a
                    .attr("href", "/privacy")
                    .class("underline underline-offset-2")
                    .children("privacy"),
                ),
            ),
        ),
      h.div.class("me-6 max-[860px]:hidden").children(art(h, "mop", 224)),
    );

const screen = (h: H, children: Array<El>) =>
  h.div
    .class(
      "-mx-5 -mb-4 grid grow content-start overflow-hidden border-t border-line bg-sunk py-2 font-mono text-mono leading-[1.7] max-[480px]:-mx-4",
    )
    .children(children);

const tile = (h: H, span: string, title: string, prompt: string, body: Array<El>) =>
  h.section
    .class(
      `flex flex-col gap-3 overflow-hidden rounded-xl border border-line bg-raised px-5 pt-4 pb-4 max-[480px]:px-4 ${span}`,
    )
    .attr("aria-label", title)
    .children(
      h.h2
        .class("m-0 font-display text-[18px] leading-tight font-medium text-fg-strong")
        .children(title),
      screen(h, [
        h.span
          .class("flex min-w-0 gap-2 px-3 pb-1 text-fg-3")
          .children(
            h.span.class("flex-none text-fg-4").attr("aria-hidden", "true").children("$"),
            h.span.class("truncate").children(prompt),
          ),
        ...body,
      ]),
    );

const diff = (h: H, sign: "-" | "+", text: string) =>
  h.span
    .class(
      `grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 px-3 ${sign === "-" ? "bg-danger/8" : "bg-ok/8"}`,
    )
    .children(
      h.span
        .class(`select-none ${sign === "-" ? "text-danger" : "text-ok"}`)
        .attr("aria-hidden", "true")
        .children(sign),
      h.span.class("min-w-0 [overflow-wrap:anywhere] text-fg").children(text),
    );

const names = (h: H) =>
  tile(h, "", "release names, fixed", "clean up the names in Downloads", [
    diff(h, "-", "Perfect.Hours.2023.1080p.BluRay.x264-QoXT.mkv"),
    diff(h, "+", "Perfect Hours (2023).mkv"),
    diff(h, "-", "Sevenfold.S02E01.1080p.WEB.H264-AmbitiousEel.mkv"),
    diff(h, "+", "Sevenfold - S02E01.mkv"),
  ]);

const tree = (h: H, lines: Array<[branch: string, name: string, folder: boolean]>) =>
  h.div
    .class("grid min-w-0")
    .children(
      lines.map(([branch, name, folder]) =>
        h.span
          .class("flex min-w-0 px-3")
          .children(
            h.span
              .class("flex-none whitespace-pre text-fg-4")
              .attr("aria-hidden", "true")
              .children(branch),
            h.span
              .class(
                `truncate ${name.startsWith("#") ? "text-fg-4" : folder ? "text-fg-2" : "text-fg"}`,
              )
              .children(name),
          ),
      ),
    );

const layout = (h: H) =>
  tile(h, "col-span-2 max-[860px]:col-span-1", "a layout plex can read", "set it up for plex", [
    h.div.class("grid grid-cols-2 gap-y-3 max-[720px]:grid-cols-1").children(
      tree(h, [
        ["", "# before", false],
        ["", "Downloads/", true],
        ["├─ ", "Dunmar.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.H.265-FLAX/", true],
        ["│  └─ ", "Dunmar.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.H.265-FLAX.mkv", false],
        ["└─ ", "The.Badger.S03E01.1080p.WEB.h264-MABEL.mkv", false],
      ]),
      tree(h, [
        ["", "# after", false],
        ["", "Movies/", true],
        ["└─ ", "Dunmar Part Two (2024)/Dunmar Part Two (2024).mkv", false],
        ["", "Series/", true],
        ["└─ ", "The Badger/Season 03/The Badger - S03E01.mkv", false],
      ]),
    ),
  ]);

const score = (h: H, model: Model) =>
  h.div
    .class("grid")
    .children(
      toolCard(
        h,
        { expanded: model.expanded, library, plans: {}, rules: {} },
        { name: "scan_library", key: "landing", id: "landing", output: JSON.stringify(audit) },
        false,
      ) ?? h.span,
    );

const examples = (h: H, model: Model) =>
  h.section
    .class(`${WIDE} pb-20`)
    .attr("aria-label", "examples")
    .children(
      h.div
        .class("grid grid-cols-2 gap-4 max-[860px]:grid-cols-1")
        .children(score(h, model), names(h), layout(h)),
    );

const FOOTER_LINK = "text-fg-3 underline decoration-fg-4 underline-offset-2 hover:text-fg";

const outro = (h: H) =>
  h.footer
    .class(
      `${WIDE} gap-2 border-t border-line pt-8 pb-[max(40px,env(safe-area-inset-bottom))] text-meta text-fg-4`,
    )
    .children(
      h.p
        .class("m-0 max-w-[72ch]")
        .children(
          "a uinaf side project, not an official put.io app. AI is involved, so use it at your own risk.",
        ),
      h.p
        .class("m-0 flex flex-wrap gap-x-4 gap-y-1")
        .children(
          h.a.attr("href", "/privacy").class(FOOTER_LINK).children("privacy and disclaimer"),
          h.a
            .attr("href", "https://github.com/altaywtf/puterminator")
            .class(FOOTER_LINK)
            .children("open source on GitHub"),
          h.a.attr("href", "mailto:dev@uinaf.dev").class(FOOTER_LINK).children("dev@uinaf.dev"),
        ),
    );

export const landingView = (h: H, model: Model) =>
  h.div
    .class("h-dvh overflow-y-auto bg-bg text-fg")
    .children(header(h), h.main(hero(h), examples(h, model), outro(h)));
