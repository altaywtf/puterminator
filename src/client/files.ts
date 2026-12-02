import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { FileFlag } from "../shared/contract";
import { has, isFolder, isRegular, libraryIndex, putioUrl } from "./library";
import type { Index, Node } from "./library";
import { Mount } from "effect/ui";
import { AttachHls, Message, PLAYER_CLOSE_ID, PLAYER_ID, treeNodeId } from "./main";
import type { Model } from "./main";
import { bytes, isPlayable } from "./cards";
import { fmt, size } from "./steps";

type H = Html.H<Message>;

type El = View.Content<Message>;

const TREE_CAP = 300;

const putioLink = (h: H, n: Node): El =>
  isRegular(n)
    ? h.a.attr("href", putioUrl(n.id)).attr("target", "_blank").attr("rel", "noopener noreferrer").class("hit text-fg-4 transition-colors duration-160 hover:text-fg").attr("aria-label", `open ${n.name} on put.io`).attr("title", "open on put.io").children("↗")
    : h.span;

const treeRow = (h: H, model: Model, ix: Index, n: Node, prefix: string, last: boolean): Array<El> => {
  const folder = isFolder(n);
  const open = folder && model.treeExpanded.includes(n.id);
  const focused = model.treeFocus === n.id;
  const note = [...(n.junk > 0 ? [`${fmt(n.junk)} junk`] : []), ...(n.unplayed > 0 && folder ? [`${fmt(n.unplayed)} unplayed`] : [])].join(", ");

  const row = h.div.id(treeNodeId(n.id)).attr("role", "treeitem").attr("aria-level", String(n.depth)).attr("aria-expanded", folder ? (open ? "true" : "false") : undefined).attr("tabindex", String(-1)).class(`group grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 px-4 outline-none hover:bg-hover focus-visible:bg-hover ${focused ? "bg-hover shadow-[inset_2px_0_0_var(--accent)]" : ""}`).children(h.button.attr("type", "button").class("flex min-w-0 items-baseline text-start whitespace-pre").on("click", folder ? Message.ToggledTreeNode({ id: n.id }) : Message.RevealedFile({ id: n.id })).children(h.span.class("flex-none text-fg-4/60").attr("aria-hidden", "true").children(`${prefix}${last ? "└─ " : "├─ "}`), h.span.class("flex-none text-fg-4").attr("aria-hidden", "true").children(folder ? (open ? "▾ " : "▸ ") : ""), h.span.class(`min-w-0 truncate ${folder ? "text-fg" : has(n, FileFlag.junk) ? "text-fg-4" : "text-fg-2"}`).children(folder ? `${n.name}/` : n.name), (note ? [h.span.class("ms-2 min-w-0 shrink-[999] truncate text-fg-4 max-[480px]:hidden").children(`# ${note}`)] : [])), h.div.class("flex items-baseline gap-3").children(h.span.class("text-fg-3 tabular-nums").children(isRegular(n) ? bytes(n) : "shared"), (isPlayable(n)
            ? [
                h.button.attr("type", "button").class("hit text-fg-4 transition-colors duration-160 hover:text-accent").attr("aria-label", `play ${n.name}`).attr("title", "play").on("click", Message.OpenedPlayer({ id: n.id, name: n.name })).children("▶"),
              ]
            : []), putioLink(h, n)));

  if (!open) return [row];
  const kids = n.children.map((c) => ix.nodes.get(c)).filter((c) => c !== undefined);
  const inner = `${prefix}${last ? "   " : "│  "}`;
  const allKey = `tree.${n.id}.all`;
  const shown = model.expanded.includes(allKey) ? kids : kids.slice(0, TREE_CAP);

  return [
    row,
    ...shown.flatMap((c, i) => treeRow(h, model, ix, c, inner, i === shown.length - 1 && shown.length === kids.length)),
    ...(shown.length < kids.length
      ? [
          h.button.attr("type", "button").class("px-4 text-start whitespace-pre text-fg-4 transition-colors duration-160 hover:text-accent").on("click", Message.ToggledStep({ key: allKey })).children(`${inner}└─ … ${fmt(kids.length - shown.length)} more`),
        ]
      : []),
  ];
};

/** The last scan as a tree, biggest first, in a drawer over the thread. */
export const treeDrawer = (h: H, model: Model) => {
  const ix = libraryIndex(model.library);

  if (!ix) return [];
  const open = model.treeOpen;
  const tops = ix.top.map((id) => ix.nodes.get(id)).filter((n) => n !== undefined);

  return [
    ...(open
      ? [
          h.button.attr("type", "button").attr("tabindex", String(-1)).attr("aria-label", "close library").class("fixed inset-0 z-20 cursor-default bg-black/60 min-[1180px]:hidden").on("click", Message.ClosedTree()),
        ]
      : []),
    h.aside.attr("aria-label", "library").attr("aria-hidden", (!open ? "true" : "false")).attr("inert", !(open) ? "" : undefined).class(`fixed top-14 right-0 bottom-0 z-30 flex w-[420px] max-w-full flex-col border-s border-t border-line bg-bg shadow-[-16px_0_40px_rgb(0_0_0/0.35)] transition-transform duration-220 ease-snappy ${open ? "translate-x-0" : "translate-x-full"}`).on("keydown", ({ key }) => (key === "Escape" && open ? Message.ClosedTree() : undefined), { preventDefault: true }).children(h.div.class("flex items-baseline gap-3 border-b border-line px-4 py-3 font-mono text-mono").children(h.span.class("min-w-0 grow truncate text-fg-2").children(`$ tree ${ix.rootName}`), h.span.class("flex-none text-fg-4 tabular-nums").children(size(ix.total)), h.button.attr("type", "button").class("hit text-fg-3 hover:text-fg").attr("aria-label", "close library").on("click", Message.ClosedTree()).children("esc")), h.div.attr("role", "tree").attr("aria-label", `${ix.rootName} tree`).class("min-h-0 flex-1 overflow-y-auto overscroll-contain bg-sunk py-2 font-mono text-mono leading-[1.8]").children(tops.flatMap((n, i) => treeRow(h, model, ix, n, "", i === tops.length - 1)))),
  ];
};

/** put.io's HLS stream in an overlay; Escape or the backdrop closes it. */
export const playerView = (h: H, model: Model) => {
  const p = model.player;

  if (!p) return [];

  return [
    h.div.class("fixed inset-0 z-40 grid place-items-center bg-black/80 p-4 max-[520px]:p-0").attr("role", "dialog").attr("aria-modal", "true").attr("aria-label", `playing ${p.name}`).on("keydown", ({ key }) => (key === "Escape" ? Message.ClosedPlayer() : undefined), { preventDefault: true }).children(h.button.attr("type", "button").attr("tabindex", String(-1)).attr("aria-label", "close player").class("absolute inset-0 cursor-default").on("click", Message.ClosedPlayer()), h.div.class("pop relative grid w-full max-w-[960px] overflow-hidden rounded-xl border border-line bg-bg").children(h.div.class("flex items-baseline gap-3 border-b border-line px-4 py-2.5 font-mono text-mono").children(h.span.class("min-w-0 grow truncate text-fg-2").attr("title", p.name).children(`▶ ${p.name}`), h.a.attr("href", putioUrl(p.id)).attr("target", "_blank").attr("rel", "noopener noreferrer").class("hit text-fg-3 hover:text-fg").children("put.io ↗"), h.button.attr("type", "button").id(PLAYER_CLOSE_ID).class("hit text-fg-3 hover:text-fg").attr("aria-label", "close player").on("click", Message.ClosedPlayer()).children("esc")), h.div.class("relative aspect-video bg-black").children(p.failed
                ? [h.p.class("absolute inset-0 m-0 grid place-items-center font-mono text-mono text-fg-2").children("couldn’t load this stream. open it on put.io")]
                : [
                    h.video.id(PLAYER_ID).attr("controls", "").attr("playsinline", "").class("absolute inset-0 size-full").key(p.src ?? "pending").onMount(AttachHls({ src: p.src }).pipe(Mount.map(() => Message.FailedStream({ id: p.id })))),
                    ...(p.src === null ? [h.span.class("absolute inset-0 grid place-items-center font-mono text-mono text-fg-3").children("loading…")] : []),
                  ]))),
  ];
};
