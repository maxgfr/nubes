/** Dialogs and side panels of the explorer. */
import { useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import type { CommitInfo } from "../github/client";
import {
  clearFinishedUploads,
  describeError,
  dismissToast,
  downloadFile,
  fetchBlob,
  ignoredProblem,
  isActive,
  locked,
  move,
  moveProblem,
  nameProblem,
  remote,
  remoteState,
  restoreVersion,
  retryUploads,
  saveBlob,
  toast,
  toasts,
  uploads,
} from "../state";
import { deviceName } from "../store/settings";
import {
  canSyncFolder,
  hasPermission,
  type LinkedFolder,
  linkedFolder,
  linkFolder,
  unlinkFolder,
} from "../sync/link";
import { isAppleTouch } from "./drop";
import { basename, dirname, humanSize, kindOf, mimeOf, timeAgo } from "./format";
import { IconDownload, IconHistory, IconPencil } from "./icons";
import { Modal } from "./Modal";

export function Preview(props: {
  path: string;
  onClose: () => void;
  onHistory: () => void;
  /** Opens the editor on the text shown, which is the file's content `sha`. */
  onEdit?: (text: string, sha: string) => void;
}) {
  const f = remoteState.value?.files.get(props.path);
  const url = useSignal<string | null>(null);
  /** With the version it belongs to: a change made elsewhere can arrive while this is open. */
  const loaded = useSignal<{ sha: string; text: string } | null>(null);
  const error = useSignal<string | null>(null);
  const kind = kindOf(props.path);
  useEffect(() => {
    if (!f) return;
    error.value = null;
    let objectUrl: string | null = null;
    let cancelled = false;
    (async () => {
      try {
        if (kind === "other") return;
        if (kind === "text") {
          if (f.size > 2 * 1024 * 1024) return;
          const t = await (await fetchBlob(f.sha)).text();
          if (!cancelled) loaded.value = { sha: f.sha, text: t };
          return;
        }
        const blob = await fetchBlob(f.sha, mimeOf(props.path));
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        url.value = objectUrl;
      } catch (err) {
        if (!cancelled) error.value = describeError(err);
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [f?.sha]);
  if (!f) return null;
  const text = loaded.value?.sha === f.sha ? loaded.value.text : null;
  return (
    <Modal
      title={basename(props.path)}
      wide
      onClose={props.onClose}
      actions={
        <div class="modal-actions">
          {props.onEdit && kind === "text" && text !== null && (
            <button type="button" class="btn ghost" onClick={() => props.onEdit?.(text, f.sha)}>
              <IconPencil /> Edit
            </button>
          )}
          <button type="button" class="btn ghost" onClick={props.onHistory}>
            <IconHistory /> History
          </button>
          <button type="button" class="btn" onClick={() => void downloadFile(props.path)}>
            <IconDownload /> Download
          </button>
        </div>
      }
    >
      <p class="muted small">
        {humanSize(f.size)}
        {dirname(props.path) ? ` · in ${dirname(props.path)}` : ""}
      </p>
      <div class="preview">
        {error.value ? (
          <p class="error">{error.value}</p>
        ) : kind === "image" && url.value ? (
          <img src={url.value} alt={basename(props.path)} />
        ) : kind === "pdf" && url.value ? (
          <iframe src={url.value} title={basename(props.path)} />
        ) : kind === "video" && url.value ? (
          // biome-ignore lint/a11y/useMediaCaption: user files have no captions
          <video src={url.value} controls />
        ) : kind === "audio" && url.value ? (
          // biome-ignore lint/a11y/useMediaCaption: user files have no captions
          <audio src={url.value} controls />
        ) : kind === "text" && text !== null ? (
          <pre>{text}</pre>
        ) : kind === "other" || (kind === "text" && f.size > 2 * 1024 * 1024) ? (
          <p class="muted">No preview for this file. Download it to open it.</p>
        ) : (
          <p class="muted">Loading…</p>
        )}
      </div>
    </Modal>
  );
}

export function History(props: { path: string; onClose: () => void }) {
  const commits = useSignal<CommitInfo[] | null>(null);
  const error = useSignal<string | null>(null);
  const r = remote.value;
  const current = remoteState.value?.files.get(props.path)?.sha;
  useEffect(() => {
    if (!r) return;
    r.history(props.path)
      .then((c) => {
        commits.value = c;
      })
      .catch((err) => {
        error.value = describeError(err);
      });
  }, [props.path]);
  const versionAt = async (c: CommitInfo) => {
    if (!r) return null;
    const sha = await r.versionAt(props.path, c.sha);
    if (!sha) toast(`${basename(props.path)} did not exist in that version`, "error");
    return sha;
  };
  /** Runs a button's action and shows why it failed, if it does. */
  const attempt = async (fn: () => Promise<void>) => {
    error.value = null;
    try {
      await fn();
    } catch (err) {
      error.value = describeError(err);
    }
  };
  return (
    <Modal title={`History of ${basename(props.path)}`} onClose={props.onClose}>
      {error.value && (
        <p class="error" role="alert">
          {error.value}
        </p>
      )}
      {commits.value === null && !error.value && <p class="muted">Loading…</p>}
      {commits.value?.length === 0 && <p class="muted">No history yet.</p>}
      <ul class="history">
        {commits.value?.map((c, i) => (
          <li key={c.sha}>
            <div class="history-main">
              <span class="history-msg">{c.message.split("\n")[0]}</span>
              <span class="muted small">
                {timeAgo(c.date)} · {c.author} · <code>{c.sha.slice(0, 7)}</code>
              </span>
            </div>
            <div class="history-actions">
              <button
                type="button"
                class="btn small"
                onClick={() =>
                  attempt(async () => {
                    const sha = await versionAt(c);
                    if (sha) saveBlob(await fetchBlob(sha), basename(props.path));
                  })
                }
              >
                Download
              </button>
              {!(i === 0 && current) && (
                <button
                  type="button"
                  class="btn small"
                  onClick={() =>
                    attempt(async () => {
                      const sha = await versionAt(c);
                      if (sha) {
                        await restoreVersion(props.path, sha);
                        props.onClose();
                      }
                    })
                  }
                >
                  Restore
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

/** Why the form was refused, under its field. */
export function FormError(props: { text: string | null }) {
  return props.text ? (
    <p class="error" role="alert">
      {props.text}
    </p>
  ) : null;
}

export function Rename(props: { path: string; onClose: () => void }) {
  const value = useSignal(props.path);
  const error = useSignal<string | null>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    const to = value.value.trim().replace(/^\/+|\/+$/g, "");
    if (!to || to === props.path) return props.onClose();
    // Refused here, with what was typed still in the field.
    error.value = moveProblem(props.path, to) ?? (await ignoredProblem(to, props.path));
    if (error.value) return;
    props.onClose();
    await move(props.path, to);
  };
  return (
    <Modal title={`Rename or move ${basename(props.path)}`} onClose={props.onClose}>
      <form class="form" onSubmit={submit}>
        <label for="rename">New path (use / to move it to another folder)</label>
        <input
          id="rename"
          autofocus
          value={value.value}
          spellcheck={false}
          autocapitalize="off"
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
            Rename
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function NewFolder(props: {
  dir: string;
  onCreate: (path: string) => void;
  onClose: () => void;
}) {
  const value = useSignal("");
  const error = useSignal<string | null>(null);
  return (
    <Modal title="New folder" onClose={props.onClose}>
      <form
        class="form"
        onSubmit={(e) => {
          e.preventDefault();
          const name = value.value.trim().replace(/^\/+|\/+$/g, "");
          if (!name) return props.onClose();
          const path = props.dir ? `${props.dir}/${name}` : name;
          const s = remoteState.value;
          error.value =
            nameProblem(s, path) ??
            (s?.files.has(path) ? `A file is already named ${name} here.` : null);
          if (error.value) return;
          props.onCreate(path);
          props.onClose();
        }}
      >
        <label for="folder">Name</label>
        <input
          id="folder"
          autofocus
          value={value.value}
          onInput={(e) => {
            value.value = e.currentTarget.value;
          }}
        />
        <FormError text={error.value} />
        <p class="fine">
          Git keeps no empty folders: it is saved with the first file you put in it.
        </p>
        <div class="row end">
          <button type="button" class="btn ghost" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" class="btn primary">
            Create
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function Confirm(props: {
  title: string;
  body: string;
  action: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal title={props.title} onClose={props.onClose}>
      <p>{props.body}</p>
      <div class="row end">
        <button type="button" class="btn ghost" onClick={props.onClose}>
          Cancel
        </button>
        <button
          type="button"
          class="btn danger"
          onClick={() => {
            props.onClose();
            props.onConfirm();
          }}
        >
          {props.action}
        </button>
      </div>
    </Modal>
  );
}

const STATUS: Record<string, string> = {
  queued: "Waiting",
  hashing: "Checking",
  uploading: "Uploading",
  ready: "Ready",
  committing: "Saving",
  done: "Saved",
  unchanged: "Unchanged",
  skipped: "Skipped",
  pending: "Waiting for the network",
  error: "Failed",
};

export function UploadPanel() {
  const list = uploads.value;
  if (list.length === 0) return null;
  const active = list.filter(isActive);
  const errors = list.filter((u) => u.status === "error");
  const failed = errors.length;
  // What failed comes first: among a thousand rows, it would never be seen.
  const rows = [...errors.slice(0, 200), ...list.filter((u) => u.status !== "error").slice(-200)];
  const waiting = list.filter((u) => u.status === "pending").length;
  return (
    <section class="uploads card" aria-label="Uploads">
      <header>
        <b role="status">
          {active.length > 0
            ? `Uploading ${list.length - active.length}/${list.length}`
            : failed > 0
              ? `${failed} upload${failed === 1 ? "" : "s"} failed`
              : waiting > 0
                ? `Offline: ${waiting} file${waiting === 1 ? "" : "s"} will be sent when back online`
                : "All uploads saved"}
        </b>
        {active.length === 0 && (
          <div class="row">
            {errors.some((u) => u.retry) && (
              <button type="button" class="btn small" onClick={() => void retryUploads()}>
                Try again
              </button>
            )}
            <button type="button" class="btn small ghost" onClick={clearFinishedUploads}>
              Clear
            </button>
          </div>
        )}
      </header>
      <ul>
        {rows.map((u) => (
          <li key={u.id} class={`up up-${u.status}`}>
            <span class="up-name">{u.path}</span>
            <span class="up-status">
              {STATUS[u.status]}
              {u.note ? `: ${u.note}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Toasts() {
  return (
    <div class="toasts" role="status" aria-live="polite">
      {toasts.value.map((t) => (
        <button
          type="button"
          key={t.id}
          class={`toast toast-${t.tone}`}
          onClick={() => dismissToast(t.id)}
        >
          {t.text}
        </button>
      ))}
    </div>
  );
}

const AUTO_MS = 30_000;
/** Files already reported as too large to upload, during this visit. */
const reportedTooLarge = new Set<string>();

/** Two-way sync of a local folder (Chromium desktop only). */
export function FolderSync() {
  const r = remote.value;
  const linked = useSignal<LinkedFolder | null>(null);
  const status = useSignal<string | null>(null);
  const auto = useSignal(false);
  useEffect(() => {
    if (!r) return;
    void linkedFolder(r).then((l) => {
      linked.value = l ?? null;
    });
  }, [r]);
  const run = async (ask: boolean) => {
    const l = linked.value;
    if (!r || !l || status.value || (!ask && locked.value)) return;
    try {
      if (!(await hasPermission(l, ask))) {
        if (ask) toast("nubes needs permission to write in that folder", "error");
        auto.value = false;
        return;
      }
      status.value = "Reading the repository"; // before the wait: one sync at a time
      const { syncFolder } = await import("../sync/folder");
      const res = await syncFolder(r, l, deviceName(), (t) => {
        status.value = t;
      });
      const s = res.plan.summary;
      const n = s.uploads + s.downloads + s.deleteLocal + s.deleteRemote + s.conflicts;
      const big = res.plan.actions.flatMap((a) =>
        a.op === "skip" && a.reason === "tooLarge" ? [a.path] : [],
      );
      // Automatic runs mention a too-large file once; a manual sync, always.
      const fresh = big.filter((p) => ask || !reportedTooLarge.has(p));
      for (const p of big) reportedTooLarge.add(p);
      if (n > 0 || ask)
        toast(
          n === 0
            ? `${l.name} is up to date`
            : `${l.name}: ${s.uploads} up, ${s.downloads} down, ${s.deleteLocal + s.deleteRemote} deleted${s.conflicts ? `, ${s.conflicts} conflict copies` : ""}`,
        );
      if (fresh.length > 0)
        toast(
          `Not uploaded, over GitHub's 100 MB per-file limit: ${fresh.slice(0, 3).map(basename).join(", ")}${fresh.length > 3 ? ` and ${fresh.length - 3} more` : ""}`,
          "error",
        );
      if (res.left.length > 0)
        toast(
          `Changed while it was being synced, left as it is until the next sync: ${res.left.slice(0, 3).join(", ")}${res.left.length > 3 ? ` and ${res.left.length - 3} more` : ""}`,
        );
      linked.value = { ...l };
      if (res.committed || s.downloads > 0) {
        const { refresh } = await import("../state");
        await refresh(true);
      }
    } catch (err) {
      toast(describeError(err), "error");
    } finally {
      status.value = null;
    }
  };
  useEffect(() => {
    if (!auto.value) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void run(false);
    }, AUTO_MS);
    return () => clearInterval(t);
  }, [auto.value]);

  if (!r) return null;
  if (!canSyncFolder()) {
    return isAppleTouch() ? (
      <p class="hint">
        On iPad, add files with <b>Upload</b> or by dragging them from the Files app. Everything you
        add here appears on your other devices.
      </p>
    ) : null;
  }
  const l = linked.value;
  return (
    <section class="folder-sync card">
      {l ? (
        <>
          <div>
            <b>Local folder “{l.name}”</b>
            <span class="muted small">
              {" "}
              ·{" "}
              {l.lastSync
                ? `synced ${timeAgo(new Date(l.lastSync).toISOString())}`
                : "never synced"}
            </span>
          </div>
          <div class="row">
            <label class="check">
              <input
                type="checkbox"
                checked={auto.value}
                onChange={async (e) => {
                  auto.value = e.currentTarget.checked;
                  if (auto.value) await run(true);
                }}
              />
              Keep in sync while open
            </label>
            <button type="button" class="btn" disabled={!!status.value} onClick={() => run(true)}>
              {status.value ?? "Sync now"}
            </button>
            <button
              type="button"
              class="btn ghost"
              onClick={async () => {
                await unlinkFolder(r);
                linked.value = null;
                auto.value = false;
              }}
            >
              Unlink
            </button>
          </div>
        </>
      ) : (
        <>
          <div>
            <b>Sync a folder of this computer</b>
            <span class="muted small"> · two-way, like the CLI, while this tab is open</span>
          </div>
          <button
            type="button"
            class="btn"
            onClick={async () => {
              try {
                linked.value = await linkFolder(r);
                await run(true);
              } catch (err) {
                if ((err as Error).name !== "AbortError") toast(describeError(err), "error");
              }
            }}
          >
            Choose a folder…
          </button>
        </>
      )}
    </section>
  );
}
