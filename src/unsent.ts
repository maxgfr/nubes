/**
 * What was never sent of encrypted folders and stays on this device, readable.
 * Asked when leaving a folder: loaded with the settings, not the first screen.
 */
import type { RemoteState } from "./github/repo";
import { link, pendingCount, remoteState, unsaved, uploads } from "./state";
import { idbGet, idbKeys, idbUpdate } from "./store/idb";
import { draftsKey, linkKey, loadDrafts, pendingFiles, pendingKey } from "./store/offline";
import type { Link } from "./store/settings";

/** Something typed or added here that no repository has: only this device can erase or send it. */
export interface Unsent {
  kind: "text" | "file";
  /** Its folder, as {@link linkKey}. */
  folder: string;
  path: string;
}

/**
 * Text not saved and files not sent that this device keeps in clear for
 * encrypted folders: those of `only`, or of every folder but the ones known
 * not to be encrypted.
 */
async function unsentInClear(only?: Link): Promise<Unsent[]> {
  const keys = only
    ? [draftsKey(only), pendingKey(only)]
    : [...(await idbKeys("drafts:")), ...(await idbKeys("pending:"))];
  const out: Unsent[] = [];
  for (const key of keys) {
    const at = key.indexOf(":") + 1;
    const folder = key.slice(at);
    const tree = only ? undefined : await idbGet<RemoteState>(`tree:${folder}`);
    if (tree?.encrypted === false) continue;
    const kind = key.startsWith("drafts:") ? "text" : "file";
    const kept = (await idbGet<{ path: string }[]>(key)) ?? [];
    for (const path of new Set(kept.map((k) => k.path))) out.push({ kind, folder, path });
  }
  return out;
}

async function eraseUnsent(items: Unsent[]): Promise<void> {
  const byKey = new Map<string, Set<string>>();
  for (const { kind, folder, path } of items) {
    const key = `${kind === "text" ? "drafts" : "pending"}:${folder}`;
    byKey.set(key, (byKey.get(key) ?? new Set()).add(path));
  }
  for (const [key, paths] of byKey)
    await idbUpdate<{ path: string }[]>(key, (now) =>
      (now ?? []).filter((k) => !paths.has(k.path)),
    );
}

/**
 * What was typed or added here for encrypted folders and never sent: it is on
 * this device, readable without the passphrase. Of the current folder, or of
 * `every` folder this device opened (on sign-out). When the device cannot
 * tell, what this page knows of.
 */
export async function readableHere(every = false): Promise<Unsent[]> {
  const l = link.value;
  const encrypted = !!l && (remoteState.value?.encrypted ?? l.encrypted ?? false);
  const shown = (l && encrypted ? unsaved.value : []).map(
    (d): Unsent => ({ kind: "text", folder: linkKey(l as Link), path: d.path }),
  );
  if (!every && !encrypted) return [];
  const stored = await unsentInClear(every ? undefined : (l ?? undefined)).catch(() => []);
  // The current folder is known better than its last listing is.
  const mine = l ? linkKey(l) : null;
  const all = [...shown, ...stored.filter((u) => u.folder !== mine || encrypted)];
  return [...new Map(all.map((u) => [`${u.kind}:${u.folder}:${u.path}`, u])).values()];
}

/** The folder of `u` when it is not the one shown now, in words. */
export function elsewhere(u: Unsent): string | null {
  const l = link.value;
  return l && u.folder === linkKey(l) ? null : (u.folder.split("#")[0] ?? null);
}

/** Erases them. Throws when the device refuses: some are still there. */
export async function eraseHere(items: Unsent[]): Promise<void> {
  await eraseUnsent(items);
  const l = link.value;
  if (!l) return;
  const [texts, files] = await Promise.all([loadDrafts(l), pendingFiles(l)]);
  if (link.value !== l) return;
  unsaved.value = texts;
  pendingCount.value = files.length;
  if (files.length === 0) uploads.value = uploads.value.filter((u) => u.status !== "pending");
}
