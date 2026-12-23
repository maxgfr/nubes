/**
 * The offline upload queue: files added without a network stay on the
 * device until the repository has them, whatever goes wrong on the way.
 */
import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeGitHub, type FakeGitHub } from "../test/fake-github";

// IndexedDB, in memory. `failReads` makes the next reads fail, as WebKit's
// "Connection to Indexed Database server lost" does.
const db = new Map<string, unknown>();
let failReads = 0;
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
    db.delete(key);
  },
}));

const { loadEngineSync } = await import("./engine");
const { GitHub } = await import("./github/client");
const { addPending, dropPending, pendingFiles } = await import("./store/offline");
const state = await import("./state");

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
  state.uploads.value = [];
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
