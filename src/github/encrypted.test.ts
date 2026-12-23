import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeGitHub } from "../../test/fake-github";
import { type Cipher, cipherFor, lockKey, newCipher, unlockKey, wrapKey } from "../crypto";
import { gitBlobSha, loadEngineSync, MAX_BLOB, MAX_ENCRYPTED_BLOB } from "../engine";
import { GitHub } from "./client";
import { Pool } from "./pool";
import { LockedError, NoLongerEncryptedError, Remote, type Sealed } from "./repo";

setDefaultTimeout(30_000);
loadEngineSync(readFileSync(join(import.meta.dir, "../engine/pkg/nubes_engine_bg.wasm")));

const PASS = "correct horse battery staple";
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

function setup(prefix = "") {
  const fake = createFakeGitHub();
  fake.addRepo("octo/files");
  const gh = new GitHub("test-token", {
    api: "https://api.test",
    fetch: (input, init) => fake.handle(new Request(input, init)),
    sleep: async () => {},
  });
  const remote = () => new Remote(gh, { full: "octo/files", branch: "main", prefix });
  return { fake, gh, remote };
}

/** Uploads and commits files through `r` (as the app and the CLI do). */
async function write(r: Remote, files: Record<string, string | null>) {
  return r.apply(async (s) => {
    const out = [];
    for (const [path, content] of Object.entries(files)) {
      if (content === null) out.push({ path, sha: null });
      else {
        const data = bytes(content);
        const sha = gitBlobSha(data);
        await r.put(data, sha, s);
        out.push({ path, sha });
      }
    }
    return out;
  }, "test");
}

describe("encrypted folder", () => {
  test("files are stored as <path>.pqbox with a manifest; the state shows plain paths and ids", async () => {
    const { fake, remote } = setup();
    const a = remote();
    await a.initEncryption(PASS);
    await write(a, { "notes/secret.md": "the plan", "b.txt": "B" });

    const stored = fake.files("octo/files");
    expect(Object.keys(stored).sort()).toEqual([
      ".nubes/key.json",
      ".nubes/manifest.json",
      ".nubes/meta.json",
      "b.txt.pqbox",
      "notes/secret.md.pqbox",
    ]);
    // GitHub sees neither the content nor the key.
    expect(stored["notes/secret.md.pqbox"]).not.toContain("the plan");
    const keyFile = JSON.parse(stored[".nubes/key.json"] as string);
    expect(keyFile).toMatchObject({
      format: "nubes-key",
      version: 1,
    });
    expect(stored[".nubes/key.json"]).not.toContain(JSON.parse(a.cipher?.secret ?? "{}").secretKey);
    const meta = JSON.parse(stored[".nubes/meta.json"] as string);
    expect(meta).toMatchObject({ version: 4, mode: "pqbox", suite: "pqbox-max" });
    expect(meta.publicKey).toBe(a.cipher?.publicKey);
    const manifest = JSON.parse(stored[".nubes/manifest.json"] as string);
    expect(manifest.version).toBe(2);
    expect(Object.keys(manifest.files["b.txt"]).sort()).toEqual(["blobSha", "id", "size"]);
    expect(manifest.files["b.txt"].size).toBe(1);
    // Nor an id of the content, which would tell whether a guess of it is right.
    for (const blob of fake.blobs("octo/files"))
      for (const plain of ["the plan", "B"]) expect(blob).not.toContain(gitBlobSha(bytes(plain)));

    const s = await a.state();
    expect(s.encrypted).toBe(true);
    expect([...s.files.keys()].sort()).toEqual(["b.txt", "notes/secret.md"]);
    expect(s.files.get("b.txt")?.sha).toBe(gitBlobSha(bytes("B")));
    expect(text(await a.get(gitBlobSha(bytes("the plan"))))).toBe("the plan");
  });

  test("another device unlocks with the passphrase; without it, it can list but not read", async () => {
    const { remote } = setup("vault");
    const a = remote();
    await a.initEncryption(PASS);
    await write(a, { "x.txt": "hidden" });

    const b = remote();
    const s = await b.state();
    expect([...s.files.keys()]).toEqual(["x.txt"]);
    const sha = s.files.get("x.txt")?.sha as string;
    await expect(b.get(sha)).rejects.toBeInstanceOf(LockedError);
    await expect(b.unlock(s, "wrong passphrase")).rejects.toThrow("Wrong passphrase");
    await b.unlock(s, PASS);
    expect(text(await b.get(sha))).toBe("hidden");
    expect(b.cipher?.secret).toBe(a.cipher?.secret);
  });

  test("a move reuses the encrypted blob; a delete leaves the manifest", async () => {
    const { fake, remote } = setup();
    const a = remote();
    await a.initEncryption(PASS);
    await write(a, { "a.txt": "A" });
    const blobs = () => fake.log.filter((l) => l === "POST /repos/octo/files/git/blobs").length;
    const before = blobs();
    await a.apply((s) => {
      const f = s.files.get("a.txt");
      return f
        ? [
            { path: "moved/a.txt", sha: f.sha },
            { path: "a.txt", sha: null },
          ]
        : [];
    }, "move");
    // Only the new manifest was uploaded.
    expect(blobs()).toBe(before + 1);
    expect(Object.keys(fake.files("octo/files"))).toContain("moved/a.txt.pqbox");
    await write(a, { "moved/a.txt": null });
    const s = await a.state();
    expect(s.files.size).toBe(0);
    expect(s.manifest?.files).toEqual({});
  });

  test("an old version is found through the manifest of that commit", async () => {
    const { remote } = setup();
    const a = remote();
    await a.initEncryption(PASS);
    const v1 = (await write(a, { "n.md": "v1" })) as string;
    await write(a, { "n.md": "v2" });
    const b = remote();
    await b.unlock(await b.state(), PASS);
    const old = await b.versionAt("n.md", v1);
    expect(old).toBe(gitBlobSha(bytes("v1")));
    expect(text(await b.get(old as string))).toBe("v1");
  });

  test("only an empty folder can become encrypted; files not written by nubes are left alone", async () => {
    const { fake, remote } = setup();
    fake.push("octo/files", { "plain.txt": "p" });
    await expect(remote().initEncryption(PASS)).rejects.toThrow("already has 1 plain file");

    const other = setup();
    const a = other.remote();
    await a.initEncryption(PASS);
    other.fake.push("octo/files", { "README.md": "added on github.com" });
    const s = await a.state();
    expect(s.files.size).toBe(0);
    expect(s.foreign).toEqual(["README.md"]);
  });
});

describe("pqbox", () => {
  test("round trip; a wrong key or an altered file is refused", async () => {
    const c = await newCipher();
    const data = bytes("hello, encrypted world");
    const sealed = await c.encrypt(data);
    expect(text(sealed)).not.toContain("hello");
    expect(sealed).not.toEqual(await c.encrypt(data));
    expect(text(await c.decrypt(sealed))).toBe("hello, encrypted world");
    // The kept form gives the same key back.
    const back = await cipherFor(c.secret);
    expect(back.publicKey).toBe(c.publicKey);
    expect(text(await back.decrypt(sealed))).toBe("hello, encrypted world");

    const other = await newCipher();
    await expect(other.decrypt(sealed)).rejects.toThrow("cannot be decrypted");
    for (const i of [0, 5, sealed.length >> 1, sealed.length - 1]) {
      const bad = sealed.slice();
      bad[i] = (bad[i] as number) ^ 1;
      await expect(c.decrypt(bad)).rejects.toThrow("cannot be decrypted");
    }
    await expect(c.decrypt(sealed.subarray(0, sealed.length - 1))).rejects.toThrow();
    // Halves of two different key pairs are refused.
    const mixed = JSON.stringify({
      secretKey: JSON.parse(c.secret).secretKey,
      publicKey: other.publicKey,
    });
    await expect(cipherFor(mixed)).rejects.toThrow("Invalid folder key");
    await expect(cipherFor("AGE-SECRET-KEY-1")).rejects.toThrow("Invalid folder key");
  });

  test("key.json: the passphrase opens it; a wrong one, or any change, is refused", async () => {
    const c = await newCipher();
    const file = await lockKey(c, PASS);
    expect((await unlockKey(file, PASS)).secret).toBe(c.secret);
    await expect(unlockKey(file, "wrong")).rejects.toThrow("Wrong passphrase");
    const edit = (f: (k: { version: number; salt: string; key: string }) => void) => {
      const k = JSON.parse(text(file));
      f(k);
      return bytes(JSON.stringify(k));
    };
    const salt = edit((k) => {
      k.salt = btoa("\0".repeat(16));
    });
    await expect(unlockKey(salt, PASS)).rejects.toThrow("Wrong passphrase");
    const tampered = edit((k) => {
      k.key = `${k.key.slice(0, -4)}AAA=`;
    });
    await expect(unlockKey(tampered, PASS)).rejects.toThrow("Wrong passphrase");
    // A salt pqbox refuses (under 16 bytes), another version, not JSON.
    const short = edit((k) => {
      k.salt = btoa("\0".repeat(8));
    });
    await expect(unlockKey(short, PASS)).rejects.toThrow();
    const v2 = edit((k) => {
      k.version = 2;
    });
    await expect(unlockKey(v2, PASS)).rejects.toThrow("Unsupported");
    await expect(unlockKey(bytes("not json"), PASS)).rejects.toThrow("Invalid");
  });

  test("the passphrase key is the CLI's (cli/src/crypt.rs known answer)", async () => {
    const k = await wrapKey("correct horse battery staple", new Uint8Array(16).fill(7));
    expect(Buffer.from(k).toString("hex")).toBe(
      "3c4a017a245e59722053c68e57a8bc01cefbd4590165aec1d7a08caedf8f5b6a",
    );
  });
});

describe("compatibility", () => {
  const fixture = (name: string) =>
    new Uint8Array(readFileSync(join(import.meta.dir, "../../test/fixtures/encrypted-v1", name)));

  test("the frozen version 1 folder still opens (test/fixtures/encrypted-v1)", async () => {
    const c = await unlockKey(fixture("key.json"), PASS);
    expect(text(await c.decrypt(fixture("hello.txt.pqbox")))).toBe(
      "hello from nubes key file version 1\n",
    );
  });

  test("a folder encrypted with age (format version 2) is refused with a clear message", async () => {
    const { fake, remote } = setup();
    fake.push("octo/files", {
      ".nubes/meta.json": '{"format":"nubes","version":2,"mode":"age"}',
      ".nubes/key.age": "age-encryption.org/v1",
      "a.txt.age": "age-encryption.org/v1",
    });
    await expect(remote().state()).rejects.toThrow("encrypted with age by an older nubes");
  });

  test("a manifest of another version is refused", async () => {
    const { fake, remote } = setup();
    const a = remote();
    await a.initEncryption(PASS);
    await write(a, { "x.txt": "x" });
    // Whatever its entries look like: the version is read first.
    for (const files of ["{}", '{"x.txt":{"sealed":"AAAA"}}', "[1]"]) {
      fake.push("octo/files", { ".nubes/manifest.json": `{"version":3,"files":${files}}` });
      await expect(remote().state()).rejects.toThrow(
        /Unsupported .nubes\/manifest.json \(version 3\): .*update nubes on this device/,
      );
    }
  });
});

describe("manifest versions", () => {
  const MANIFEST = ".nubes/manifest.json";
  const read = (fake: ReturnType<typeof createFakeGitHub>) =>
    JSON.parse(fake.files("octo/files")[MANIFEST] as string);

  /** Puts the manifest back in version 1, as nubes wrote it before: plain ids in clear. */
  function asVersion1(fake: ReturnType<typeof createFakeGitHub>, c: Cipher) {
    const files: Record<string, unknown> = {};
    for (const [path, e] of Object.entries<Sealed>(read(fake).files))
      files[path] = {
        plainSha: c.openId(e.id as string, e.blobSha, path),
        size: e.size,
        blobSha: e.blobSha,
      };
    return fake.push("octo/files", {
      [MANIFEST]: `${JSON.stringify({ version: 1, files }, null, 2)}\n`,
    });
  }

  const open = (gh: GitHub, cipher: Cipher | null) => {
    const p = new Pool(gh, null, { full: "octo/files", branch: "main", prefix: "" });
    p.cipher = cipher;
    return p;
  };

  async function version1() {
    const t = setup();
    const r = t.remote();
    const cipher = await r.initEncryption(PASS);
    await write(r, { "a.txt": "A", "b/c.txt": "C" });
    const at = asVersion1(t.fake, cipher);
    return { ...t, cipher, at };
  }

  test("a version 1 folder reads the same, and is rewritten by the next change, alone or not", async () => {
    const { fake, gh, cipher, at } = await version1();
    const p = open(gh, cipher);
    const s = await p.state();
    expect(s.files.get("a.txt")?.sha).toBe(gitBlobSha(bytes("A")));
    expect(text(await p.get(gitBlobSha(bytes("C"))))).toBe("C");
    expect(read(fake).version).toBe(1); // reading changes nothing

    const before = fake.files("octo/files");
    await p.ensureMeta(s);
    const after = fake.files("octo/files");
    expect(read(fake).version).toBe(2);
    expect(after[MANIFEST]).not.toContain("plainSha");
    expect(after[MANIFEST]).not.toContain(gitBlobSha(bytes("A")));
    for (const [path, content] of Object.entries(before))
      if (path !== MANIFEST) expect(after[path]).toBe(content);
    const again = await p.state();
    expect(again.hasMeta).toBe(true);
    expect([...again.files]).toEqual([...s.files]);
    const commits = fake.commitCount("octo/files");
    await p.ensureMeta(again);
    expect(fake.commitCount("octo/files")).toBe(commits);

    // The version kept in the history still opens.
    expect(await p.versionAt("a.txt", at)).toBe(gitBlobSha(bytes("A")));
    // Another device.
    const other = open(gh, null);
    await other.unlock(await other.state(), PASS);
    expect(text(await other.get((await other.state()).files.get("a.txt")?.sha as string))).toBe(
      "A",
    );
  });

  test("two devices rewriting it at the same time both end on the same folder", async () => {
    const { fake, gh, cipher } = await version1();
    const [p, q] = [open(gh, cipher), open(gh, cipher)];
    const [s, u] = [await p.state(), await q.state()];
    await p.ensureMeta(s);
    await q.ensureMeta(u); // built on the old commit: refused by GitHub, not an error
    expect(read(fake).version).toBe(2);
    expect([...(await q.state()).files]).toEqual([...s.files]);
  });

  test("a locked device can delete in either version, and only keeps the version it found", async () => {
    const { fake, gh, cipher } = await version1();
    const drop = (path: string) =>
      open(gh, null).apply((s) => (s.files.has(path) ? [{ path, sha: null }] : []), "rm");
    await drop("a.txt");
    expect(read(fake).version).toBe(1);
    expect(Object.keys(read(fake).files)).toEqual(["b/c.txt"]);
    const p = open(gh, cipher);
    await p.ensureMeta(await p.state());
    const kept = read(fake).files["b/c.txt"];
    await p.apply(async (s) => {
      await p.put(bytes("D"), gitBlobSha(bytes("D")), s);
      return [{ path: "d.txt", sha: gitBlobSha(bytes("D")) }];
    }, "add");
    // An entry that does not change keeps its bytes.
    expect(read(fake).files["b/c.txt"]).toEqual(kept);
    await drop("d.txt");
    expect(read(fake)).toEqual({ version: 2, files: { "b/c.txt": kept } });

    // Without the key the content ids are not known: a move is refused, not written wrong.
    const locked = open(gh, null);
    await expect(
      locked.apply((s) => [{ path: "x.txt", sha: s.files.get("b/c.txt")?.sha as string }], "mv"),
    ).rejects.toBeInstanceOf(LockedError);
  });

  test("an entry given another name, another blob or a plain id is refused", async () => {
    const { fake, gh, cipher } = await version1();
    const p = open(gh, cipher);
    await p.ensureMeta(await p.state());
    const files = read(fake).files;
    const [one, two] = [files["a.txt"], files["b/c.txt"]];
    const target = "octo/files";
    const good = (await gh.head(target, "main")) as string;
    const stored = (blobs: Record<string, string>) =>
      Object.entries(blobs).map(([path, sha]) => ({ path: `${path}.pqbox`, sha }));
    for (const [entries, blobs] of [
      // The id of another file.
      [{ "a.txt": one, "b/c.txt": { ...two, id: one.id } }, {}],
      // Two files that swapped names, stored blobs included.
      [
        { "a.txt": two, "b/c.txt": one },
        { "a.txt": two.blobSha, "b/c.txt": one.blobSha },
      ],
      // An id in clear, as in version 1.
      [{ "a.txt": { size: 1, blobSha: one.blobSha, plainSha: gitBlobSha(bytes("Z")) } }, {}],
    ] as const) {
      const json = bytes(JSON.stringify({ version: 2, files: entries }));
      const tree = await gh.createTree(target, await gh.commitTree(target, good), [
        ...stored(blobs),
        { path: MANIFEST, sha: await gh.createBlob(target, json) },
      ]);
      const head = (await gh.head(target, "main")) as string;
      await gh.updateRef(target, "main", await gh.createCommit(target, "tamper", tree, [head]));
      await expect(open(gh, cipher).state()).rejects.toThrow("manifest.json was altered");
    }
  });

  test("the key of another folder never writes: nothing is rewritten nor sent before the passphrase", async () => {
    const { fake, gh, cipher } = await version1();
    // A folder made again in the place of another, or files an older nubes sealed with that key.
    const wrong = await newCipher();
    const empty = await gh.createBlob("octo/files", await wrong.encrypt(new Uint8Array(0)));
    const m = read(fake);
    m.files["mixed.txt"] = { plainSha: gitBlobSha(new Uint8Array(0)), size: 0, blobSha: empty };
    const head = (await gh.head("octo/files", "main")) as string;
    const tree = await gh.createTree("octo/files", await gh.commitTree("octo/files", head), [
      { path: "mixed.txt.pqbox", sha: empty },
      { path: MANIFEST, sha: await gh.createBlob("octo/files", bytes(JSON.stringify(m))) },
    ]);
    const mixed = await gh.createCommit("octo/files", "mixed", tree, [head]);
    await gh.updateRef("octo/files", "main", mixed);

    const p = open(gh, wrong);
    const s = await p.state();
    expect([...s.files.keys()].sort()).toEqual(["a.txt", "b/c.txt", "mixed.txt"]);
    await p.ensureMeta(s);
    await expect(p.put(bytes("D"), gitBlobSha(bytes("D")), s)).rejects.toBeInstanceOf(LockedError);
    expect(read(fake)).toEqual(m);
    // It counts as locked, and its passphrase opens it.
    expect(p.cipher).toBeNull();
    await p.unlock(await p.state(), PASS);
    await p.ensureMeta(await p.state());
    expect(read(fake).version).toBe(2);
    const other = open(gh, cipher);
    const a = (await other.state()).files.get("a.txt")?.sha as string;
    expect(text(await other.get(a))).toBe("A");
    // The wrong key again, now that the ids are sealed: locked, not "altered".
    const q = open(gh, wrong);
    expect((await q.state()).files.size).toBe(3);
    expect(q.cipher).toBeNull();
  });

  test("a state kept by this device does not make an unproved key write", async () => {
    const { gh, cipher } = await version1();
    const kept = await open(gh, cipher).state();
    const p = open(gh, await newCipher());
    const d = gitBlobSha(bytes("D"));
    await expect(p.put(bytes("D"), d, kept)).rejects.toBeInstanceOf(LockedError);
    await expect(p.commit([{ path: "a.txt", sha: null }], "rm", kept)).resolves.toBeString();
    const { version, files } = (await open(gh, cipher).state()).manifest ?? {};
    expect([version, Object.keys(files ?? {})]).toEqual([1, ["b/c.txt"]]);
  });

  test("the key file of another folder is refused, even with the same passphrase", async () => {
    const { fake, gh, remote } = await version1();
    const theirs = await newCipher();
    fake.push("octo/files", {
      ".nubes/key.json": text(await lockKey(theirs, PASS)),
      ".nubes/meta.json": remote().metaText(theirs.publicKey),
    });
    const before = read(fake);
    const p = open(gh, null);
    await expect(p.unlock(await p.state(), PASS)).rejects.toThrow("opens nothing in this folder");
    await p.ensureMeta(await p.state());
    expect(read(fake)).toEqual(before);
  });

  test("a plain id added to a version 2 entry is dropped, never adopted nor sealed", async () => {
    const { fake, gh, cipher } = await version1();
    const p = open(gh, cipher);
    await p.ensureMeta(await p.state());
    const m = read(fake);
    const sealed = { ...m.files["a.txt"] };
    m.files["a.txt"].plainSha = gitBlobSha(bytes("Z"));
    fake.push("octo/files", { [MANIFEST]: JSON.stringify(m) });

    const q = open(gh, cipher);
    const z = gitBlobSha(bytes("Z"));
    expect((await q.state()).files.get("a.txt")?.sha).toBe(gitBlobSha(bytes("A")));
    await q.apply(async (s) => {
      await q.put(bytes("Z"), z, s);
      return [{ path: "z.txt", sha: z }];
    }, "add");
    expect(read(fake).files["a.txt"]).toEqual(sealed);
    const other = open(gh, cipher);
    const s = await other.state();
    expect(text(await other.get(s.files.get("a.txt")?.sha as string))).toBe("A");
    expect(text(await other.get(s.files.get("z.txt")?.sha as string))).toBe("Z");
  });

  test("a sealed id added to a version 1 entry is dropped: what is rewritten opens", async () => {
    const { fake, gh, cipher } = await version1();
    const m = read(fake);
    m.files["a.txt"].id = "AAAA";
    fake.push("octo/files", { [MANIFEST]: JSON.stringify(m) });
    const p = open(gh, cipher);
    await p.ensureMeta(await p.state());
    expect(read(fake).version).toBe(2);
    expect((await open(gh, cipher).state()).files.get("a.txt")?.sha).toBe(gitBlobSha(bytes("A")));
  });

  test("an entry without the id of its version is refused, stored file or not", async () => {
    const { fake, gh, cipher } = await version1();
    const { blobSha } = read(fake).files["a.txt"];
    for (const [version, entry] of [
      [2, { size: 1, blobSha }],
      [2, { size: 1, blobSha, plainSha: gitBlobSha(bytes("Z")) }],
      [1, { size: 1, blobSha }],
      [1, { size: 1, blobSha, plainSha: "Z" }],
    ] as const) {
      for (const path of ["a.txt", "no-such-file.txt"]) {
        fake.push("octo/files", {
          [MANIFEST]: JSON.stringify({ version, files: { [path]: entry } }),
        });
        await expect(open(gh, cipher).state()).rejects.toThrow(
          `manifest.json was altered (${path})`,
        );
      }
    }
  });

  test("the frozen version 2 manifest still opens (test/fixtures/manifest-v2, as the CLI)", async () => {
    const dir = join(import.meta.dir, "../../test/fixtures");
    const c = await unlockKey(
      new Uint8Array(readFileSync(join(dir, "encrypted-v1/key.json"))),
      PASS,
    );
    const { files } = JSON.parse(readFileSync(join(dir, "manifest-v2/manifest.json"), "utf8"));
    const opened = Object.entries<Sealed>(files).map(([p, e]) => [
      p,
      c.openId(e.id as string, e.blobSha, p),
    ]);
    expect(opened).toEqual([
      ["a file.txt", "ce013625030ba8dba906f756967f9e9ca394464a"],
      ["notes/été.md", `${"0".repeat(38)}ff`],
    ]);
  });
});

describe("encrypted size", () => {
  test("a sealed file is the plain size plus a fixed overhead (SEALED_OVERHEAD in nubes-core)", async () => {
    const cipher = await newCipher();
    const bound = (n: number) => n + 1711;
    for (const n of [0, 1, 65535, 65536, 65537, 3 * 65536 + 5]) {
      const sealed = await cipher.encrypt(new Uint8Array(n).fill(7));
      expect(sealed.length).toBe(bound(n));
    }
    expect(bound(MAX_ENCRYPTED_BLOB)).toBeLessThanOrEqual(MAX_BLOB);
  });
});

describe("an encrypted folder made to look plain", () => {
  const open = (gh: GitHub) =>
    new Pool(gh, null, { full: "octo/files", branch: "main", prefix: "" });
  const strip = { ".nubes/key.json": null, ".nubes/manifest.json": null, "a.txt.pqbox": null };

  test("is refused by a tab that read it encrypted, and by one that holds its key", async () => {
    const { fake, gh, remote } = setup();
    const a = remote();
    const cipher = await a.initEncryption(PASS);
    await write(a, { "a.txt": "A" });
    const seen = open(gh);
    expect((await seen.state()).encrypted).toBe(true);
    const keyed = open(gh);
    keyed.cipher = cipher;

    fake.push("octo/files", strip);
    await expect(seen.state()).rejects.toBeInstanceOf(NoLongerEncryptedError);
    await expect(keyed.state()).rejects.toBeInstanceOf(NoLongerEncryptedError);
    // A link this device recorded as encrypted, once the key is forgotten.
    const linked = open(gh);
    linked.mustBeEncrypted = true;
    await expect(linked.state()).rejects.toThrow("nothing was sent");
  });

  test("a folder that never was encrypted stays usable", async () => {
    const { gh, fake } = setup();
    fake.push("octo/files", { "a.txt": "A" });
    expect((await open(gh).state()).encrypted).toBeFalsy();
  });
});
