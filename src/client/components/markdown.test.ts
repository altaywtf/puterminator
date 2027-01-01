import { Effect, Schema } from "effect";
import { Html, HtmlServer } from "effect/ui/html";
import { describe, expect, it } from "vite-plus/test";
import { FileFlag, Library } from "../../shared/contract";
import { renderMarkdown } from "./markdown";

const Markdown = Html.component({
  name: "Markdown",
  props: Schema.Struct({
    text: Schema.String,
    streaming: Schema.Boolean,
    library: Schema.NullOr(Library),
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => renderMarkdown(h, h.props.text, h.props.streaming, h.props.library),
});

const render = async (text: string, streaming = false, library: Library | null = null) =>
  (
    await Effect.runPromise(
      HtmlServer.renderToHtml(Markdown, { text, streaming, library }).pipe(Effect.scoped),
    )
  ).html;

const textOf = (html: string) =>
  html
    .replaceAll(/<[^>]*>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);

describe("renderMarkdown", () => {
  it("keeps raw HTML as text", async () => {
    const html = await render("Raw <img src=x onerror=alert(1)> here");
    expect(html).not.toMatch(/<img/);
    expect(textOf(html)).toContain("<img src=x onerror=alert(1)>");
  });

  it("links only http, https and mailto", async () => {
    expect(
      hrefs(
        await render(
          "[a](javascript:alert(1)) [b](https://put.io) [c](data:text/html,x) [d](mailto:x@y.z)",
        ),
      ),
    ).toEqual(["https://put.io", "mailto:x@y.z"]);
  });

  it("does not treat colons as directives", async () => {
    expect(textOf(await render("at 10:30, ratio a:b"))).toBe("at 10:30, ratio a:b");
  });

  it("puts the streaming caret inside the last paragraph", async () => {
    expect((await render("one\n\ntwo", true)).replaceAll(/<!--[^>]*-->/g, "")).toMatch(
      /<p[^>]*>two<span class="caret[^"]*"[^>]*><\/span><\/p><\/div>$/,
    );
  });

  it("links inline code that names one scanned file, and leaves the rest as code", async () => {
    const lib = {
      rootId: 0,
      rootName: "Your Files",
      files: [
        [1, 0, "Movies", 9, FileFlag.folder],
        [2, 1, "Haze.mkv", 9, FileFlag.video],
      ],
    } satisfies Library;

    const html = await render("keep `Haze.mkv`, not `Alvex.mkv`", false, lib);
    expect(hrefs(html)).toEqual(["https://app.put.io/files/2"]);
    expect(textOf(html)).toContain("Alvex.mkv");
  });
});
