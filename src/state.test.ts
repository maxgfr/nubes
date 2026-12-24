/**
 * The offline upload queue: files added without a network stay on the
 * device until the repository has them, whatever goes wrong on the way.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeGitHub, type FakeGitHub } from "../test/fake-github";

// IndexedDB, in memory. `failReads` makes the next reads fail, as WebKit's
// "Connection to Indexed Database server lost" does.
const db = new Map<string, unknown>();
let failReads = 0;
let failDeletes = false;
function read(key: string): unknown {
  if (failReads > 0) {
    failReads--;
    throw new Error("Connection to Indexed Database server lost");
  }
  return structuredClone(db.get(key));
}
mock.module("./store/idb", () => ({
  idbGet: async (key: string) => {
    await Promise.resolve();
    return read(key);
  },
  // One transaction: nothing else runs between the read and the write.
  idbUpdate: async (key: string, fn: (v: unknown) => unknown) => {
    await Promise.resolve();
    const next = fn(read(key));
    db.set(key, structuredClone(next));
    return next;
  },
  idbSet: async (key: string, value: unknown) => {
    await Promise.resolve();
    db.set(key, structuredClone(value));
  },
  idbDel: async (key: string) => {
    if (failDeletes) throw new Error("Connection to Indexed Database server lost");
    db.delete(key);
  },
  idbKeys: async (prefix: string) => [...db.keys()].filter((k) => k.startsWith(prefix)),
}));

const { loadEngineSync } = await import("./engine");
const { GitHub } = await import("./github/client");
const { addPending, changeDrafts, dropPending, loadDrafts, pendingFiles } = await import(
  "./store/offline"
);
const state = await import("./state");
const unsent = await import("./unsent");

beforeAll(() => {
  loadEngineSync(readFileSync(join(import.meta.dir, "engine/pkg/nubes_engine_bg.wasm")));
});

const LINK = { repo: "octo/files", branch: "main", prefix: "" };

/** Answers a request with this response instead of the fake's, when it returns one. */
let intercept: (req: Request) => Response | null = () => null;
let fake: FakeGitHub;

beforeEach(() => {
  db.clear();
  failReads = 0;
  failDeletes = false;
  intercept = () => null;
  fake = createFakeGitHub();
  fake.addRepo("octo/files");
  fake.push("octo/files", { "keep.txt": "K" });
  const gh = new GitHub("test-token", {
    api: "https://api.test",
    fetch: async (input, init) => {
      const req = new Request(input, init);
      return intercept(req.clone()) ?? fake.handle(req);
    },
    sleep: async () => {},
  });
  state.remoteState.value = null;
  // With the files kept to be sent again: a test never sends those of the one before.
  state.uploads.value = [];
  state.clearFinishedUploads();
  state.unsaved.value = [];
  state.toasts.value = [];
  state.online.value = true;
  state.link.value = LINK;
  state.session.value = { gh, login: "octo" };
});

const route = (req: Request) => `${req.method} ${new URL(req.url).pathname}`;
const queued = async () => (await pendingFiles(LINK)).map((p) => p.path).sort();
const rows = () => state.uploads.value.map((u) => [u.path, u.status]);

async function queue(files: Record<string, string>): Promise<void> {
  state.pendingCount.value = await addPending(
    LINK,
    Object.entries(files).map(([path, text]) => ({ path, file: new Blob([text]) })),
  );
}

describe("flushPending", () => {
  test("sends the files added offline, then forgets them", async () => {
    await queue({ "a.txt": "A", "b.txt": "B" });
    await state.flushPending();
    expect(fake.files("octo/files")["a.txt"]).toBe("A");
    expect(fake.files("octo/files")["b.txt"]).toBe("B");
    expect(await queued()).toEqual([]);
    expect(state.pendingCount.value).toBe(0);
  });

  test("keeps the files when the commit fails with a GitHub error", async () => {
    await queue({ "a.txt": "A", "b.txt": "B" });
    intercept = (req) =>
      route(req).endsWith("/git/commits") && req.method === "POST"
        ? new Response(JSON.stringify({ message: "Server Error" }), { status: 500 })
        : null;
    await state.flushPending();

    expect(fake.files("octo/files")["a.txt"]).toBeUndefined();
    expect(await queued()).toEqual(["a.txt", "b.txt"]);
    expect(state.pendingCount.value).toBe(2);
    // The user is told, and told the files are not lost.
    expect(state.toasts.value.some((t) => t.tone === "error" && /500/.test(t.text))).toBe(true);
    for (const u of state.uploads.value) {
      expect(u.status).toBe("error");
      expect(u.note).toMatch(/kept on this device/);
    }

    // The next flush sends them.
    intercept = () => null;
    await state.flushPending();
    expect(fake.files("octo/files")["a.txt"]).toBe("A");
    expect(fake.files("octo/files")["b.txt"]).toBe("B");
    expect(await queued()).toEqual([]);
    expect(state.pendingCount.value).toBe(0);
  });

  test("keeps the files when nubes cannot even start the upload", async () => {
    await queue({ "a.txt": "A" });
    intercept = (req) =>
      req.method === "GET"
        ? new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })
        : null;
    await state.flushPending();
    expect(await queued()).toEqual(["a.txt"]);
    expect(state.pendingCount.value).toBe(1);
    expect(state.toasts.value.some((t) => t.tone === "error")).toBe(true);
  });

  test("keeps only the files whose upload failed", async () => {
    await queue({ "a.txt": "A", "b.txt": "B" });
    // GitHub refuses b.txt's blob only.
    const b64 = Buffer.from("B").toString("base64");
    const handle = fake.handle.bind(fake);
    fake.handle = async (req: Request) => {
      if (req.method === "POST" && route(req).endsWith("/git/blobs")) {
        const body = (await req.clone().json()) as { content: string };
        if (body.content === b64)
          return new Response(JSON.stringify({ message: "Resource not accessible" }), {
            status: 403,
          });
      }
      return handle(req);
    };
    await state.flushPending();

    expect(fake.files("octo/files")["a.txt"]).toBe("A");
    expect(fake.files("octo/files")["b.txt"]).toBeUndefined();
    expect(await queued()).toEqual(["b.txt"]);
    expect(state.pendingCount.value).toBe(1);
    expect(rows()).toContainEqual(["a.txt", "done"]);
    expect(rows()).toContainEqual(["b.txt", "error"]);
  });

  test("a network drop keeps every file not yet in the repository, once", async () => {
    await queue({ "a.txt": "A", "b.txt": "B" });
    intercept = (req) => {
      if (req.method === "POST") throw new TypeError("Failed to fetch");
      return null;
    };
    await state.flushPending();
    expect(state.online.value).toBe(false);
    expect(await queued()).toEqual(["a.txt", "b.txt"]);
    expect(state.pendingCount.value).toBe(2);
    expect(rows().every(([, s]) => s === "pending")).toBe(true);

    intercept = () => null;
    state.online.value = true;
    await state.flushPending();
    expect(fake.files("octo/files")["b.txt"]).toBe("B");
    expect(await queued()).toEqual([]);
  });

  test("files the repository refuses for good are reported and not retried", async () => {
    fake.push("octo/files", { ".nubesignore": "*.tmp\n" });
    await queue({ "scratch.tmp": "T", "a.txt": "A" });
    await state.flushPending();
    expect(fake.files("octo/files")["a.txt"]).toBe("A");
    expect(rows()).toContainEqual(["scratch.tmp", "skipped"]);
    expect(await queued()).toEqual([]);
  });

  test("a file already in the repository leaves the queue", async () => {
    await queue({ "keep.txt": "K" });
    await state.flushPending();
    expect(rows()).toContainEqual(["keep.txt", "unchanged"]);
    expect(await queued()).toEqual([]);
  });
});

describe("files added offline to an encrypted folder", () => {
  const PASS = "correct horse battery staple";

  test("stay queued when one repository of the pool lost its key", async () => {
    const link = {
      repo: "octo/box-1",
      branch: "main",
      prefix: "",
      pool: { owner: "octo", name: "box", maxSize: 1024 ** 3 },
    };
    await state.createEncrypted(link, PASS);
    fake.setSize("octo/box-1", 2 * 1024 ** 3);
    await state.refresh(true);
    await state.upload([{ path: "two.txt", file: new File(["SECRET two"], "two.txt") }], "");
    expect(Object.keys(fake.files("octo/box-2"))).toContain("two.txt.pqbox");

    fake.push("octo/box-2", { ".nubes/key.json": null });
    await addPending(link, [{ path: "new.txt", file: new Blob(["SECRET new"]) }]);
    // As at a start: the last state seen, or none at all.
    for (const kept of [state.remoteState.value, null]) {
      state.remoteState.value = kept;
      await state.flushPending();
      expect((await pendingFiles(link)).map((p) => p.path)).toEqual(["new.txt"]);
    }
    expect(state.toasts.value.some((t) => t.text.includes("octo/box-2"))).toBe(true);
    for (const repo of ["octo/box-1", "octo/box-2"])
      expect(fake.blobs(repo).join("\n")).not.toContain("SECRET");
  });

  test("are not sent in clear when another device encrypted the empty folder meanwhile", async () => {
    fake.addRepo("octo/empty");
    const link = { repo: "octo/empty", branch: "main", prefix: "" };
    state.link.value = link;
    await state.refresh(true);
    const { Pool } = await import("./github/pool");
    const other = new Pool(state.session.value?.gh as InstanceType<typeof GitHub>, null, {
      full: "octo/empty",
      branch: "main",
      prefix: "",
    });
    await other.initEncryption(PASS);
    await addPending(link, [{ path: "new.txt", file: new Blob(["SECRET new"]) }]);
    await state.flushPending();
    expect(fake.blobs("octo/empty").join("\n")).not.toContain("SECRET");
    expect((await pendingFiles(link)).map((p) => p.path)).toEqual(["new.txt"]);
  });
});

describe("a folder listed before it is unlocked", () => {
  test("a file put under another name is refused once unlocked, the others open", async () => {
    fake.addRepo("octo/vault");
    const link = { repo: "octo/vault", branch: "main", prefix: "" };
    await state.createEncrypted(link, "correct horse battery staple");
    const names = ["a.txt", "b.txt", "c.txt"];
    await state.upload(
      names.map((path) => ({ path, file: new File([`content of ${path}`], path) })),
      "",
    );
    const gh = state.session.value?.gh as InstanceType<typeof GitHub>;
    const { files } = JSON.parse(fake.files("octo/vault")[".nubes/manifest.json"] as string);
    // a.txt and b.txt swapped, encrypted files included.
    const json = JSON.stringify({
      version: 2,
      files: { ...files, "a.txt": files["b.txt"], "b.txt": files["a.txt"] },
    });
    fake.push("octo/vault", {
      ".nubes/manifest.json": json,
      "a.txt.pqbox": await gh.blob("octo/vault", files["b.txt"].blobSha),
      "b.txt.pqbox": await gh.blob("octo/vault", files["a.txt"].blobSha),
    });

    // Another browser, without the key.
    state.lockFolder();
    db.clear();
    await state.chooseRepo({ ...link });
    expect(state.locked.value).toBe(true);
    await state.unlockFolder("correct horse battery staple");
    expect(state.toasts.value.some((t) => /was altered/.test(t.text))).toBe(true);
    const listed = state.remoteState.value?.files;
    expect([...(listed?.keys() ?? [])].sort()).toEqual(names);
    const open = async (p: string) => (await state.fetchBlob(listed?.get(p)?.sha as string)).text();
    for (const p of ["a.txt", "b.txt"]) await expect(open(p)).rejects.toThrow("was altered");
    expect(await open("c.txt")).toBe("content of c.txt");
  });
});

describe("the key this device keeps", () => {
  test("stays when it cannot be opened: only the user forgets it", async () => {
    const kept = new Map([["nubes.key.v1:octo/files#main#", "not a key"]]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => kept.get(k) ?? null,
        setItem: (k: string, v: string) => void kept.set(k, v),
        removeItem: (k: string) => void kept.delete(k),
      },
    });
    try {
      await state.chooseRepo({ ...LINK });
      expect(kept.get("nubes.key.v1:octo/files#main#")).toBe("not a key");
      state.lockFolder();
      expect(kept.has("nubes.key.v1:octo/files#main#")).toBe(false);
    } finally {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});

describe("the queue on the device", () => {
  test("a failed read never wipes it", async () => {
    await queue({ "a.txt": "A" });
    failReads = 1;
    await expect(addPending(LINK, [{ path: "b.txt", file: new Blob(["B"]) }])).rejects.toThrow();
    expect(await queued()).toEqual(["a.txt"]);
    const [a] = await pendingFiles(LINK);
    failReads = 1;
    await expect(dropPending(LINK, new Set([a?.id ?? ""]))).rejects.toThrow();
    expect(await queued()).toEqual(["a.txt"]);
  });

  test("a file queued while sent ones are dropped is kept, and the sent one stays dropped", async () => {
    for (const dropFirst of [true, false]) {
      db.clear();
      await queue({ "a.txt": "A" });
      const [a] = await pendingFiles(LINK);
      const drop = () => dropPending(LINK, new Set([a?.id ?? ""]));
      const add = () => addPending(LINK, [{ path: "b.txt", file: new Blob(["B"]) }]);
      await Promise.all(dropFirst ? [drop(), add()] : [add(), drop()]);
      expect(await queued()).toEqual(["b.txt"]);
    }
  });
});

const picked = (path: string, text: string) => ({ path, file: new File([text], path) });
const refusal = (status: number, message: string) =>
  new Response(JSON.stringify({ message }), { status });

describe("two files of the same name added offline", () => {
  const history = async () => {
    const r = state.remote.value;
    const out: string[] = [];
    for (const c of (await r?.history("report.txt")) ?? [])
      out.push(
        await (await state.fetchBlob((await r?.versionAt("report.txt", c.sha)) ?? "")).text(),
      );
    return out;
  };

  test("are both sent: the first is a version of the second", async () => {
    await queue({ "report.txt": "first" });
    await queue({ "report.txt": "second", "other.txt": "O" });
    expect(await queued()).toEqual(["other.txt", "report.txt", "report.txt"]);
    await state.flushPending();
    expect(fake.files("octo/files")["report.txt"]).toBe("second");
    expect(await history()).toEqual(["second", "first"]);
    expect(await queued()).toEqual([]);
    expect(state.pendingCount.value).toBe(0);
  });

  test("the same content is only queued once", async () => {
    await queue({ "report.txt": "same" });
    await queue({ "report.txt": "same" });
    expect(await queued()).toEqual(["report.txt"]);
  });

  test("the second waits when the first could not be sent", async () => {
    await queue({ "report.txt": "first" });
    await queue({ "report.txt": "second" });
    let refusals = 1;
    intercept = (req) =>
      req.method === "POST" && route(req).endsWith("/git/commits") && refusals-- > 0
        ? refusal(500, "Oops")
        : null;
    await state.flushPending();
    expect(fake.files("octo/files")["report.txt"]).toBeUndefined();
    expect(await queued()).toEqual(["report.txt", "report.txt"]);
    await state.flushPending();
    expect(await history()).toEqual(["second", "first"]);
  });
});

describe("uploads", () => {
  test("a file named like a folder is refused alone, and the folder stays", async () => {
    fake.push("octo/files", { "docs/a.txt": "A" });
    await state.refresh(true);
    await state.upload(
      [picked("docs", "not a folder"), picked("keep.txt/b.txt", "B"), picked("c.txt", "C")],
      "",
    );
    const files = fake.files("octo/files");
    expect(files["c.txt"]).toBe("C");
    expect(files["docs/a.txt"]).toBe("A");
    expect(files["keep.txt"]).toBe("K");
    expect(rows()).toContainEqual(["docs", "error"]);
    expect(rows()).toContainEqual(["keep.txt/b.txt", "error"]);
  });

  /** Every version of `path` in the history, latest first. */
  async function versions(path: string): Promise<string[]> {
    const gh = state.session.value?.gh as InstanceType<typeof GitHub>;
    const out: string[] = [];
    for (const c of await gh.history("octo/files", "main", path)) {
      const sha = await gh.fileAt("octo/files", path, c.sha);
      if (sha) out.push(new TextDecoder().decode(await gh.blob("octo/files", sha)));
    }
    return out;
  }

  test("two files of the same name sent at once become two versions: neither is lost", async () => {
    await state.refresh(true);
    await state.upload([picked("IMG_0001.jpg", "Paris"), picked("IMG_0001.jpg", "Rome")], "");
    expect(rows().map(([, status]) => status)).toEqual(["done", "done"]);
    expect(await versions("IMG_0001.jpg")).toEqual(["Rome", "Paris"]);
  });

  test("two versions that failed are sent again in their order", async () => {
    await state.refresh(true);
    intercept = (req) =>
      route(req).endsWith("/git/commits") && req.method === "POST" ? refusal(500, "Oops") : null;
    await state.upload([picked("a.txt", "first")], "");
    await state.upload([picked("a.txt", "second")], "");
    intercept = () => null;
    await state.retryUploads();
    expect(await versions("a.txt")).toEqual(["second", "first"]);
  });

  test("a deleted file is not brought back in the place of a folder, nor under a file", async () => {
    const before = fake.push("octo/files", { docs: "a file", "notes/a.txt": "A" });
    fake.push("octo/files", { docs: null, "notes/a.txt": null });
    fake.push("octo/files", { "docs/b.txt": "B", notes: "N" });
    await state.refresh(true);
    const asked = fake.log.length;
    expect(await state.restoreDeleted("docs", before)).toBe(false);
    expect(await state.restoreDeleted("notes/a.txt", before)).toBe(false);
    // Refused here: GitHub would put the one in the place of the other.
    expect(fake.log.slice(asked).filter((l) => l.startsWith("POST"))).toEqual([]);
    expect(fake.files("octo/files")).toMatchObject({ "docs/b.txt": "B", notes: "N" });
  });

  test("files that failed can be sent again", async () => {
    await state.refresh(true);
    intercept = (req) =>
      route(req).endsWith("/git/commits") && req.method === "POST" ? refusal(500, "Oops") : null;
    await state.upload([picked("a.txt", "A")], "docs");
    expect(rows()).toEqual([["docs/a.txt", "error"]]);
    expect(state.uploads.value[0]?.retry).toBe(true);
    intercept = () => null;
    await state.retryUploads();
    expect(fake.files("octo/files")["docs/a.txt"]).toBe("A");
    expect(rows()).toEqual([["docs/a.txt", "done"]]);
  });

  test("stop asking once GitHub asks to wait, and say so", async () => {
    fake.push("octo/files", { ".nubes/meta.json": "{}" });
    await state.refresh(true);
    let asked = 0;
    intercept = (req) => {
      if (req.method !== "POST" || !route(req).endsWith("/git/blobs")) return null;
      asked++;
      return refusal(403, "You have exceeded a secondary rate limit.");
    };
    await state.upload(
      Array.from({ length: 50 }, (_, i) => picked(`${i}.txt`, String(i))),
      "",
    );
    expect(asked).toBeLessThan(10);
    expect(state.uploads.value).toHaveLength(50);
    for (const u of state.uploads.value) {
      expect(u.status).toBe("error");
      expect(u.note).toContain("asks to wait");
      expect(u.note).not.toContain("Read and write");
    }
  });

  test("files left out are never counted as saved", async () => {
    fake.push("octo/files", { ".nubesignore": "*.tmp\n" });
    await state.refresh(true);
    await state.upload([picked("a.tmp", "1"), picked("b.tmp", "2")], "");
    expect(state.uploadSummary(state.uploads.value)).toBe("Nothing uploaded: 2 files skipped");
    await state.upload([picked("a.txt", "A")], "");
    expect(state.uploadSummary(state.uploads.value)).toBe("1 file saved, 2 files skipped");
    expect(state.uploadSummary([{ status: "error" }, { status: "skipped" }])).toBe(
      "1 upload failed, 1 file skipped",
    );
    expect(state.uploadSummary([{ status: "done" }, { status: "unchanged" }])).toBe(
      "All uploads saved",
    );
  });

  test("a name that exists already becomes a new version, and the row says so", async () => {
    await state.refresh(true);
    await state.upload([picked("keep.txt", "K2"), picked("new.txt", "N")], "");
    expect(state.uploads.value.map((u) => [u.path, u.status, u.note])).toEqual([
      ["keep.txt", "done", "new version, the old one is in its history"],
      ["new.txt", "done", undefined],
    ]);
  });
});

describe("a version waiting on the device while a newer one reaches the repository", () => {
  const failCommits = (req: Request) =>
    route(req).endsWith("/git/commits") && req.method === "POST" ? refusal(500, "Oops") : null;
  /** Adds a file without a network, as the page does. */
  async function offline(path: string, text: string) {
    state.online.value = false;
    await state.upload([picked(path, text)], "");
    state.online.value = true;
  }
  /** The queue is sent by itself once the repository answers: waits for that. */
  async function flushed() {
    for (let i = 0; i < 200 && (await queued()).length > 0; i++) {
      await state.flushPending();
      await Bun.sleep(5);
    }
  }
  /** The files but keep.txt, conflict copies under the name `copy`. */
  const files = () => {
    const { "keep.txt": _keep, ".nubes/meta.json": _meta, ...rest } = fake.files("octo/files");
    return Object.fromEntries(
      Object.entries(rest).map(([p, text]) => [p.includes(".conflict-") ? "copy" : p, text]),
    );
  };

  test("is kept as a copy beside it, never put over it", async () => {
    await state.refresh(true);
    await offline("a.txt", "old");
    intercept = failCommits;
    await state.flushPending();
    intercept = () => null;
    expect(await queued()).toEqual(["a.txt"]);

    await state.upload([picked("a.txt", "new")], "");
    await flushed();
    expect(files()).toEqual({ "a.txt": "new", copy: "old" });
    expect(await queued()).toEqual([]);
    expect(state.uploads.value.at(-1)?.note).toMatch(/kept as a\.conflict-.*\.txt/);
  });

  test("also when another device sent the newer one, even at the last moment", async () => {
    fake.push("octo/files", { "a.txt": "one", "b.txt": "one" });
    await state.refresh(true);
    await offline("a.txt", "from here");
    await offline("b.txt", "from here too");
    fake.push("octo/files", { "a.txt": "from the phone" });
    let late = true;
    intercept = (req) => {
      if (late && req.method === "POST" && route(req).endsWith("/git/trees")) {
        late = false;
        fake.push("octo/files", { "b.txt": "from the phone too" });
      }
      return null;
    };
    await state.flushPending();
    const all = fake.files("octo/files");
    expect(all["a.txt"]).toBe("from the phone");
    expect(all["b.txt"]).toBe("from the phone too");
    const copies = Object.keys(all).filter((p) => p.includes(".conflict-"));
    expect(copies.map((p) => all[p]).sort()).toEqual(["from here", "from here too"]);
    expect(await queued()).toEqual([]);
  });

  test("in an encrypted folder too", async () => {
    const link = { repo: "octo/enc", branch: "main", prefix: "" };
    fake.addRepo(link.repo);
    await state.createEncrypted(link, "correct horse battery staple");
    await offline("a.txt", "old");
    intercept = failCommits;
    await state.flushPending();
    intercept = () => null;
    await state.upload([picked("a.txt", "new")], "");
    while ((await pendingFiles(link)).length > 0) await Bun.sleep(5);
    await state.refresh(true);
    const shown = [...(state.remoteState.value?.files ?? [])].sort();
    expect(shown).toHaveLength(2);
    const texts = shown.map(async ([, f]) => (await state.fetchBlob(f.sha)).text());
    expect(await Promise.all(texts)).toEqual(["old", "new"]);
    expect(shown[1]?.[0]).toBe("a.txt");
  });

  test("a failed upload sent again on request does not replace it either", async () => {
    await state.refresh(true);
    intercept = failCommits;
    await state.upload([picked("a.txt", "old")], "");
    intercept = () => null;
    await state.upload([picked("a.txt", "new")], "");
    await state.retryUploads();
    expect(files()).toEqual({ "a.txt": "new", copy: "old" });
  });

  test("what was added last is still the current version, with no copy", async () => {
    fake.push("octo/files", { "a.txt": "one" });
    await state.refresh(true);
    // Over a version this device knew, twice; the second is refused at first.
    await offline("a.txt", "two");
    await offline("a.txt", "three");
    let commits = 0;
    intercept = (req) => (failCommits(req) && ++commits > 1 ? refusal(500, "Oops") : null);
    await state.flushPending();
    expect(files()).toEqual({ "a.txt": "two" });
    intercept = () => null;
    await state.flushPending();
    expect(files()).toEqual({ "a.txt": "three" });
  });

  test("nor is one added after both of them", async () => {
    await state.refresh(true);
    await offline("a.txt", "old");
    await state.upload([picked("a.txt", "new")], "");
    await offline("a.txt", "newest");
    await flushed();
    expect(files()).toEqual({ "a.txt": "newest", copy: "old" });
  });
});

describe("an encrypted folder shown as it was before another device changed it", () => {
  const PASS = "correct horse battery staple";
  const link = { repo: "octo/enc", branch: "main", prefix: "" };

  /** `a.txt` sent from here, then another device sends `path`: the page still shows the folder before. */
  async function sentElsewhere(path: string, text: string) {
    fake.addRepo(link.repo);
    await state.createEncrypted(link, PASS);
    await state.upload([picked("a.txt", "A")], "");
    await elsewhere(path, text);
  }
  async function elsewhere(path: string, text: string) {
    const { Pool } = await import("./github/pool");
    const { gitBlobSha } = await import("./engine");
    const gh = state.session.value?.gh as InstanceType<typeof GitHub>;
    const other = new Pool(gh, null, { full: link.repo, branch: "main", prefix: "" });
    await other.unlock(await other.state(), PASS);
    const now = await other.state();
    const data = new TextEncoder().encode(text);
    const sha = gitBlobSha(data);
    await other.put(data, sha, now, path);
    await other.commit([{ path, sha, mode: "100644" }], "other", now);
  }
  const shown = async () => {
    await state.refresh(true);
    return [...(state.remoteState.value?.files ?? [])].map(([path, f]) => [path, f.sha]);
  };

  test("a file sent again is the current version, not called unchanged", async () => {
    const { gitBlobSha } = await import("./engine");
    await sentElsewhere("a.txt", "B");
    await state.upload([picked("a.txt", "A")], "");
    expect(rows().at(-1)).toEqual(["a.txt", "done"]);
    expect(await shown()).toEqual([["a.txt", gitBlobSha(new TextEncoder().encode("A"))]]);
  });

  test("a file is refused where there is a folder now", async () => {
    await sentElsewhere("docs/x.txt", "X");
    await state.upload([picked("docs", "D")], "");
    expect(rows().at(-1)).toEqual(["docs", "error"]);
    expect((await shown()).map(([path]) => path)).toEqual(["a.txt", "docs/x.txt"]);
  });

  test("a file is refused where a folder was made while it was being sent", async () => {
    await sentElsewhere("b.txt", "B");
    const docs = picked("docs", "D");
    const read = docs.file.arrayBuffer.bind(docs.file);
    let made = false;
    docs.file.arrayBuffer = async () => {
      if (!made) {
        made = true;
        await elsewhere("docs/x.txt", "X");
      }
      return read();
    };
    await state.upload([docs], "");
    expect(rows().at(-1)).toEqual(["docs", "error"]);
    expect((await shown()).map(([path]) => path)).toEqual(["a.txt", "b.txt", "docs/x.txt"]);
  });
});

describe("moving", () => {
  test("two files of the same name never end up as one", async () => {
    fake.push("octo/files", { "a/x.txt": "from a", "b/x.txt": "from b" });
    await state.refresh(true);
    expect(state.moveIntoProblem(["a/x.txt", "b/x.txt"], "c")).toContain("named x.txt");
    await state.moveInto(["a/x.txt", "b/x.txt"], "c");
    const files = fake.files("octo/files");
    expect(files["a/x.txt"]).toBe("from a");
    expect(files["b/x.txt"]).toBe("from b");
  });

  test("a refused name is told before anything is asked of GitHub", async () => {
    fake.push("octo/files", { "a.txt": "A", "docs/d.txt": "D" });
    await state.refresh(true);
    expect(state.moveProblem("a.txt", "docs")).toContain("already exists");
    expect(state.moveProblem("a.txt", "keep.txt/a.txt")).toContain("is a file, not a folder");
    expect(state.moveProblem("a.txt", "x//a.txt")).toContain("not a valid name");
    expect(state.moveProblem("docs", "docs/old")).toContain("inside itself");
    expect(state.moveProblem("a.txt", "docs/a.txt")).toBeNull();
    expect(state.moveIntoProblem(["a.txt"], "")).toContain("already in that folder");
  });
});

describe("a name nubes leaves out of every sync", () => {
  test("is not called saved: the text stays on the device", async () => {
    await state.refresh(true);
    await state.keepText(".DS_Store", { baseSha: null, text: "a note" });
    expect(await state.saveText(".DS_Store", null, "a note")).toBeNull();
    expect(fake.files("octo/files")[".DS_Store"]).toBeUndefined();
    expect(state.toasts.value.map((t) => t.tone)).toEqual(["error"]);
    expect(state.toasts.value[0]?.text).toContain("Not saved");
    expect((await loadDrafts(LINK)).map((d) => d.text)).toEqual(["a note"]);
  });

  test("the same text saved again is still called saved", async () => {
    await state.refresh(true);
    expect(await state.saveText("keep.txt", null, "K")).toBe("keep.txt");
    expect(state.toasts.value.map((t) => t.text)).toEqual(["Saved keep.txt"]);
  });

  test("is refused before the text is written, .nubesignore's names included", async () => {
    fake.push("octo/files", { ".nubesignore": "*.tmp\n", "old.tmp": "O" });
    await state.refresh(true);
    expect(await state.ignoredProblem("docs/.DS_Store")).toContain("choose another name");
    expect(await state.ignoredProblem("notes.tmp")).toContain("choose another name");
    expect(await state.ignoredProblem("notes.md")).toBeNull();
    // Already left out: renaming it changes nothing.
    expect(await state.ignoredProblem("new.tmp", "old.tmp")).toBeNull();
  });

  test("a file is never moved to it, alone or with its folder", async () => {
    fake.push("octo/files", {
      ".nubesignore": "cache/\n",
      "docs/a.txt": "A",
      "docs/.DS_Store": "x",
    });
    await state.refresh(true);
    await state.move("keep.txt", "Thumbs.db");
    await state.move("docs", "cache");
    await state.moveInto(["keep.txt"], "cache");
    expect(fake.files("octo/files")["keep.txt"]).toBe("K");
    expect(fake.files("octo/files")["docs/a.txt"]).toBe("A");
    expect(state.toasts.value.filter((t) => t.tone === "error")).toHaveLength(3);
    // What was left out already does not keep its folder from moving.
    await state.move("docs", "papers");
    expect(fake.files("octo/files")["papers/a.txt"]).toBe("A");
  });
});

describe("opening another folder", () => {
  const OTHER = { repo: "octo/other", branch: "main", prefix: "" };
  beforeEach(() => {
    fake.addRepo("octo/other");
    fake.push("octo/other", { "keep.txt": "other" });
  });

  test("the changes asked for the first one are not made in it", async () => {
    await state.refresh(true);
    const done = Promise.all([
      state.upload([picked("a.txt", "A")], ""),
      state.remove(["keep.txt"]),
      state.chooseRepo(OTHER),
    ]);
    await done;
    expect(fake.files("octo/other")).toEqual({ "keep.txt": "other" });
    expect(fake.files("octo/files")["keep.txt"]).toBe("K");
    expect(state.sending.value).toBe(false);
  });

  test("files dropped on the first one, read once the second is open, are not sent to it", async () => {
    await state.refresh(true);
    const to = state.link.value;
    await state.chooseRepo(OTHER);
    await state.upload([picked("secret.txt", "S")], "", to);
    expect(fake.files("octo/other")).toEqual({ "keep.txt": "other" });
    expect(state.uploads.value).toEqual([]);
    expect(state.toasts.value.some((t) => /were not added/.test(t.text))).toBe(true);
  });

  test("the files waiting for the first one are not sent to it", async () => {
    await queue({ "waiting.txt": "W" });
    await Promise.all([state.flushPending(), state.chooseRepo(OTHER)]);
    expect(fake.files("octo/other")["waiting.txt"]).toBeUndefined();
    expect(await queued()).toEqual(["waiting.txt"]);
  });

  test("a slow answer about the first one is not shown under the second", async () => {
    const handle = fake.handle.bind(fake);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let asked = () => {};
    const waiting = new Promise<void>((r) => (asked = r));
    fake.handle = async (req: Request) => {
      if (route(req).includes("/repos/octo/files/git/trees/")) {
        asked();
        await gate;
      }
      return handle(req);
    };
    const first = state.refresh(true);
    await waiting;
    const second = state.chooseRepo(OTHER);
    release();
    await Promise.all([first, second]);
    expect(state.link.value).toEqual(OTHER);
    const other = [...(state.remoteState.value?.files.values() ?? [])];
    expect(other.map((f) => f.size)).toEqual(["other".length]);
  });
});

/** Cache Storage, in memory: cache name → stored URLs. */
function fakeCaches() {
  const all = new Map<string, Map<string, Response>>();
  const open = async (name: string) => {
    const c = all.get(name) ?? new Map<string, Response>();
    all.set(name, c);
    return {
      keys: async () => [...c.keys()].map((url) => ({ url })),
      match: async (url: string) => c.get(url)?.clone(),
      put: async (url: string, r: Response) => void c.set(url, r),
      delete: async (r: { url: string }) => c.delete(r.url),
    };
  };
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { open, keys: async () => [...all.keys()], delete: async (n: string) => all.delete(n) },
  });
  return all;
}

describe("a repository emptied, or taken away", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, "caches");
    state.pins.value = [];
  });

  test("the offline copies of its files stay on the device", async () => {
    const caches = fakeCaches();
    const copies = () => caches.get("nubes-pins:octo/files#main#")?.size ?? 0;
    await state.refresh(true);
    await Bun.sleep(0); // the update of the offline copies it starts
    state.pins.value = [""];
    expect(await state.updatePins()).toBe(true);
    expect(copies()).toBe(1);

    fake.addRepo("octo/files");
    await state.refresh();
    await Bun.sleep(0);
    expect(state.toasts.value.some((t) => /octo\/files is empty now/.test(t.text))).toBe(true);
    expect(await state.updatePins()).toBe(false);
    expect(copies()).toBe(1);

    fake.removeRepo("octo/files");
    await state.refresh(true);
    expect(state.checkError.value).toContain("not found");
    expect(copies()).toBe(1);
  });
});

describe("signing out", () => {
  const OTHER = { repo: "octo/other", branch: "main", prefix: "" };
  const draft = (path: string) => ({ path, baseSha: null, text: "a secret thought", at: 1 });
  beforeEach(() => {
    fake.addRepo("octo/other");
    fake.push("octo/other", { "b.txt": "B" });
  });
  afterEach(() => Reflect.deleteProperty(globalThis, "caches"));

  test("erases the offline copies of every folder, not only of the one open", async () => {
    const caches = fakeCaches();
    await state.refresh(true);
    state.pins.value = [""];
    await state.updatePins();
    await state.chooseRepo(OTHER);
    await Bun.sleep(0);
    caches.set("another-app", new Map());
    db.set("nubes-something-else", 1);
    expect(caches.has("nubes-pins:octo/files#main#")).toBe(true);
    expect([...db.keys()].filter((k) => k.startsWith("tree:"))).toHaveLength(2);

    await state.signOut();
    expect([...caches.keys()]).toEqual(["another-app"]);
    expect([...db.keys()]).toEqual(["nubes-something-else"]);
  });

  test("is not undone by an answer that was on its way", async () => {
    const listeners = new Map<string, () => void>();
    const target = {
      visibilityState: "hidden",
      addEventListener: (type: string, fn: () => void) => void listeners.set(type, fn),
      removeEventListener: () => {},
    };
    const page = globalThis as unknown as Record<string, unknown>;
    const { document, window } = page;
    Object.assign(page, { document: target, window: target });
    try {
      // Opened offline: who is signed in is only asked once the network is back.
      const gh = state.session.value?.gh as InstanceType<typeof GitHub>;
      let answer = (_login: string) => {};
      gh.user = () => new Promise((ok) => (answer = ok));
      state.session.value = { gh, login: "" };
      const stop = state.startPolling();
      listeners.get("online")?.();
      stop();
      await state.signOut();
      answer("octo");
      await Bun.sleep(0);
      expect(state.session.value).toBeNull();
    } finally {
      Object.assign(page, { document, window });
    }
  });

  test("says so when the device refuses to erase them", async () => {
    await state.refresh(true);
    await Bun.sleep(0);
    failDeletes = true;
    await state.signOut();
    expect(state.session.value).toBeNull();
    expect(state.toasts.value.some((t) => /could not be erased/.test(t.text))).toBe(true);
  });

  test("names what was never sent of the encrypted folders, this one or another", async () => {
    await state.refresh(true);
    await Bun.sleep(0);
    db.set("tree:octo/diary#main#", { encrypted: true });
    await changeDrafts({ repo: "octo/diary", branch: "main", prefix: "" }, [draft("day.md")]);
    await addPending({ repo: "octo/diary", branch: "main", prefix: "" }, [
      { path: "scan.pdf", file: new Blob(["S"]) },
    ]);
    // Of a folder that is not encrypted: not asked about.
    await changeDrafts(LINK, [draft("plain.md")]);

    expect(await unsent.readableHere()).toEqual([]);
    const items = await unsent.readableHere(true);
    expect(items.map((u) => [u.kind, u.path, unsent.elsewhere(u)])).toEqual([
      ["text", "day.md", "octo/diary"],
      ["file", "scan.pdf", "octo/diary"],
    ]);
    await unsent.eraseHere(items);
    expect(await unsent.readableHere(true)).toEqual([]);
    expect((await loadDrafts(LINK)).map((d) => d.path)).toEqual(["plain.md"]);
  });

  test("the files added offline to the encrypted folder shown are named too, and leave the queue", async () => {
    await state.refresh(true);
    state.remoteState.value = { ...(state.remoteState.value as object), encrypted: true } as never;
    await queue({ "scan.pdf": "S" });
    const items = await unsent.readableHere();
    expect(items.map((u) => [u.kind, u.path, unsent.elsewhere(u)])).toEqual([
      ["file", "scan.pdf", null],
    ]);
    await unsent.eraseHere(items);
    expect(await queued()).toEqual([]);
    expect(state.pendingCount.value).toBe(0);
  });
});

describe("a check that fails", () => {
  test("is told once, and the folder is not called up to date", async () => {
    await state.refresh(true);
    expect(state.checkError.value).toBeNull();
    intercept = () => refusal(500, "Oops");
    await state.refresh();
    await state.refresh();
    expect(state.toasts.value.filter((t) => t.tone === "error")).toHaveLength(1);
    expect(state.checkError.value).toContain("500");
    intercept = () => null;
    await state.refresh();
    expect(state.checkError.value).toBeNull();
  });
});

describe("text typed and not saved", () => {
  test("stays on the device when the token expires, like the files waiting", async () => {
    await state.refresh(true);
    await state.keepText("notes.md", { baseSha: null, text: "long thoughts" });
    await queue({ "a.txt": "A" });
    intercept = () => refusal(401, "Bad credentials");
    await state.refresh(true);
    await Bun.sleep(0); // the sign-out it starts
    expect(state.session.value).toBeNull();
    expect(state.signedOutBecause.value).toContain("expired");
    expect((await loadDrafts(LINK)).map((d) => [d.path, d.text])).toEqual([
      ["notes.md", "long thoughts"],
    ]);
    expect(await queued()).toEqual(["a.txt"]);
  });

  test("does not touch what another tab keeps, and the latest text wins", async () => {
    const theirs = { path: "theirs.md", baseSha: null, text: "T", at: 1 };
    await changeDrafts(LINK, [theirs]);
    const first = state.keepText("mine.md", { baseSha: null, text: "o" });
    void state.keepText("mine.md", { baseSha: null, text: "on" });
    void state.keepText("mine.md", { baseSha: null, text: "one" });
    await first;
    expect((await loadDrafts(LINK)).map((d) => [d.path, d.text])).toEqual([
      ["theirs.md", "T"],
      ["mine.md", "one"],
    ]);
    expect(state.wouldLose()).toBe(false);
    await state.keepText("mine.md", null);
    expect((await loadDrafts(LINK)).map((d) => d.path)).toEqual(["theirs.md"]);
  });

  test("saving or discarding it leaves what another tab typed over the same file since", async () => {
    const elsewhere = (text: string) =>
      changeDrafts(LINK, [{ path: "note.md", baseSha: null, text, at: 2 }]);
    const kept = async () => (await loadDrafts(LINK)).map((d) => d.text);
    await state.refresh(true);
    await state.keepText("note.md", { baseSha: null, text: "from this tab" });
    await elsewhere("longer, from the other tab");
    expect(await state.saveText("note.md", null, "from this tab")).toBe("note.md");
    await state.keepText("note.md", null);
    expect(await kept()).toEqual(["longer, from the other tab"]);
    expect(state.unsaved.value.map((d) => d.text)).toEqual(["longer, from the other tab"]);

    // Opened again from what was kept, then discarded without typing.
    await state.keepText("note.md", null, "an older one");
    expect(await kept()).toEqual(["longer, from the other tab"]);
    await state.keepText("note.md", null, "longer, from the other tab");
    expect(await kept()).toEqual([]);
  });

  test("typing then discarding at once leaves nothing behind", async () => {
    const typing = state.keepText("note.md", { baseSha: null, text: "o" });
    void state.keepText("note.md", { baseSha: null, text: "on" });
    void state.keepText("note.md", null);
    await typing;
    expect(await loadDrafts(LINK)).toEqual([]);
  });

  test("warns before leaving when the device cannot keep it", async () => {
    failReads = 1;
    await state.keepText("mine.md", { baseSha: null, text: "one" });
    expect(state.wouldLose()).toBe(true);
    expect(state.toasts.value.some((t) => t.tone === "error")).toBe(true);
    await state.keepText("mine.md", { baseSha: null, text: "one two" });
    expect(state.wouldLose()).toBe(false);
  });
});
