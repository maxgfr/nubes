/** Where a file goes when it may have changed elsewhere meanwhile. Loaded when that is asked. */
import { MAX_BLOB, MAX_ENCRYPTED_BLOB, plan, type Snapshot } from "./engine";
import type { RemoteState } from "./github/repo";
import { leftOut } from "./state";
import { deviceName } from "./store/settings";
import { stamp } from "./sync/link";
import { basename } from "./ui/format";

/**
 * Where a file made from version `baseSha` of `path` goes: there, or beside it
 * as a conflict copy if it changed meanwhile (the engine's rule, as for a
 * sync). Null when the repository has this very content.
 */
export function placeOf(
  s: RemoteState,
  path: string,
  baseSha: string | null,
  sha: string,
  size: number,
): string | null {
  const now: Snapshot = {};
  for (const [p, f] of s.files) now[p] = { sha: f.sha, size: f.size };
  const { actions } = plan({
    base: { ...now, [path]: { sha: baseSha ?? "", size: 0 } },
    local: { ...now, [path]: { sha, size } },
    remote: now,
    device: deviceName(),
    stamp: stamp(),
    maxSize: s.encrypted ? MAX_ENCRYPTED_BLOB : MAX_BLOB,
  });
  const a = actions.find((x) => x.path === path);
  if (a?.op === "conflict") return a.renamedTo;
  if (a?.op === "upload") return path;
  // Nothing to do: the repository has this very text, or the engine leaves this name out.
  if (!a && now[path]?.sha === sha) return null;
  throw new Error(
    a
      ? `${basename(path)} cannot be saved here`
      : `Not saved: ${leftOut(path)}. Your text is still here`,
  );
}
