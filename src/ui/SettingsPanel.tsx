/** The settings dialog. Loaded when it is first opened. */
import { useSignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import type { MemberSize } from "../github/pool";
import {
  chooseRepo,
  describeError,
  link,
  locked,
  lockFolder,
  remote,
  remoteState,
  sending,
  session,
  signOut,
} from "../state";
import { deviceName, type Link, linkLabel, setDeviceName } from "../store/settings";
import { elsewhere, eraseHere, readableHere, type Unsent } from "../unsent";
import { humanSize } from "./format";
import { Modal } from "./Modal";

/** GitHub's advice: a repository ideally under 1 GB, and under 5 GB. */
export const SIZE_SOFT = 1024 ** 3;
export const SIZE_HARD = 5 * 1024 ** 3;

/** What links this very folder on another device: its files would else go to the top of the repository. */
export function initCommand(l: Link | null): string {
  const target = l ? linkLabel(l) : "owner/repo";
  // A sub-folder can have any name: quoted for the shell when it needs it.
  const word = /^[\w./:-]+$/.test(target) ? target : `'${target.replaceAll("'", "'\\''")}'`;
  return `nubes init ${word}`;
}

/** The repository's size against GitHub's recommended limits; for a pool, each repository against its limit. */
function Storage() {
  const sizes = useSignal<MemberSize[] | null>(null);
  const r = remote.value;
  const pool = link.value?.pool;
  useEffect(() => {
    if (!r) return;
    r.sizes().then(
      (s) => {
        sizes.value = s;
      },
      () => {},
    );
  }, [r]);
  if (sizes.value === null || sizes.value.length === 0) return null;
  if (pool) return <PoolStorage sizes={sizes.value} max={pool.maxSize} />;
  const n = (sizes.value[0] as MemberSize).size;
  const level = n >= SIZE_HARD ? "over" : n >= SIZE_SOFT ? "warn" : "ok";
  return (
    <div class={`storage storage-${level}`}>
      <div class="row between">
        <b>Storage</b>
        <span>
          {humanSize(n)} <span class="muted">of 5 GB recommended</span>
        </span>
      </div>
      {/* The figure above says it in words; the bar only shows it. */}
      <div class="gauge" aria-hidden="true">
        <span style={{ width: `${Math.min(100, (n / SIZE_HARD) * 100)}%` }} />
        <i style={{ left: `${(SIZE_SOFT / SIZE_HARD) * 100}%` }} title="1 GB" />
      </div>
      <p class="fine">
        {level === "ok"
          ? "GitHub recommends staying under 1 GB (marked), and under 5 GB. Every version is kept, so deleted files still count."
          : level === "warn"
            ? "Warning: over 1 GB. GitHub recommends staying under 5 GB: consider a second repository (or a folder of another one) for large files such as videos."
            : "Over 5 GB: GitHub may ask you to reduce this repository. Move large files to another repository."}{" "}
        GitHub updates this figure a while after changes.
      </p>
    </div>
  );
}

/** A pool: one gauge per repository. A full one is expected, new files go to the next. */
function PoolStorage(props: { sizes: MemberSize[]; max: number }) {
  const total = props.sizes.reduce((n, m) => n + m.size, 0);
  const count = props.sizes.length;
  return (
    <div class="storage">
      <div class="row between">
        <b>Storage</b>
        <span>
          {humanSize(total)}{" "}
          <span class="muted">
            in {count} {count === 1 ? "repository" : "repositories"}
          </span>
        </span>
      </div>
      <ul class="storage-members">
        {props.sizes.map((m) => (
          <li key={m.repo} class="storage-member">
            <div class="row between small">
              <a href={`https://github.com/${m.repo}`} target="_blank" rel="noopener noreferrer">
                {m.repo.split("/")[1]}
              </a>
              <span>
                {humanSize(m.size)} <span class="muted">of {humanSize(props.max)}</span>
                {m.size >= props.max && <span class="muted"> · full</span>}
              </span>
            </div>
            <div class="gauge" aria-hidden="true">
              <span style={{ width: `${Math.min(100, (m.size / props.max) * 100)}%` }} />
            </div>
          </li>
        ))}
      </ul>
      <p class="fine">
        When a repository reaches {humanSize(props.max)}, new files go to the next one, created
        automatically (private). Edits stay in the repository that holds the file. Every version is
        kept, so deleted files still count; GitHub updates these figures a while after changes.
      </p>
    </div>
  );
}

/** What was never sent of an encrypted folder would stay behind, readable: the person says what becomes of it. */
function Kept(props: { items: Unsent[]; onErase: () => void; onKeep: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const named = (kind: Unsent["kind"]) =>
    props.items
      .filter((u) => u.kind === kind)
      .map((u) => {
        const other = elsewhere(u);
        return other ? `${u.path} (${other})` : u.path;
      })
      .join(", ");
  const texts = named("text");
  const files = named("file");
  return (
    <div
      class="card"
      role="alertdialog"
      aria-label={files ? "Files left on this device" : "Text left on this device"}
      tabIndex={-1}
      ref={ref}
    >
      {texts && (
        <p>
          Text you did not save in <b>{texts}</b> is on this device, not encrypted: whoever uses
          this browser can read it, without the passphrase.
        </p>
      )}
      {files && (
        <p>
          Files added offline and not sent yet are on this device, not encrypted: <b>{files}</b>.
          They are in no repository: erased here, they are lost.
        </p>
      )}
      <div class="row">
        <button type="button" class="btn danger" onClick={props.onErase}>
          {files ? "Erase them" : "Erase the text"}
        </button>
        <button type="button" class="btn" onClick={props.onKeep}>
          {files ? "Keep them on this device" : "Keep it on this device"}
        </button>
      </div>
    </div>
  );
}

export function Settings(props: { onClose: () => void }) {
  const device = useSignal(deviceName());
  const leaving = useSignal(false);
  const kept = useSignal<{ items: Unsent[]; go: () => unknown } | null>(null);
  const failed = useSignal<string | null>(null);
  const l = link.value;
  /** Leaves the folder; asks once more while files are on their way. */
  const leave = (go: () => Promise<void>, every = false) => {
    if (sending.value && !leaving.value) {
      leaving.value = true;
      return;
    }
    void askFirst(go, every);
  };
  /** Goes, once what becomes of what was never sent is chosen (of `every` folder on sign-out). */
  const askFirst = async (go: () => unknown, every = false) => {
    const items = await readableHere(every);
    if (items.length > 0) kept.value = { items, go };
    else done(go);
  };
  const done = (go: () => unknown) => {
    props.onClose();
    void go();
  };
  const erase = async (items: Unsent[], go: () => unknown) => {
    try {
      await eraseHere(items);
      done(go);
    } catch (err) {
      failed.value = `Not everything could be erased, some of it is still on this device. ${describeError(err)}`;
    }
  };
  return (
    <Modal title="Settings" onClose={props.onClose}>
      <div class="form">
        <p>
          Signed in as <b>{session.value?.login}</b>
          {l?.pool && (
            <>
              {" "}
              · <b>{l.pool.name}</b>, in the private repositories{" "}
              <code>
                {l.pool.owner}/{l.pool.name}-1, -2…
              </code>
            </>
          )}
          {l && !l.pool && (
            <>
              {" "}
              · repository{" "}
              <a
                href={`https://github.com/${l.repo}/tree/${encodeURIComponent(l.branch)}/${l.prefix}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                {l.repo}
                {l.prefix ? `:${l.prefix}` : ""}
              </a>{" "}
              ({l.branch})
            </>
          )}
        </p>
        <label for="device">Name of this device (in commit messages and conflict copies)</label>
        <input
          id="device"
          value={device.value}
          onInput={(e) => {
            device.value = e.currentTarget.value;
          }}
          onBlur={() => setDeviceName(device.value)}
        />
        <div class="row">
          <button type="button" class="btn" onClick={() => leave(() => chooseRepo(null))}>
            Use another repository
          </button>
          <button type="button" class="btn danger" onClick={() => leave(signOut, true)}>
            Sign out
          </button>
        </div>
        {leaving.value && sending.value && (
          <p class="error" role="alert">
            Files are still being uploaded: those not sent yet would be lost. Wait for them, or
            press the button again to leave anyway.
          </p>
        )}
        {kept.value && (
          <Kept
            items={kept.value.items}
            onErase={() => kept.value && void erase(kept.value.items, kept.value.go)}
            onKeep={() => kept.value && done(kept.value.go)}
          />
        )}
        {failed.value && (
          <p class="error" role="alert">
            {failed.value}
          </p>
        )}
        {remoteState.value?.encrypted && (
          <div class="row between">
            <span>
              <b>Encrypted end to end.</b>{" "}
              <span class="muted">
                File names are visible on GitHub, their contents are not: each file is sealed with
                pqbox's post-quantum hybrid encryption (ML-KEM-1024 + P-384, XChaCha20-Poly1305),
                and the folder's key is locked by your passphrase (Argon2id).
              </span>
            </span>
            {!locked.value && (
              <button type="button" class="btn small" onClick={() => void askFirst(lockFolder)}>
                Forget the key here
              </button>
            )}
          </div>
        )}
        <Storage />
        <h3>Other devices</h3>
        <ul class="tips">
          <li>
            <b>iPad, iPhone, any browser:</b> open this page, sign in with a token. Changes from
            other devices show up within 30 seconds, or when you come back to the tab.
          </li>
          <li>
            <b>Mac, Linux:</b> <code>brew install maxgfr/tap/nubes</code>, then{" "}
            <code>{initCommand(l)}</code> and <code>nubes service install</code> in the folder: it
            stays in sync in the background.
          </li>
          <li>
            <b>Without a network:</b> files you add wait on this device and are sent when it comes
            back. A folder marked “Keep offline” (in its menu) opens without a network.
          </li>
          <li>
            <b>A folder in the Files app (iPad):</b> Safari cannot keep a folder in sync. The
            repository is plain git, so a git app such as Working Copy can clone it into Files and
            pull/push it.
          </li>
        </ul>
        <p class="fine">
          <a href="./about/">What nubes does, and its limits</a>
        </p>
      </div>
    </Modal>
  );
}
