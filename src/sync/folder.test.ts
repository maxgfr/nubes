/** Folder sync of an encrypted pool: nothing in clear, nothing deleted, when a repository lost its key. */
import { describe, expect, mock, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeGitHub } from "../../test/fake-github";

const db = new Map<string, unknown>();
mock.module("../store/idb", () => ({
  idbGet: async (key: string) => db.get(key),
  idbSet: async (key: string, value: unknown) => void db.set(key, value),
  idbDel: async (key: string) => void db.delete(key),
  idbKeys: async (prefix: string) => [...db.keys()].filter((k) => k.startsWith(prefix)),
  idbUpdate: async (key: string, fn: (v: unknown) => unknown) => {
    const next = fn(db.get(key));
    db.set(key, next);
    return next;
  },
}));

const { gitBlobSha, loadEngineSync } = await import("../engine");
const { GitHub } = await import("../github/client");
const { Pool } = await import("../github/pool");
const { syncFolder } = await import("./folder");

setDefaultTimeout(30_000);
loadEngineSync(readFileSync(join(import.meta.dir, "../engine/pkg/nubes_engine_bg.wasm")));

/** A flat directory in memory, as the File System Access API shows it. */
function directory(files: Map<string, string>) {
  const file = (name: string) => ({
    kind: "file" as const,
    getFile: async () => new File([files.get(name) ?? ""], name, { lastModified: 1 }),
    createWritable: async () => ({
      write: async (d: Blob) => void files.set(name, await d.text()),
      close: async () => {},
    }),
  });
  return {
    name: "root",
    kind: "directory" as const,
    async *entries() {
      for (const name of files.keys()) yield [name, file(name)];
    },
    getFileHandle: async (name: string, o?: { create?: boolean }) => {
      if (!files.has(name) && !o?.create) throw new DOMException(`no ${name}`, "NotFoundError");
      return file(name);
    },
    removeEntry: async (name: string) => void files.delete(name),
  };
}

describe("files that cannot be read any more", () => {
  /** A pool of two repositories, one file in each, synced with a local folder. */
  async function two(passphrase?: string) {
    const fake = createFakeGitHub();
    const gh = new GitHub("test-token", {
      api: "https://api.test",
      fetch: (input, init) => fake.handle(new Request(input, init)),
      sleep: async () => {},
    });
    const open = () => new Pool(gh, { owner: "octo", name: "box", maxSize: 1024 ** 3 });
    const pool = open();
    if (passphrase) await pool.initEncryption(passphrase);
    const files = new Map([["one.txt", "one"]]);
    const linked = {
      handle: directory(files) as unknown as FileSystemDirectoryHandle,
      name: "root",
      base: { head: null, files: {} },
      lastSync: 0,
    };
    await syncFolder(pool, linked, "laptop");
    fake.setSize("octo/box-1", 2 * 1024 ** 3);
    files.set("two.txt", "two");
    await syncFolder(pool, linked, "laptop");
    expect(fake.hasRepo("octo/box-2")).toBe(true);
    /** The page was reloaded: it knows nothing but what the folder's link keeps. */
    const again = async () => {
      const p = open();
      p.cipher = pool.cipher;
      return syncFolder(p, linked, "laptop");
    };
    return { fake, files, again };
  }

  for (const repo of ["octo/box-1", "octo/box-2"]) {
    test(`are not deleted here when ${repo} is gone, or hidden from the token`, async () => {
      const { fake, files, again } = await two();
      fake.removeRepo(repo);
      await expect(again()).rejects.toThrow(repo);
      expect([...files.keys()]).toEqual(["one.txt", "two.txt"]);
      expect(fake.hasRepo(repo)).toBe(false);
    });

    test(`nor when ${repo} was emptied, history included`, async () => {
      const { fake, files, again } = await two();
      fake.addRepo(repo);
      await expect(again()).rejects.toThrow(repo);
      expect([...files.keys()]).toEqual(["one.txt", "two.txt"]);
      expect(fake.commitCount(repo)).toBe(0);
    });

    test(`nor when ${repo} was made again by another device`, async () => {
      const { fake, files, again } = await two();
      const meta = fake.files(repo)[".nubes/meta.json"] as string;
      fake.addRepo(repo);
      fake.push(repo, { ".nubes/meta.json": meta });
      await expect(again()).rejects.toThrow(`${repo} is not the repository of the last sync`);
      expect([...files.keys()]).toEqual(["one.txt", "two.txt"]);
      expect(fake.commitCount(repo)).toBe(1);
    });
  }

  test("nor when the manifest that describes them was deleted", async () => {
    const { fake, files, again } = await two("correct horse battery staple");
    fake.push("octo/box-2", { ".nubes/manifest.json": null });
    await expect(again()).rejects.toThrow("manifest.json does not describe it");
    expect([...files.keys()]).toEqual(["one.txt", "two.txt"]);
  });

  test("a file really deleted elsewhere is still deleted here", async () => {
    const { fake, files, again } = await two();
    fake.push("octo/box-2", { "two.txt": null });
    await again();
    expect([...files.keys()]).toEqual(["one.txt"]);
  });
});

describe("a file saved here while the sync downloads", () => {
  /** A synced folder; `during` runs when the next blob is asked for. */
  async function synced(before: Record<string, string>) {
    const fake = createFakeGitHub();
    fake.addRepo("octo/files");
    let during: (() => void) | null = null;
    const gh = new GitHub("test-token", {
      api: "https://api.test",
      fetch: (input, init) => {
        const req = new Request(input, init);
        if (req.method === "GET" && req.url.includes("/git/blobs/")) {
          during?.();
          during = null;
        }
        return fake.handle(req);
      },
      sleep: async () => {},
    });
    const pool = new Pool(gh, null, { full: "octo/files", branch: "main", prefix: "" });
    const files = new Map(Object.entries(before));
    const linked = {
      handle: directory(files) as unknown as FileSystemDirectoryHandle,
      name: "root",
      base: { head: null, files: {} },
      lastSync: 0,
    };
    await syncFolder(pool, linked, "laptop");
    return {
      fake,
      files,
      sync: (fn?: () => void) => {
        during = fn ?? null;
        return syncFolder(pool, linked, "laptop");
      },
    };
  }
  const copies = (files: Iterable<string>) => [...files].filter((p) => p.includes(".conflict-"));

  test("is not replaced: the next sync keeps both", async () => {
    const { fake, files, sync } = await synced({ "a.txt": "one" });
    fake.push("octo/files", { "a.txt": "from the phone" });
    const res = await sync(() => files.set("a.txt", "typed just now"));
    expect(res.left).toEqual(["a.txt"]);
    expect(files.get("a.txt")).toBe("typed just now");

    expect((await sync()).left).toEqual([]);
    expect(files.get("a.txt")).toBe("from the phone");
    expect(copies(files.keys()).map((p) => files.get(p))).toEqual(["typed just now"]);
  });

  test("nor when it did not exist before, or was to be deleted", async () => {
    const { fake, files, sync } = await synced({ "z.txt": "old" });
    fake.push("octo/files", { "a.txt": "from the phone", "z.txt": null });
    const res = await sync(() => {
      files.set("a.txt", "made here");
      files.set("z.txt", "edited here");
    });
    expect(res.left.sort()).toEqual(["a.txt", "z.txt"]);
    expect(files.get("a.txt")).toBe("made here");
    expect(files.get("z.txt")).toBe("edited here");
    await sync();
    expect(fake.files("octo/files")["z.txt"]).toBe("edited here");
    expect([...files.values()].sort()).toEqual(["edited here", "from the phone", "made here"]);
  });

  test("nor in a conflict: the three versions are kept", async () => {
    const { fake, files, sync } = await synced({ "a.txt": "one" });
    fake.push("octo/files", { "a.txt": "from the phone" });
    files.set("a.txt", "first edit");
    const res = await sync(() => files.set("a.txt", "second, longer edit"));
    expect(res.left).toEqual(["a.txt"]);
    expect(files.get("a.txt")).toBe("second, longer edit");
    expect(copies(Object.keys(fake.files("octo/files")))).toHaveLength(1);
    await sync();
    expect(Object.values(fake.files("octo/files"))).toContain("first edit");
    expect(files.get("a.txt")).toBe("from the phone");
    expect([...files.values()]).toContain("second, longer edit");
  });
});

describe("a folder linked again, its last sync forgotten", () => {
  for (const passphrase of [undefined, "correct horse battery staple"])
    test(`loses nothing, and copies only what changed here (${passphrase ? "encrypted" : "plain"})`, async () => {
      const fake = createFakeGitHub();
      fake.addRepo("octo/files");
      const gh = new GitHub("test-token", {
        api: "https://api.test",
        fetch: (input, init) => fake.handle(new Request(input, init)),
        sleep: async () => {},
      });
      const open = () => new Pool(gh, null, { full: "octo/files", branch: "main", prefix: "" });
      const pool = open();
      if (passphrase) await pool.initEncryption(passphrase);
      const files = new Map([
        ["same.txt", "same"],
        ["behind.txt", "version 1"],
        ["edited.txt", "before"],
        ["deleted-there.txt", "still here"],
        ["deleted-here.txt", "still there"],
      ]);
      const link = () => ({
        handle: directory(files) as unknown as FileSystemDirectoryHandle,
        name: "root",
        base: { head: null, files: {} },
        lastSync: 0,
      });
      await syncFolder(pool, link(), "laptop");
      // Since then: two versions and a deletion from the phone, an edit and a deletion here.
      for (const text of ["version 2", "version 3"]) {
        const data = new TextEncoder().encode(text);
        const sha = gitBlobSha(data);
        await pool.apply(async (s) => {
          await pool.put(data, sha, s, "behind.txt");
          return [{ path: "behind.txt", sha }];
        }, "phone");
      }
      await pool.apply(() => [{ path: "deleted-there.txt", sha: null }], "phone");
      files.set("edited.txt", "after, here");
      files.delete("deleted-here.txt");

      const reloaded = open();
      reloaded.cipher = pool.cipher;
      const linked = link();
      const { plan: p } = await syncFolder(reloaded, linked, "laptop");
      expect(p.summary).toMatchObject({ deleteLocal: 0, deleteRemote: 0, conflicts: 1 });
      const copy = [...files.keys()].find((f) => f.includes(".conflict-")) as string;
      expect(Object.fromEntries(files)).toEqual({
        "same.txt": "same",
        "behind.txt": "version 3",
        "edited.txt": "before",
        [copy]: "after, here",
        "deleted-there.txt": "still here",
        "deleted-here.txt": "still there",
      });
      expect([...(await reloaded.state()).files.keys()].sort()).toEqual([...files.keys()].sort());

      const again = await syncFolder(reloaded, linked, "laptop");
      expect(again.plan.actions).toEqual([]);
      expect(again.committed).toBe(false);
    });
});

describe("folder sync", () => {
  test("an encrypted pool whose second repository lost its key is refused", async () => {
    const fake = createFakeGitHub();
    const gh = new GitHub("test-token", {
      api: "https://api.test",
      fetch: (input, init) => fake.handle(new Request(input, init)),
      sleep: async () => {},
    });
    const pool = new Pool(gh, { owner: "octo", name: "box", maxSize: 1024 ** 3 });
    await pool.initEncryption("correct horse battery staple");
    const files = new Map([["one.txt", "SECRET one"]]);
    const linked = {
      handle: directory(files) as unknown as FileSystemDirectoryHandle,
      name: "root",
      base: { head: null, files: {} },
      lastSync: 0,
    };
    await syncFolder(pool, linked, "laptop");
    fake.setSize("octo/box-1", 2 * 1024 ** 3);
    files.set("two.txt", "SECRET two");
    await syncFolder(pool, linked, "laptop");
    expect(Object.keys(fake.files("octo/box-2"))).toContain("two.txt.pqbox");

    fake.push("octo/box-2", { ".nubes/key.json": null });
    files.set("three.txt", "SECRET three");
    files.set("two.txt", "SECRET two, edited");
    await expect(syncFolder(pool, linked, "laptop")).rejects.toThrow("octo/box-2");
    for (const repo of ["octo/box-1", "octo/box-2"])
      expect(fake.blobs(repo).join("\n")).not.toContain("SECRET");
    expect([...files.keys()].sort()).toEqual(["one.txt", "three.txt", "two.txt"]);
    expect(files.get("two.txt")).toBe("SECRET two, edited");
  });

  test("and nothing is deleted here when that repository only shows its encrypted files", async () => {
    const fake = createFakeGitHub();
    const gh = new GitHub("test-token", {
      api: "https://api.test",
      fetch: (input, init) => fake.handle(new Request(input, init)),
      sleep: async () => {},
    });
    const pool = new Pool(gh, { owner: "octo", name: "box", maxSize: 1024 ** 3 });
    await pool.initEncryption("correct horse battery staple");
    fake.setSize("octo/box-1", 2 * 1024 ** 3);
    const files = new Map([["one.txt", "SECRET one"]]);
    const linked = {
      handle: directory(files) as unknown as FileSystemDirectoryHandle,
      name: "root",
      base: { head: null, files: {} },
      lastSync: 0,
    };
    await syncFolder(pool, linked, "laptop");
    for (const repo of ["octo/box-1", "octo/box-2"])
      if (fake.hasRepo(repo) && fake.files(repo)["one.txt.pqbox"])
        fake.push(repo, { ".nubes/key.json": null, ".nubes/manifest.json": null });
    await expect(syncFolder(pool, linked, "laptop")).rejects.toThrow("no longer in the repository");
    expect([...files.keys()]).toEqual(["one.txt"]);
  });

  test("a version 1 folder is still downloaded with a token that only reads", async () => {
    const fake = createFakeGitHub({ tokens: ["test-token", "read-only"] });
    fake.readOnly.add("read-only");
    fake.addRepo("octo/files");
    const target = { full: "octo/files", branch: "main", prefix: "" };
    const open = (token: string) =>
      new Pool(
        new GitHub(token, {
          api: "https://api.test",
          fetch: (input, init) => fake.handle(new Request(input, init)),
          sleep: async () => {},
        }),
        null,
        target,
      );
    const pool = open("test-token");
    const data = new TextEncoder().encode("one");
    const plainSha = gitBlobSha(data);
    const key = await pool.initEncryption("correct horse battery staple");
    await pool.apply(async (s) => {
      await pool.put(data, plainSha, s, "a.txt");
      return [{ path: "a.txt", sha: plainSha }];
    }, "add");
    const manifest = JSON.parse(fake.files("octo/files")[".nubes/manifest.json"] as string);
    const { size, blobSha } = manifest.files["a.txt"];
    const v1 = { version: 1, files: { "a.txt": { plainSha, size, blobSha } } };
    fake.push("octo/files", { ".nubes/manifest.json": JSON.stringify(v1) });

    const files = new Map<string, string>();
    const linked = {
      handle: directory(files) as unknown as FileSystemDirectoryHandle,
      name: "root",
      base: { head: null, files: {} },
      lastSync: 0,
    };
    const reader = open("read-only");
    reader.cipher = key;
    await syncFolder(reader, linked, "laptop");
    expect([...files]).toEqual([["a.txt", "one"]]);
  });

  for (const version of [2, 1])
    test(`a locked folder is not synced: nothing changes on either side (manifest version ${version})`, async () => {
      const fake = createFakeGitHub();
      fake.addRepo("octo/files");
      const gh = new GitHub("test-token", {
        api: "https://api.test",
        fetch: (input, init) => fake.handle(new Request(input, init)),
        sleep: async () => {},
      });
      const target = { full: "octo/files", branch: "main", prefix: "" };
      const pool = new Pool(gh, null, target);
      await pool.initEncryption("correct horse battery staple");
      const files = new Map([
        ["a.txt", "deleted elsewhere"],
        ["b.txt", "unchanged"],
      ]);
      const linked = {
        handle: directory(files) as unknown as FileSystemDirectoryHandle,
        name: "root",
        base: { head: null, files: {} },
        lastSync: 0,
      };
      await syncFolder(pool, linked, "laptop");
      await pool.apply(() => [{ path: "a.txt", sha: null }], "elsewhere");
      if (version === 1) {
        const manifest = JSON.parse(fake.files("octo/files")[".nubes/manifest.json"] as string);
        const { size, blobSha } = manifest.files["b.txt"];
        const plainSha = gitBlobSha(new TextEncoder().encode("unchanged"));
        const v1 = { version: 1, files: { "b.txt": { plainSha, size, blobSha } } };
        fake.push("octo/files", { ".nubes/manifest.json": JSON.stringify(v1) });
      }
      const before = fake.commitCount("octo/files");

      const reloaded = new Pool(gh, null, target);
      const base = structuredClone(linked.base);
      await expect(syncFolder(reloaded, linked, "laptop")).rejects.toThrow("enter its passphrase");
      expect([...files.keys()]).toEqual(["a.txt", "b.txt"]);
      expect(linked.base).toEqual(base);
      expect(fake.commitCount("octo/files")).toBe(before);

      await reloaded.unlock(await reloaded.state(), "correct horse battery staple");
      await syncFolder(reloaded, linked, "laptop");
      expect([...files]).toEqual([["b.txt", "unchanged"]]);
    });
});
