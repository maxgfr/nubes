/**
 * A folder known as encrypted never sends content in clear, whatever
 * someone who can write to its repositories did to them: the key file
 * deleted from all or one of them, a repository added to the pool, or a key
 * file replaced by another one.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeGitHub } from "../../test/fake-github";
import { type Cipher, lockKey, newCipher } from "../crypto";
import { gitBlobSha, loadEngineSync } from "../engine";
import { GitHub } from "./client";
import { Pool, type PoolState } from "./pool";
import { NoLongerEncryptedError, Remote, type RemoteState } from "./repo";

setDefaultTimeout(30_000);
loadEngineSync(readFileSync(join(import.meta.dir, "../engine/pkg/nubes_engine_bg.wasm")));

const PASS = "correct horse battery staple";
const ONE = "octo/box-1";
const TWO = "octo/box-2";
const GB = 1024 ** 3;
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

async function write(p: Pool, files: Record<string, string | null>) {
  return p.apply(async (s) => {
    const out = [];
    for (const [path, content] of Object.entries(files)) {
      if (content === null) out.push({ path, sha: null });
      else {
        const data = bytes(content);
        const sha = gitBlobSha(data);
        await p.put(data, sha, s, path);
        out.push({ path, sha });
      }
    }
    return out;
  }, "test");
}

/** An encrypted pool of two: `one.txt` in the first repository (full), `two.txt` in the second. */
async function setup() {
  const fake = createFakeGitHub();
  const gh = new GitHub("test-token", {
    api: "https://api.test",
    fetch: (input, init) => fake.handle(new Request(input, init)),
    sleep: async () => {},
  });
  const pool = () => new Pool(gh, { owner: "octo", name: "box", maxSize: GB });
  const p = pool();
  const cipher = await p.initEncryption(PASS);
  await write(p, { "one.txt": "SECRET one" });
  fake.setSize(ONE, 2 * GB);
  await p.state();
  await write(p, { "two.txt": "SECRET two" });
  expect(Object.keys(fake.files(TWO))).toContain("two.txt.pqbox");
  /** A device that holds the key. */
  const keyed = (c: Cipher | null = cipher) => {
    const d = pool();
    d.cipher = c;
    return d;
  };
  /** A device that remembers the folder as encrypted, once its key is forgotten. */
  const lockedDevice = () => {
    const d = pool();
    d.mustBeEncrypted = true;
    return d;
  };
  /** Nothing GitHub ever received, committed or not, holds a secret. */
  const nothingInClear = () => {
    for (const repo of [ONE, TWO, "octo/box-3"])
      if (fake.hasRepo(repo)) expect(fake.blobs(repo).join("\n")).not.toContain("SECRET");
  };
  return { fake, gh, pool, p, cipher, keyed, lockedDevice, nothingInClear };
}

const stripKey = { ".nubes/key.json": null };
const stripAll = { ...stripKey, ".nubes/manifest.json": null, "two.txt.pqbox": null };

describe("the key file deleted from one repository of an encrypted pool", () => {
  test("new and edited files placed there are refused, on every device", async () => {
    const t = await setup();
    t.fake.push(TWO, stripKey);
    for (const d of [t.p, t.keyed(), t.lockedDevice(), t.pool()]) {
      await expect(write(d, { "new.txt": "SECRET new" })).rejects.toBeInstanceOf(
        NoLongerEncryptedError,
      );
      await expect(write(d, { "two.txt": "SECRET edited" })).rejects.toThrow(TWO);
    }
    t.nothingInClear();
  });

  test("with its files still there but not the manifest, it is refused too", async () => {
    const t = await setup();
    t.fake.push(TWO, { ...stripKey, ".nubes/manifest.json": null });
    for (const d of [t.p, t.keyed(), t.lockedDevice(), t.pool()])
      await expect(write(d, { "new.txt": "SECRET new" })).rejects.toThrow(TWO);
    t.nothingInClear();
  });

  test("a repository emptied of everything gets the key again before any file", async () => {
    const t = await setup();
    t.fake.push(TWO, stripAll);
    const d = t.keyed();
    await write(d, { "new.txt": "SECRET new" });
    const stored = t.fake.files(TWO);
    expect(stored[".nubes/key.json"]).toBe(t.fake.files(ONE)[".nubes/key.json"] as string);
    expect(Object.keys(stored)).toContain("new.txt.pqbox");
    expect(Object.keys(stored)).not.toContain("new.txt");
    t.nothingInClear();
  });

  test("moves and restored versions copied into it are refused", async () => {
    const t = await setup();
    const at = t.fake.files(ONE)[".nubes/manifest.json"] ? await t.gh.head(ONE, "main") : null;
    const d = t.keyed();
    const seen = await d.state();
    t.fake.push(TWO, stripKey);
    // On a fresh read.
    await expect(
      d.apply(
        (s) => [
          { path: "moved/one.txt", sha: s.files.get("one.txt")?.sha as string },
          { path: "one.txt", sha: null },
        ],
        "move",
      ),
    ).rejects.toBeInstanceOf(NoLongerEncryptedError);
    // On a state kept by a caller whose second repository it had read as plain.
    const members = [...(seen.members as RemoteState[])];
    members[1] = { ...(members[1] as RemoteState), encrypted: false, blobs: new Set() };
    const stale: PoolState = { ...seen, members };
    const old = await d.versionAt("one.txt", at as string);
    expect(old).toBe(gitBlobSha(bytes("SECRET one")));
    await expect(
      d.commit([{ path: "again.txt", sha: old }], "restore", stale),
    ).rejects.toBeInstanceOf(NoLongerEncryptedError);
    const data = bytes("SECRET stale");
    await expect(d.put(data, gitBlobSha(data), stale, "stale.txt")).rejects.toBeInstanceOf(
      NoLongerEncryptedError,
    );
    t.nothingInClear();
  });

  test("the lowest level refuses by itself: put and commit of one repository", async () => {
    const t = await setup();
    const target = { full: TWO, branch: "main", prefix: "" };
    const plain = async () => {
      const s = await new Remote(t.gh, { ...target, full: ONE }).state();
      return { ...s, encrypted: false, blobs: new Set<string>() };
    };
    const data = bytes("SECRET low");
    const sha = gitBlobSha(data);
    const flagged = new Remote(t.gh, target);
    flagged.mustBeEncrypted = true;
    const keyed = new Remote(t.gh, target);
    keyed.cipher = t.cipher;
    const seen = new Remote(t.gh, target);
    await seen.state();
    for (const r of [flagged, keyed, seen]) {
      await expect(r.put(data, sha, await plain())).rejects.toBeInstanceOf(NoLongerEncryptedError);
      await expect(r.commit([{ path: "low.txt", sha }], "x", await plain())).rejects.toBeInstanceOf(
        NoLongerEncryptedError,
      );
    }
    t.nothingInClear();
  });
});

describe("a repository added to the pool by someone else", () => {
  const meta = `${JSON.stringify({ format: "nubes", version: 3, mode: "plain", pool: "box", index: 3 })}\n`;

  test("empty, it gets the folder's key before any file; with plain files, it is refused", async () => {
    const t = await setup();
    t.fake.addRepo("octo/box-3");
    t.fake.push("octo/box-3", { ".nubes/meta.json": meta });
    t.fake.setSize(TWO, 2 * GB);
    await write(t.keyed(), { "three.txt": "SECRET three" });
    expect(Object.keys(t.fake.files("octo/box-3"))).toContain("three.txt.pqbox");
    t.nothingInClear();

    const u = await setup();
    u.fake.addRepo("octo/box-3");
    u.fake.push("octo/box-3", { ".nubes/meta.json": meta, "bait.txt": "read me" });
    u.fake.setSize(TWO, 2 * GB);
    for (const d of [u.p, u.keyed(), u.lockedDevice(), u.pool()])
      await expect(write(d, { "three.txt": "SECRET three" })).rejects.toThrow("octo/box-3");
    u.nothingInClear();
  });

  test("a tab that kept an older state creates the next repository with the key", async () => {
    const t = await setup();
    const saved = await t.keyed().state();
    t.fake.setSize(TWO, 2 * GB);
    // A new page: the state comes from the device's storage, nothing was read yet.
    const d = t.keyed();
    const data = bytes("SECRET late");
    await d.discover();
    await d.put(data, gitBlobSha(data), saved, "late.txt");
    expect(t.fake.hasRepo("octo/box-3")).toBe(true);
    t.nothingInClear();
  });
});

describe("a key file replaced by someone else's", () => {
  const theirs = async () => {
    const c = await newCipher();
    return {
      c,
      files: {
        ".nubes/key.json": text(await lockKey(c, "their passphrase")),
        ".nubes/meta.json": `${JSON.stringify({ format: "nubes", version: 4, mode: "pqbox", suite: "pqbox-max", publicKey: c.publicKey, pool: "box" })}\n`,
      },
    };
  };

  test("in one repository: refused by every device", async () => {
    const t = await setup();
    const { files } = await theirs();
    t.fake.push(TWO, files);
    for (const d of [t.p, t.keyed(), t.lockedDevice(), t.pool()])
      await expect(write(d, { "new.txt": "SECRET new" })).rejects.toThrow(/another key/);
    t.nothingInClear();
  });

  test("in all of them: a device with the key never seals to it, a new one cannot open it", async () => {
    const t = await setup();
    const { c, files } = await theirs();
    t.fake.push(ONE, files);
    t.fake.push(TWO, files);
    await write(t.keyed(), { "new.txt": "SECRET new" });
    const s = await t.keyed().state();
    const m = s.members?.[1] as RemoteState;
    const sealed = await t.gh.blob(TWO, m.manifest?.files["new.txt"]?.blobSha as string);
    await expect(c.decrypt(sealed)).rejects.toThrow("cannot be decrypted");
    expect(text(await t.cipher.decrypt(sealed))).toBe("SECRET new");

    const fresh = t.pool();
    await expect(fresh.unlock(await fresh.state(), PASS)).rejects.toThrow("Wrong passphrase");
    await expect(write(fresh, { "x.txt": "SECRET x" })).rejects.toThrow("passphrase");
    t.nothingInClear();
  });
});

describe("a new device", () => {
  test("refuses a folder that kept its manifest but not its key file", async () => {
    const t = await setup();
    t.fake.push(ONE, stripKey);
    t.fake.push(TWO, stripKey);
    await expect(write(t.pool(), { "new.txt": "SECRET new" })).rejects.toBeInstanceOf(
      NoLongerEncryptedError,
    );
    t.nothingInClear();
  });
});
