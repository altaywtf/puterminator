import { Effect, Schema } from "effect";
import type { PutioSdkContext } from "@putdotio/sdk";
import type { Change, Plan, Question, Run } from "../../shared/actions";
import {
  createFolder,
  moveFile,
  PutioFailed,
  renameFile,
  restoreFile,
  stepMessage,
  trashFile,
} from "../library/putio";
import type { PutioError } from "../library/putio";
import { stemOf } from "../library/audit";
import type { WalkedFile } from "../library/tree";

export const MAX_CHANGES = 200;
const MAX_MEDIA_RENAMES = 1000;

export const ProposeInput = Schema.Struct({
  title: Schema.String.annotate({ description: "short, lowercase, e.g. 'clean up Downloads'" }),
  changes: Schema.Array(
    Schema.Struct({
      op: Schema.Literals(["trash", "rename", "move"]),
      path: Schema.String.annotate({
        description: "the file or folder, as scan and search return it, e.g. '/Downloads/x.nfo'",
      }),
      to: Schema.NullOr(Schema.String).annotate({
        description:
          "trash: null. rename: the new name. move: the new full path, e.g. '/Movies/Haze (1995)'",
      }),
    }),
  ),
});

export type ProposeInput = typeof ProposeInput.Type;

export const AskInput = Schema.Struct({
  prompt: Schema.String,
  multi: Schema.Boolean.annotate({ description: "true when several answers can apply" }),
  options: Schema.Array(
    Schema.Struct({ label: Schema.String, detail: Schema.NullOr(Schema.String) }),
  ),
});

export type AskInput = typeof AskInput.Type;

/** A plan as the server keeps it: what the card shows, the put.io ids it acts on, and each file's folder id
    when it was proposed, so undo can put it back. */
export type StoredPlan = {
  plan: Plan;
  ids: Record<string, number>;
  parents: Record<string, number>;
};

export const cleanPath = (path: string) => `/${path.trim().replaceAll(/^\/+|\/+$/g, "")}`;
export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
export const joinPath = (folder: string, name: string) => `${folder.replace(/\/$/, "")}/${name}`;
export const videoOf = (changeId: string) => changeId.replace(/s\d+$/, "");
export const pathKey = (path: string) => path.normalize("NFC").toLowerCase();

export const resolveEntry = (
  snapshot: ReadonlyArray<WalkedFile>,
  path: string,
): { error: string } | { entry: WalkedFile | undefined } => {
  const exact = snapshot.filter((f) => f.path === path);
  const key = pathKey(path);
  const matches = exact.length ? exact : snapshot.filter((f) => pathKey(f.path) === key);

  return matches.length > 1
    ? { error: `${path} is ambiguous. Use the exact path from the snapshot.` }
    : { entry: matches[0] };
};

const badName = (name: string) =>
  name.trim() === "" || name.includes("/") || name.length > 255 || name === "." || name === "..";

/** Every change must name a file in the snapshot, once, and say something valid about it. Errors go back to the model. */
export const validatePlan = (
  snapshot: ReadonlyArray<WalkedFile>,
  input: ProposeInput,
  id: string,
  source: "standard" | "mediaRenames" = "standard",
): StoredPlan | { error: string } => {
  if (input.changes.length === 0) return { error: "A plan needs at least one change." };

  const bulk = source === "mediaRenames" && input.changes.every((c) => c.op === "rename");

  if (!bulk && input.changes.length > MAX_CHANGES)
    return { error: `At most ${MAX_CHANGES} changes per plan; split it.` };

  const tooLarge = {
    error: "Too many renames for one receipt. Ask the user which folder to plan first.",
  };

  if (bulk && input.changes.length > MAX_MEDIA_RENAMES) return tooLarge;
  const byPath = new Map(snapshot.map((f) => [f.path, f]));
  const taken = takenIn(snapshot);
  const seen = new Set<number>();
  const changes: Array<Change> = [];
  const ids: Record<string, number> = {};
  const parents: Record<string, number> = {};
  const problems: Array<string> = [];
  input.changes.forEach((c, i) => {
    const path = cleanPath(c.path);
    const f = byPath.get(path);

    if (!f) return void problems.push(`${path}: not in the snapshot`);

    if (seen.has(f.id)) return void problems.push(`${path}: appears twice`);
    seen.add(f.id);
    let to: string | null = null;

    if (c.op === "rename") {
      const name = (c.to ?? "").trim();

      if (badName(name)) return void problems.push(`${path}: rename needs a plain new name`);

      if (name === f.name) return void problems.push(`${path}: already named that`);

      if (taken(joinPath(parentOf(path), name), f.id))
        return void problems.push(`${path}: ${name} already exists there`);
      to = name;
    } else if (c.op === "move") {
      if (!c.to) return void problems.push(`${path}: move needs the new full path`);
      const target = cleanPath(c.to);

      if (target === path) return void problems.push(`${path}: already there`);

      if (target.startsWith(`${path}/`))
        return void problems.push(`${path}: can't move a folder into itself`);

      if (target.split("/").slice(1).some(badName))
        return void problems.push(`${path}: bad target path`);

      if (taken(target, f.id)) return void problems.push(`${target}: already exists`);
      to = target;
    }

    const changeId = `c${i + 1}`;
    ids[changeId] = f.id;

    if (f.parent_id != null) parents[changeId] = f.parent_id;
    const change = { id: changeId, op: c.op, path, to, bytes: c.op === "trash" ? f.size : 0 };
    changes.push(
      f.file_type === "FOLDER"
        ? { ...change, items: snapshot.filter((g) => g.path.startsWith(`${path}/`)).length }
        : change,
    );
  });
  problems.push(...conflicts(changes));

  if (problems.length > 0)
    return { error: `Fix these and propose again: ${problems.slice(0, 10).join("; ")}` };
  const sidecars = indexSidecars(snapshot);

  const withSubtitles = changes.flatMap((c) => [
    c,
    ...subtitlesFor(sidecars, byPath, taken, c, seen, ids, parents),
  ]);

  if (
    bulk &&
    (withSubtitles.length > MAX_MEDIA_RENAMES ||
      new TextEncoder().encode(JSON.stringify(withSubtitles)).length > 160 * 1024)
  )
    return tooLarge;
  const clashes = conflicts(withSubtitles);

  if (clashes.length > 0)
    return {
      error: `Their subtitles would collide; fix these and propose again: ${clashes.slice(0, 10).join("; ")}`,
    };

  return {
    plan: { id, title: input.title.trim().slice(0, 80) || "changes", changes: withSubtitles },
    ids,
    parents,
  };
};

const takenIn = (snapshot: ReadonlyArray<WalkedFile>) => {
  const byPath = new Map(snapshot.map((f) => [f.path.toLowerCase(), f.id]));

  return (path: string, self: number) => (byPath.get(path.toLowerCase()) ?? self) !== self;
};

const finalPath = (c: Change) =>
  c.op === "rename" ? joinPath(parentOf(c.path), c.to ?? "") : (c.to ?? c.path);

const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

const conflicts = (changes: ReadonlyArray<Change>): Array<string> => {
  const trashed = changes.flatMap((c) => (c.op === "trash" ? [c.path] : []));
  const problems: Array<string> = [];
  const ends = new Set<string>();

  for (const c of changes) {
    const inside = trashed.find((t) => t !== c.path && within(c.path, t));

    if (inside) problems.push(`${c.path}: inside ${inside}, which this plan trashes`);

    if (c.op === "trash") continue;
    const end = finalPath(c);
    const lands = trashed.find((t) => within(end, t));

    if (lands) problems.push(`${end}: lands in ${lands}, which this plan trashes`);

    if (ends.has(end.toLowerCase())) problems.push(`${end}: two changes end there`);
    ends.add(end.toLowerCase());
  }

  return problems;
};

const SUBTITLE = /^((?:[._ -][a-z]{2,8})*\.(?:srt|sub|idx|ass|ssa|vtt))$/i;

export const indexSidecars = (snapshot: ReadonlyArray<WalkedFile>) => {
  const folders = new Map<WalkedFile["parent_id"], Array<WalkedFile>>();

  for (const f of snapshot) {
    if (!SUBTITLE.test(f.name.slice(stemOf(f.name).length))) continue;
    folders.set(f.parent_id, []);
  }

  for (const f of snapshot) folders.get(f.parent_id)?.push(f);

  return (video: WalkedFile) => {
    const siblings = folders.get(video.parent_id);

    return siblings ? sidecarsOf(siblings, video) : [];
  };
};

const subtitlesFor = (
  sidecars: ReturnType<typeof indexSidecars>,
  byPath: Map<string, WalkedFile>,
  taken: (path: string, self: number) => boolean,
  c: Change,
  seen: Set<number>,
  ids: Record<string, number>,
  parents: Record<string, number>,
): Array<Change> => {
  const video = byPath.get(c.path);

  if (!video || video.file_type !== "VIDEO" || c.op === "trash" || !c.to) return [];
  const stem = stemOf(video.name);
  const target = finalPath(c);
  const newStem = stemOf(nameOf(target));
  const folder = parentOf(target);

  return sidecars(video)
    .filter((f) => !seen.has(f.id))
    .flatMap((f, k) => {
      const name = newStem + f.name.slice(stem.length);

      if ((c.op === "rename" && name === f.name) || taken(joinPath(folder, name), f.id)) return [];
      seen.add(f.id);
      const id = `${c.id}s${k + 1}`;
      ids[id] = f.id;

      if (f.parent_id != null) parents[id] = f.parent_id;

      return [
        {
          id,
          op: c.op,
          path: f.path,
          to: c.op === "rename" ? name : joinPath(folder, name),
          bytes: 0,
        },
      ];
    });
};

/** Subtitle files beside a video that are named after it, like `Haze.eng.srt` next to `Haze.mkv`, matched
    regardless of case. A sibling video with a longer name, like `Haze.Unrated.1080p.mkv`, claims subtitles
    that share its next word, like `Haze.Unrated.en.srt`. When siblings differ from the video only in case,
    only an exact-case match counts; a sibling with the very same name leaves the subtitles to neither. */
export const sidecarsOf = (snapshot: ReadonlyArray<WalkedFile>, video: WalkedFile) => {
  const exact = stemOf(video.name);
  const stem = exact.toLowerCase();

  const siblings = snapshot.flatMap((f) =>
    f.parent_id === video.parent_id && f.file_type === "VIDEO" && f.id !== video.id
      ? [stemOf(f.name)]
      : [],
  );

  const longer = siblings.flatMap((s) => {
    const next = s.toLowerCase().startsWith(stem)
      ? s.slice(stem.length).match(/^[._ -]+[^._ -]+/)?.[0]
      : undefined;

    return next ? [`${stem}${next.toLowerCase()}`] : [];
  });

  const caseRivals = siblings.filter((s) => s.toLowerCase() === stem);

  if (caseRivals.includes(exact)) return [];

  return snapshot.filter((f) => {
    if (f.file_type === "FOLDER" || f.file_type === "VIDEO") return false;
    const name = f.name.toLowerCase();
    const owned = caseRivals.length > 0 ? f.name.startsWith(exact) : name.startsWith(stem);

    return (
      f.parent_id === video.parent_id &&
      f.id !== video.id &&
      owned &&
      SUBTITLE.test(f.name.slice(stem.length)) &&
      !longer.some((l) => name.startsWith(l) && /^[._ -]/.test(name.slice(l.length)))
    );
  });
};

const reroot = (path: string, from: string, to: string) =>
  path.startsWith(`${from}/`) ? [to + path.slice(from.length)] : [];

/** What would stop a stored plan from applying as proposed: a file no longer where the plan saw it, or
    a destination another file now holds. A file may also sit where a folder move or rename in `context`
    took it, either way. With `eitherEnd`, for retry and undo, a file may also sit where its own change puts
    it, since put.io may have made that change already or the snapshot may predate it. */
export const staleChanges = (
  snapshot: ReadonlyArray<WalkedFile>,
  changes: ReadonlyArray<Change>,
  ids: Readonly<Record<string, number>>,
  eitherEnd = false,
  context: ReadonlyArray<Change> = changes,
  undoing = false,
) => {
  const byId = new Map(snapshot.map((f) => [f.id, f]));
  const byPath = new Map(snapshot.map((f) => [f.path.toLowerCase(), f]));
  const subtitles = new Set<string>();

  const shifts = context.flatMap((m): Array<readonly [string, string]> =>
    m.op === "move" || m.op === "rename"
      ? [
          [m.path, finalPath(m)],
          [finalPath(m), m.path],
        ]
      : [],
  );

  const places = (path: string) => [
    path,
    ...shifts.flatMap(([from, to]) => reroot(path, from, to)),
  ];

  return changes.flatMap((c) => {
    const id = ids[c.id] ?? Number.NaN;
    const f = byId.get(id);
    const at = (path: string) => f !== undefined && places(path).includes(f.path);
    const inPlace = at(c.path) || (eitherEnd && c.op !== "trash" && at(finalPath(c)));

    if (c.op !== "restore" && !inPlace) return [`${c.path} moved or is gone`];

    if (!undoing && videoOf(c.id) !== c.id && f?.file_type === "FOLDER")
      return [`${c.path} is a folder`];

    if (c.op === "translate") {
      const target = pathKey(finalPath(c));

      if (subtitles.has(target)) return [`${finalPath(c)} has two sources`];
      subtitles.add(target);
    }

    if (c.op === "trash" || c.op === "restore") return [];

    const taken = places(finalPath(c)).some((p) => {
      const end = byPath.get(p.toLowerCase());

      return end !== undefined && end.id !== id;
    });

    return taken ? [`${finalPath(c)} is taken`] : [];
  });
};

const MAX_TRANSLATIONS = 30;

const subtitleTarget = (video: WalkedFile, language: string) =>
  joinPath(parentOf(video.path), `${stemOf(video.name)}.${language}.srt`);

const MAX_FOLDERS = 30;

export const untranslated = (
  snapshot: ReadonlyArray<WalkedFile>,
  language: string,
  within: string,
) => {
  const prefix = cleanPath(within) === "/" ? "/" : `${cleanPath(within).toLowerCase()}/`;
  const paths = new Set(snapshot.map((f) => f.path.toLowerCase()));
  const folders = new Map<string, { folder: string; videos: number; missing: number }>();

  for (const video of snapshot) {
    if (video.file_type !== "VIDEO" || !video.path.toLowerCase().startsWith(prefix)) continue;
    const folder = parentOf(video.path);
    const row = folders.get(folder) ?? { folder, videos: 0, missing: 0 };

    row.videos += 1;

    if (!paths.has(subtitleTarget(video, language).toLowerCase())) row.missing += 1;
    folders.set(folder, row);
  }

  const missing = [...folders.values()]
    .filter((r) => r.missing > 0)
    .toSorted((a, b) => b.missing - a.missing || a.folder.localeCompare(b.folder));

  return {
    videos: missing.reduce((n, r) => n + r.missing, 0),
    folders: missing.length,
    top: missing.slice(0, MAX_FOLDERS),
  };
};

export const validateTranslation = (
  snapshot: ReadonlyArray<WalkedFile>,
  paths: ReadonlyArray<string>,
  language: string,
  title: string,
  id: string,
): (StoredPlan & { skipped: number }) | { error: string } => {
  if (paths.length === 0) return { error: "Give at least one video or folder." };
  const occupied = new Set(snapshot.map((f) => pathKey(f.path)));
  const changes: Array<Change> = [];
  const ids: Record<string, number> = {};
  const parents: Record<string, number> = {};
  const problems: Array<string> = [];
  const seenVideos = new Set<number>();
  const targets = new Set<string>();
  let skipped = 0;

  const targetOf = (video: WalkedFile) => subtitleTarget(video, language);
  const taken = (to: string) => occupied.has(pathKey(to)) || targets.has(pathKey(to));
  let ambiguous = 0;

  const add = (video: WalkedFile) => {
    const to = targetOf(video);
    const changeId = `c${changes.length + 1}`;

    seenVideos.add(video.id);
    targets.add(pathKey(to));
    ids[changeId] = video.id;

    if (video.parent_id != null) parents[changeId] = video.parent_id;
    changes.push({ id: changeId, op: "translate", path: video.path, to, bytes: 0 });
  };

  for (const raw of paths.map(cleanPath)) {
    const resolved = resolveEntry(snapshot, raw);

    if ("error" in resolved) return resolved;
    const { entry } = resolved;

    if (entry?.file_type === "FOLDER" || raw === "/") {
      const prefix = raw === "/" ? "/" : `${entry?.path}/`;

      const videos = snapshot
        .filter(
          (f) => f.file_type === "VIDEO" && f.path.startsWith(prefix) && !seenVideos.has(f.id),
        )
        .toSorted((x, y) => x.path.localeCompare(y.path));

      const counts = new Map<string, number>();

      for (const video of videos) {
        const key = pathKey(targetOf(video));
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }

      if (videos.length === 0) problems.push(`${raw}: no videos in this folder`);

      for (const video of videos) {
        const to = targetOf(video);

        if (taken(to)) skipped++;
        else if (counts.get(pathKey(to)) !== 1) {
          skipped++;
          ambiguous++;
        } else add(video);
      }

      continue;
    }

    if (!entry || entry.file_type !== "VIDEO") {
      problems.push(`${raw}: not a video or folder in the snapshot`);
      continue;
    }

    if (seenVideos.has(entry.id)) continue;

    if (taken(targetOf(entry))) {
      problems.push(
        `${entry.path}: ${nameOf(targetOf(entry))} already exists or another video in this plan gets it`,
      );
      continue;
    }

    add(entry);
  }

  if (problems.length > 0)
    return { error: `Fix these and propose again: ${problems.slice(0, 10).join("; ")}` };

  if (!changes.length && ambiguous)
    return { error: "Multiple videos would share one subtitle filename. Choose a specific video." };

  if (changes.length === 0)
    return {
      error: `Every video there already has a ${title.replace(/ subtitles$/, "")} subtitle.`,
    };

  if (changes.length > MAX_TRANSLATIONS)
    return {
      error: `That's ${changes.length} videos; propose at most ${MAX_TRANSLATIONS} at a time, e.g. one season.`,
    };

  return { plan: { id, title, changes }, ids, parents, skipped };
};

export const validateQuestion = (input: AskInput, id: string): Question | { error: string } => {
  if (!input.prompt.trim()) return { error: "The question is empty." };

  if (input.options.length < 2 || input.options.length > 6)
    return { error: "Give 2 to 6 options." };

  return {
    id,
    prompt: input.prompt.trim(),
    multi: input.multi,
    options: input.options.map((o, i) => ({
      id: `o${i + 1}`,
      label: o.label.trim(),
      detail: o.detail?.trim() || null,
    })),
  };
};

export const uploadedKey = (changeId: string) => `${changeId}u`;

/** The reverse of every step that may have reached put.io, last first. Each keeps its change id, so it acts on the same file,
    except a translation, whose reverse trashes the uploaded subtitle under `uploadedKey`. */
export const undoChanges = (run: Run): Array<Change> => {
  const done = new Set(
    run.steps
      .filter((s) => s.state === "done" || (s.state === "failed" && s.maybeApplied))
      .map((s) => s.change),
  );

  const reversed = run.changes.filter((c) => done.has(c.id)).reverse();

  const videosFirst = reversed.flatMap((c) =>
    videoOf(c.id) !== c.id && done.has(videoOf(c.id))
      ? []
      : [c, ...reversed.filter((s) => s.id !== c.id && videoOf(s.id) === c.id)],
  );

  return videosFirst.map((c): Change => {
    if (c.op === "trash") return { ...c, op: "restore", to: null };

    if (c.op === "rename")
      return { ...c, path: joinPath(parentOf(c.path), c.to ?? ""), to: nameOf(c.path), bytes: 0 };

    if (c.op === "move") return { ...c, path: c.to ?? c.path, to: c.path, bytes: 0 };

    if (c.op === "translate")
      return { ...c, id: uploadedKey(c.id), op: "trash", path: c.to ?? c.path, to: null };

    return c;
  });
};

/** Folder ids by path for one run: the snapshot's folders, then `known` (undo's original folders), plus any the run creates. */
export const folderIds = (
  snapshot: ReadonlyArray<WalkedFile>,
  rootId: number,
  known: ReadonlyArray<[string, number]> = [],
) => {
  const ids = new Map<string, number>([["/", rootId]]);

  for (const f of snapshot) if (f.file_type === "FOLDER") ids.set(f.path, f.id);

  const folders = new Set(snapshot.flatMap((f) => (f.file_type === "FOLDER" ? [f.id] : [])));

  for (const [path, id] of known) if (folders.has(id) || id === rootId) ids.set(path, id);

  return ids;
};

const currentPath = (folders: Map<string, number>, id: number, fallback: string) =>
  [...folders].find(([, f]) => f === id)?.[0] ?? fallback;

const repath = (folders: Map<string, number>, from: string, to: string) => {
  for (const [path, id] of Array.from(folders)) {
    if (path !== from && !path.startsWith(`${from}/`)) continue;
    folders.delete(path);
    folders.set(to + path.slice(from.length), id);
  }
};

const ensureFolder = (
  folders: Map<string, number>,
  path: string,
): Effect.Effect<number, PutioError, PutioSdkContext> =>
  Effect.suspend(() => {
    const known = folders.get(path);

    if (known !== undefined) return Effect.succeed(known);

    return ensureFolder(folders, parentOf(path)).pipe(
      Effect.flatMap((parent) => createFolder(nameOf(path), parent)),
      Effect.tap((id) => Effect.sync(() => folders.set(path, id))),
    );
  });

/** One approved change as put.io calls. A move that also changes the name renames after moving. */
export const applyChange = (
  change: Change,
  fileId: number,
  folders: Map<string, number>,
): Effect.Effect<void, PutioError, PutioSdkContext> => {
  if (change.op === "trash") return trashFile(fileId).pipe(Effect.asVoid);

  if (change.op === "restore") return restoreFile(fileId).pipe(Effect.asVoid);

  if (change.op === "translate")
    return Effect.fail(
      new PutioFailed({ message: "translations run through translateSubtitle", refused: true }),
    );
  const from = currentPath(folders, fileId, change.path);

  if (change.op === "rename")
    return renameFile(fileId, change.to ?? "").pipe(
      Effect.tap(() =>
        Effect.sync(() => repath(folders, from, joinPath(parentOf(from), change.to ?? ""))),
      ),
      Effect.asVoid,
    );
  const to = change.to ?? "";

  return Effect.gen(function* () {
    const parent = yield* ensureFolder(folders, parentOf(to));
    yield* moveFile(fileId, parent);
    const moved = joinPath(parentOf(to), nameOf(from));
    repath(folders, from, moved);

    if (nameOf(to) !== nameOf(from))
      yield* renameFile(fileId, nameOf(to)).pipe(
        Effect.mapError(
          (e) => new PutioFailed({ message: `moved, but the rename failed: ${stepMessage(e)}` }),
        ),
      );
    repath(folders, moved, to);
  });
};
