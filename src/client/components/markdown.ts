import { Predicate } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { Library } from "../../shared/contract";
import { isRegular, libraryIndex, putioUrl, resolve } from "../domain/library";
import type { Index } from "../domain/library";

const processor = unified().use(remarkParse).use(remarkGfm);
const SAFE_URL = /^(https?:|mailto:)/i;
const PARAGRAPH = "m-0 max-w-[64ch] text-pretty text-fg";
const CELL = "border-b border-line py-1 pe-4 text-start";

type H<M> = Html.H<M>;

type Child<M> = View.Content<M> | string;

const children = <M>(
  h: H<M>,
  node: { children: ReadonlyArray<Nodes> },
  files: Index | null,
): Array<Child<M>> => node.children.map((c) => render(h, c, files));

function render<M>(h: H<M>, node: Nodes, files: Index | null): Child<M> {
  switch (node.type) {
    case "text":
    case "html":
      return node.value;
    case "inlineCode": {
      const chip =
        "rounded-md bg-raised px-1.5 py-px font-mono text-mono text-fg-strong box-decoration-clone";

      const found = files ? resolve(files, node.value) : null;
      const hit = found && isRegular(found) ? found : null;

      return hit
        ? h.a
            .attrs({
              href: putioUrl(hit.id),
              target: "_blank",
              rel: "noopener noreferrer",
              title: `${hit.path} · open on put.io`,
            })
            .class(
              chip,
              "inline-flex max-w-full align-bottom no-underline transition-colors duration-160 hover:text-accent",
            )
            .children(
              h.code
                .class("max-w-[36ch] truncate border-0! bg-transparent! p-0! text-inherit!")
                .children(hit.name),
              h.span
                .class("ms-1 flex-none text-[12px] text-fg-3")
                .attr("aria-hidden", "true")
                .children("↗"),
            )
        : h.code.class(chip).children(node.value);
    }

    case "code":
      return h.pre
        .class(
          "m-0 overflow-x-auto rounded-xl border border-line bg-sunk p-3.5 text-mono leading-normal",
        )
        .children(h.code(node.value));
    case "paragraph":
      return h.p.class(PARAGRAPH).children(children(h, node, files));
    case "strong":
      return h.strong.class("font-semibold text-fg-strong").children(children(h, node, files));
    case "emphasis":
      return h.em(children(h, node, files));
    case "delete":
      return h.del(children(h, node, files));
    case "break":
      return h.br;
    case "link":
      return SAFE_URL.test(node.url.trim())
        ? h.a
            .attrs({ href: node.url, target: "_blank", rel: "noopener noreferrer nofollow" })
            .class(
              "underline decoration-fg-4 underline-offset-3 transition-colors duration-160 hover:text-accent",
            )
            .children(children(h, node, files))
        : h.span(children(h, node, files));
    case "image":
      return node.alt ?? "";
    case "heading":
      return h.p.class("m-0 mt-1 font-semibold text-fg-strong").children(children(h, node, files));
    case "list": {
      const items = node.children.map((item) =>
        h.li.class(Predicate.isBoolean(item.checked) && "list-none").children(
          Predicate.isBoolean(item.checked) && (item.checked ? "☑ " : "☐ "),
          item.children.map((c) =>
            c.type === "paragraph" && !node.spread
              ? h.span(children(h, c, files))
              : render(h, c, files),
          ),
        ),
      );

      return node.ordered
        ? h.ol
            .class("m-0 grid max-w-[64ch] text-fg list-decimal gap-1 ps-6 marker:text-fg-3")
            .children(items)
        : h.ul
            .class("m-0 grid max-w-[64ch] gap-1 ps-5 text-fg list-disc marker:text-fg-4")
            .children(items);
    }

    case "blockquote":
      return h.blockquote
        .class("m-0 grid gap-2 border-s border-line-strong ps-3 text-fg-2")
        .children(children(h, node, files));
    case "thematicBreak":
      return h.hr.class("w-full border-0 border-t border-line");
    case "table":
      return h.div
        .class("overflow-x-auto [overflow-wrap:normal]")
        .children(
          h.table
            .class("border-collapse text-meta tabular-nums")
            .children(
              h.tbody(
                node.children.map((row, r) =>
                  h.tr(
                    row.children.map((cell) =>
                      r === 0
                        ? h.th
                            .class(CELL, "text-[12px] font-normal text-fg-3")
                            .children(children(h, cell, files))
                        : h.td.class(CELL).children(children(h, cell, files)),
                    ),
                  ),
                ),
              ),
            ),
        );
    default:
      return "children" in node
        ? h.span(children(h, node, files))
        : "value" in node
          ? String(node.value)
          : "";
  }
}

const caret = <M>(h: H<M>) => h.span.class("caret ms-0.5").attr("aria-hidden", "true");

/** `streaming` puts a blinking caret after the last word while the text still grows. */
export const renderMarkdown = <M>(
  h: H<M>,
  text: string,
  streaming: boolean,
  library: Library | null = null,
) => {
  const files = libraryIndex(library);
  const root: Root = processor.parse(text);
  const nodes = children(h, root, files);
  const last = root.children.at(-1);

  if (streaming) {
    if (last?.type === "paragraph")
      nodes[nodes.length - 1] = h.p.class(PARAGRAPH).children(children(h, last, files), caret(h));
    else nodes.push(caret(h));
  }

  return h.div
    .class("grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2.5 [overflow-wrap:anywhere]")
    .children(nodes);
};
