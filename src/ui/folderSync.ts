/** A sync of the linked folder, and what is told of it. Loaded at the first one. */
import type { Pool } from "../github/pool";
import { toast } from "../state";
import { deviceName } from "../store/settings";
import { syncFolder } from "../sync/folder";
import type { LinkedFolder } from "../sync/link";
import { basename } from "./format";

/** Files already reported as too large to upload, during this visit. */
const reportedTooLarge = new Set<string>();
/** Links already reported, during this visit. */
const reportedLinks = new Set<string>();

/** The first three, and how many more. */
const some = (list: string[]) =>
  `${list.slice(0, 3).join(", ")}${list.length > 3 ? ` and ${list.length - 3} more` : ""}`;

/** Syncs and tells the outcome (`ask`: asked by a click, not an automatic run); whether the listing changed. */
export async function syncAndTell(
  r: Pool,
  l: LinkedFolder,
  ask: boolean,
  progress: (text: string) => void,
): Promise<boolean> {
  const res = await syncFolder(r, l, deviceName(), progress);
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
      `Not uploaded, over GitHub's 100 MB per-file limit: ${some(fresh.map(basename))}`,
      "error",
    );
  if (res.left.length > 0)
    toast(
      `Changed while it was being synced, left as it is until the next sync: ${some(res.left)}`,
    );
  const links = res.links.filter((p) => ask || !reportedLinks.has(p));
  for (const p of res.links) reportedLinks.add(p);
  if (links.length > 0)
    toast(
      `A link here, left as it is in the repository (nubes does not follow links): ${some(links)}`,
    );
  return res.committed || s.downloads > 0;
}
