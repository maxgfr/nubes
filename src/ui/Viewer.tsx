/** The photo viewer. Loaded when it is first opened. */
import { useSignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { describeError, downloadFile, fetchBlob } from "../state";
import { humanSize, mimeOf } from "./format";
import { IconChevron, IconDownload } from "./icons";
import type { Row } from "./listing";
import { Modal } from "./Modal";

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
