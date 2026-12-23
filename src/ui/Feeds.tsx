/**
 * Panels of everyday use: the text editor (and what it kept), the photo
 * viewer and the "move to" dialog.
 */
import { useSignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import {
  describeError,
  downloadFile,
  fetchBlob,
  ignoredProblem,
  keepText,
  moveInto,
  moveIntoProblem,
  nameProblem,
  remoteState,
  saveText,
  unlockFolder,
  unsaved,
} from "../state";
import type { Draft } from "../store/offline";
import { basename, dirname, humanSize, mimeOf, timeAgo } from "./format";
import { IconChevron, IconDownload, IconImage } from "./icons";
import { parentsOf, type Row } from "./listing";
import { Modal } from "./Modal";
import { FormError } from "./Panels";

/** A plain-text editor; saving makes one commit (or a conflict copy if it changed meanwhile). */
export function Editor(props: {
  path: string;
  /** The content's blob id when editing began, null for a new file. */
  baseSha: string | null;
  initial: string;
  /** Text typed before and not saved (the page was closed, the session ended). */
  draft?: string | undefined;
  onClose: () => void;
}) {
  const text = useSignal(props.draft ?? props.initial);
  const saving = useSignal(false);
  const leaving = useSignal(false);
  const dirty = props.draft !== undefined || text.value !== props.initial;
  const save = async () => {
    if (saving.value) return;
    saving.value = true;
    const where = await saveText(props.path, props.baseSha, text.value);
    saving.value = false;
    if (!where) return;
    void keepText(props.path, null, props.draft);
    props.onClose();
  };
  return (
    <Modal
      title={basename(props.path)}
      wide
      onClose={() => {
        // Unsaved text is never dropped on a stray Escape or backdrop tap.
        if (dirty && !leaving.value) leaving.value = true;
        else props.onClose();
      }}
      actions={
        <div class="modal-actions">
          <button
            type="button"
            class="btn primary"
            disabled={saving.value || (!dirty && props.baseSha !== null)}
            onClick={save}
          >
            {saving.value ? "Saving…" : "Save"}
          </button>
        </div>
      }
    >
      {leaving.value && (
        <div class="row discard" role="alert">
          <span>Your changes are not saved.</span>
          <button
            type="button"
            class="btn small danger"
            onClick={() => {
              void keepText(props.path, null, props.draft);
              props.onClose();
            }}
          >
            Discard
          </button>
          <button type="button" class="btn small" onClick={() => (leaving.value = false)}>
            Keep editing
          </button>
        </div>
      )}
      <form
        class="editor"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label class="visually-hidden" for="editor">
          Content of {basename(props.path)}
        </label>
        <textarea
          id="editor"
          autofocus
          spellcheck
          value={text.value}
          // What is typed while it is being saved would not be in it.
          readOnly={saving.value}
          onInput={(e) => {
            const next = e.currentTarget.value;
            text.value = next;
            const same = props.draft === undefined && next === props.initial;
            void keepText(
              props.path,
              same ? null : { baseSha: props.baseSha, text: next },
              props.draft,
            );
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "s") {
              e.preventDefault();
              void save();
            }
          }}
        />
      </form>
      <p class="muted small">
        {dirname(props.path) ? `In ${dirname(props.path)} · ` : ""}⌘S saves. If the file changes on
        another device meanwhile, your text is kept as a conflict copy beside it.
      </p>
    </Modal>
  );
}

/** Text left in the editor without being saved: one button opens it again, to save or discard. */
export function Unsaved(props: { onOpen: (d: Draft) => void }) {
  return (
    <>
      {unsaved.value.map((d) => (
        <section key={d.path} class="card unsaved" aria-label="Text not saved">
          <span>
            <b>{d.path}</b> has text you did not save{" "}
            <span class="muted">({timeAgo(new Date(d.at).toISOString())})</span>
          </span>
          <button type="button" class="btn" onClick={() => props.onOpen(d)}>
            Continue
          </button>
        </section>
      ))}
    </>
  );
}

/** Thumbnails are full images (GitHub makes no smaller ones): only those under this size load. */
export const THUMB_MAX = 8 * 1024 * 1024;

/** An image's thumbnail, loaded once it scrolls into view. */
export function Thumb(props: { row: Row }) {
  const ref = useRef<HTMLDivElement>(null);
  const url = useSignal<string | null>(null);
  const { row } = props;
  useEffect(() => {
    const el = ref.current;
    if (!el || !row.sha || row.size > THUMB_MAX) return;
    let objectUrl: string | null = null;
    let cancelled = false;
    const load = () => {
      void fetchBlob(row.sha as string, mimeOf(row.path)).then(
        (b) => {
          if (cancelled) return;
          objectUrl = URL.createObjectURL(b);
          url.value = objectUrl;
        },
        () => {},
      );
    };
    if (typeof IntersectionObserver === "undefined") load();
    const io =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(
            (entries) => {
              if (entries.some((e) => e.isIntersecting)) {
                io?.disconnect();
                load();
              }
            },
            { rootMargin: "200px" },
          );
    io?.observe(el);
    return () => {
      cancelled = true;
      io?.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [row.sha]);
  return (
    <div class="thumb" ref={ref}>
      {url.value ? (
        <img
          src={url.value}
          alt=""
          draggable={false}
          // A format the browser cannot show (HEIC outside Safari): the icon instead.
          onError={() => {
            url.value = null;
          }}
        />
      ) : (
        <IconImage size={32} />
      )}
    </div>
  );
}

/** Full-screen photos: arrows, keys or a swipe go from one to the next. */
export function Viewer(props: { images: Row[]; start: number; onClose: () => void }) {
  const index = useSignal(props.start);
  const url = useSignal<string | null>(null);
  const error = useSignal<string | null>(null);
  const touch = useRef<number | null>(null);
  const row = props.images[index.value];
  const go = (d: number) => {
    const n = props.images.length;
    index.value = (index.value + d + n) % n;
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") go(1);
      if (e.key === "ArrowLeft") go(-1);
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  useEffect(() => {
    if (!row?.sha) return;
    let objectUrl: string | null = null;
    let cancelled = false;
    url.value = null;
    error.value = null;
    fetchBlob(row.sha, mimeOf(row.path)).then(
      (b) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(b);
        url.value = objectUrl;
      },
      (err) => {
        error.value = describeError(err);
      },
    );
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [row?.sha]);
  if (!row) return null;
  const many = props.images.length > 1;
  return (
    <Modal
      title={row.name}
      wide
      onClose={props.onClose}
      actions={
        <div class="modal-actions">
          <button type="button" class="btn" onClick={() => void downloadFile(row.path)}>
            <IconDownload /> Download
          </button>
        </div>
      }
    >
      <div
        class="viewer"
        onPointerDown={(e) => {
          touch.current = e.clientX;
        }}
        onPointerUp={(e) => {
          const from = touch.current;
          touch.current = null;
          if (from === null || !many) return;
          const dx = e.clientX - from;
          if (Math.abs(dx) > 50) go(dx < 0 ? 1 : -1);
        }}
      >
        {error.value ? (
          <p class="error">{error.value}</p>
        ) : url.value ? (
          <img src={url.value} alt={row.name} draggable={false} />
        ) : (
          <p class="muted">Loading…</p>
        )}
      </div>
      <div class="viewer-bar">
        {many && (
          <button type="button" class="icon-btn flip" aria-label="Previous" onClick={() => go(-1)}>
            <IconChevron />
          </button>
        )}
        <span class="muted small">
          {many ? `${index.value + 1} / ${props.images.length} · ` : ""}
          {humanSize(row.size)}
        </span>
        {many && (
          <button type="button" class="icon-btn" aria-label="Next" onClick={() => go(1)}>
            <IconChevron />
          </button>
        )}
      </div>
    </Modal>
  );
}

/** Asks the passphrase of an encrypted folder this device has no key for yet. */
export function Unlock() {
  const pass = useSignal("");
  const error = useSignal<string | null>(null);
  const pending = useSignal(false);
  return (
    <form
      class="card form unlock"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!pass.value) return;
        pending.value = true;
        error.value = null;
        try {
          await unlockFolder(pass.value);
        } catch (err) {
          error.value = describeError(err);
        } finally {
          pending.value = false;
        }
      }}
    >
      <div>
        <b>This folder is encrypted end to end.</b>{" "}
        <span class="muted">
          Its file names are visible; their contents need the folder's passphrase. This device then
          keeps the key.
        </span>
      </div>
      <label for="passphrase">Passphrase</label>
      <div class="row">
        <input
          id="passphrase"
          type="password"
          autocomplete="current-password"
          value={pass.value}
          onInput={(e) => {
            pass.value = e.currentTarget.value;
          }}
        />
        <button class="btn primary" type="submit" disabled={pending.value || !pass.value}>
          {pending.value ? "Unlocking…" : "Unlock"}
        </button>
      </div>
      {error.value && (
        <p class="error" role="alert">
          {error.value}
        </p>
      )}
    </form>
  );
}

/** Names a new text note, then opens it in the editor. */
export function NewNote(props: {
  dir: string;
  onCreate: (path: string) => void;
  onClose: () => void;
}) {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const value = useSignal(`Note ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.md`);
  const error = useSignal<string | null>(null);
  return (
    <Modal title="New note" onClose={props.onClose}>
      <form
        class="form"
        onSubmit={async (e) => {
          e.preventDefault();
          const name = value.value.trim().replace(/^\/+|\/+$/g, "");
          if (!name) return;
          const path = props.dir ? `${props.dir}/${name}` : name;
          if (remoteState.value?.files.has(path)) {
            error.value = `${name} already exists here.`;
            return;
          }
          // Before the text is written, not when it is saved: the name cannot be changed there.
          const files = [...(remoteState.value?.files.keys() ?? [])];
          error.value =
            nameProblem(remoteState.value, path) ??
            (files.some((p) => p.startsWith(`${path}/`))
              ? `A folder is already named ${name} here.`
              : await ignoredProblem(path));
          if (error.value) return;
          props.onCreate(path);
        }}
      >
        <label for="note-name">Name</label>
        <input
          id="note-name"
          autofocus
          value={value.value}
          spellcheck={false}
          onInput={(e) => {
            value.value = e.currentTarget.value;
          }}
        />
        <FormError text={error.value} />
        <div class="row end">
          <button type="button" class="btn ghost" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" class="btn primary">
            Write
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Where to move the selected items. */
export function MoveTo(props: {
  paths: string[];
  dir: string;
  onClose: () => void;
  /** The move was asked for (closing without it keeps the selection). */
  onMove: () => void;
}) {
  const value = useSignal(props.dir);
  const error = useSignal<string | null>(null);
  const folders = [
    ...new Set([...(remoteState.value?.files.keys() ?? [])].flatMap(parentsOf)),
  ].sort();
  return (
    <Modal
      title={`Move ${props.paths.length} item${props.paths.length === 1 ? "" : "s"}`}
      onClose={props.onClose}
    >
      <form
        class="form"
        onSubmit={(e) => {
          e.preventDefault();
          const dir = value.value.trim().replace(/^\/+|\/+$/g, "");
          error.value = moveIntoProblem(props.paths, dir);
          if (error.value) return;
          props.onMove();
          void moveInto(props.paths, dir);
        }}
      >
        <label for="move-to">To the folder (empty for the top folder)</label>
        <input
          id="move-to"
          list="move-folders"
          autofocus
          value={value.value}
          spellcheck={false}
          autocapitalize="off"
          onInput={(e) => {
            value.value = e.currentTarget.value;
          }}
        />
        <datalist id="move-folders">
          {folders.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
        <FormError text={error.value} />
        <div class="row end">
          <button type="button" class="btn ghost" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" class="btn primary">
            Move
          </button>
        </div>
      </form>
    </Modal>
  );
}
