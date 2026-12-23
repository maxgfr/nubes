/** The panels read from the history: activity, recently deleted, versions of a file. Loaded when first opened. */
import { useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import {
  type Deleted,
  deletedFiles,
  deviceOf,
  RECENT,
  type RecentCommit,
  recentCommits,
} from "../changes";
import type { CommitInfo } from "../github/client";
import {
  describeError,
  fetchBlob,
  remote,
  remoteState,
  restoreDeleted,
  restoreVersion,
  saveBlob,
  toast,
} from "../state";
import { basename, timeAgo } from "./format";
import { Modal } from "./Modal";

/** The latest commits, by device ("(from ipad)" in the messages). */
export function Activity(props: { onClose: () => void }) {
  const commits = useSignal<CommitInfo[] | null>(null);
  const error = useSignal<string | null>(null);
  const device = useSignal<string | null>(null);
  const open = useSignal<string | null>(null);
  const files = useSignal<Record<string, RecentCommit["files"]>>({});
  const r = remote.value;
  useEffect(() => {
    if (!r) return;
    r.history("", 50)
      .then((c) => {
        commits.value = c;
      })
      .catch((err) => {
        error.value = describeError(err);
      });
  }, [r]);
  const list = commits.value ?? [];
  const devices = [...new Set(list.map((c) => deviceOf(c.message) ?? "other"))];
  const shown = device.value
    ? list.filter((c) => (deviceOf(c.message) ?? "other") === device.value)
    : list;
  const toggle = async (c: CommitInfo) => {
    open.value = open.value === c.sha ? null : c.sha;
    if (!r || files.value[c.sha]) return;
    try {
      const f = await r.commitFiles(c);
      files.value = { ...files.value, [c.sha]: f.files };
    } catch (err) {
      error.value = describeError(err);
    }
  };
  return (
    <Modal title="Activity" onClose={props.onClose}>
      {error.value && <p class="error">{error.value}</p>}
      {commits.value === null && !error.value && <p class="muted">Loading…</p>}
      {devices.length > 1 && (
        <fieldset class="chips">
          <legend class="visually-hidden">Device</legend>
          <button
            type="button"
            class="chip"
            aria-pressed={device.value === null}
            onClick={() => (device.value = null)}
          >
            All
          </button>
          {devices.map((d) => (
            <button
              key={d}
              type="button"
              class="chip"
              aria-pressed={device.value === d}
              onClick={() => (device.value = d)}
            >
              {d}
            </button>
          ))}
        </fieldset>
      )}
      <ul class="history activity">
        {shown.map((c) => (
          <li key={c.sha}>
            <button
              type="button"
              class="activity-main"
              aria-expanded={open.value === c.sha}
              onClick={() => toggle(c)}
            >
              <span class="tag">{deviceOf(c.message) ?? "other"}</span>
              <span class="history-msg">
                {c.message
                  .split("\n")[0]
                  ?.replace(/^nubes: /, "")
                  .replace(/ \(from [^)]+\)$/, "")}
              </span>
              <span class="muted small">{timeAgo(c.date)}</span>
            </button>
            {open.value === c.sha && (
              <ul class="activity-files small">
                {files.value[c.sha] === undefined ? (
                  <li class="muted">Loading…</li>
                ) : (
                  (files.value[c.sha] ?? []).map((f) => {
                    const p = r ? r.nubesPath(f.path) : null;
                    return p ? (
                      <li key={f.path}>
                        <span class={`change change-${f.status}`}>{f.status}</span> {p}
                      </li>
                    ) : null;
                  })
                )}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  );
}

/** Files deleted in the latest commits, restorable without uploading them again. */
export function Trash(props: { onClose: () => void }) {
  const items = useSignal<Deleted[] | null>(null);
  const error = useSignal<string | null>(null);
  const r = remote.value;
  const head = remoteState.value?.head;
  useEffect(() => {
    if (!r) return;
    recentCommits(r)
      .then((c) => {
        items.value = deletedFiles(c, (p) => r.nubesPath(p), remoteState.value?.files ?? new Map());
      })
      .catch((err) => {
        error.value = describeError(err);
      });
  }, [r, head]);
  return (
    <Modal title="Recently deleted" onClose={props.onClose}>
      <p class="muted small">
        Files deleted in the last {RECENT} changes, from any device. Restoring one brings it back
        everywhere.
      </p>
      {error.value && <p class="error">{error.value}</p>}
      {items.value === null && !error.value && <p class="muted">Looking through the history…</p>}
      {items.value?.length === 0 && <p class="muted">Nothing deleted recently.</p>}
      <ul class="history">
        {items.value?.map((d) => (
          <li key={d.path}>
            <div class="history-main">
              <span class="history-msg">{d.path}</span>
              <span class="muted small">deleted {timeAgo(d.date)}</span>
            </div>
            <div class="history-actions">
              <button
                type="button"
                class="btn small"
                onClick={async () => {
                  if (await restoreDeleted(d.path, d.before))
                    items.value = (items.value ?? []).filter((x) => x.path !== d.path);
                }}
              >
                Restore
              </button>
            </div>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

/** The versions of a file. */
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
