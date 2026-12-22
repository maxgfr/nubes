import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeGitHub } from "../../test/fake-github";
import { cipherFor, lockKey, newCipher, unlockKey, wrapKey } from "../crypto";
import { gitBlobSha, loadEngineSync, MAX_BLOB, MAX_ENCRYPTED_BLOB } from "../engine";
import { GitHub } from "./client";
import { Pool } from "./pool";
import { LockedError, NoLongerEncryptedError, Remote } from "./repo";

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
    expect(manifest.files["b.txt"]).toMatchObject({ plainSha: gitBlobSha(bytes("B")), size: 1 });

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
    fake.push("octo/files", { ".nubes/manifest.json": '{"version":2,"files":{}}' });
    await expect(remote().state()).rejects.toThrow("Unsupported .nubes/manifest.json");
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
