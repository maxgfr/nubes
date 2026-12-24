/**
 * The CLI against the fake GitHub, end to end: real binary, real folders.
 * Also checks interop with the web app's client (what one writes, the other reads).
 * Needs `cargo build -p nubes-cli` first; skipped otherwise.
 */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitBlobSha, loadEngineSync } from "../src/engine";
import { GitHub } from "../src/github/client";
import { Pool } from "../src/github/pool";
import { Remote, type RemoteState } from "../src/github/repo";
import { createFakeGitHub, serveFakeGitHub } from "./fake-github";

setDefaultTimeout(30_000);
loadEngineSync(readFileSync(resolve(import.meta.dir, "../src/engine/pkg/nubes_engine_bg.wasm")));

const BIN = resolve(import.meta.dir, "../target/debug/nubes");
const has = existsSync(BIN);

const fake = createFakeGitHub();
const server = serveFakeGitHub(fake);
const api = `http://localhost:${server.port}`;
const dirs: string[] = [];
afterAll(() => {
  server.stop(true);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Credentials (and encrypted folders' keys) of each test device, outside its synced folder. */
const credDirs = new Map<string, string>();

function folder(): string {
  const d = mkdtempSync(join(tmpdir(), "nubes-cli-"));
  const c = mkdtempSync(join(tmpdir(), "nubes-creds-"));
  dirs.push(d, c);
  credDirs.set(d, c);
  return d;
}

function env(cwd: string, device = "laptop", token = "test-token", extra = {}) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: cwd,
    NUBES_API_URL: api,
    NUBES_TOKEN: token,
    NUBES_DEVICE: device,
    NUBES_NO_GH: "1",
    NUBES_CREDENTIALS_FILE: join(credDirs.get(cwd) ?? cwd, "credentials"),
    ...extra,
  };
}

async function nubes(
  cwd: string,
  args: string[],
  device = "laptop",
  token = "test-token",
  extra: Record<string, string> = {},
): Promise<string> {
  const p = Bun.spawn([BIN, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    cwd,
    env: env(cwd, device, token, extra),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  const out = stdout + stderr;
  if (code !== 0) throw new Error(`nubes ${args.join(" ")} failed:\n${out}`);
  return out;
}

const read = (d: string, p: string) => readFileSync(join(d, p), "utf8");
function write(d: string, p: string, text: string) {
  mkdirSync(join(d, p, ".."), { recursive: true });
  writeFileSync(join(d, p), text);
}

/** The keys of encrypted folders `d`'s device keeps, by file name. */
function keysOf(d: string): Record<string, string> {
  const c = credDirs.get(d) as string;
  const names = readdirSync(c).filter((f) => f.startsWith("credentials.key-"));
  return Object.fromEntries(names.map((f) => [f, readFileSync(join(c, f), "utf8")]));
}

/** Where nubes up to 2.0.6 kept a repository's key: the same for every branch. */
const oldKeyName = (full: string) =>
  `credentials.key-${gitBlobSha(new TextEncoder().encode(`${full}:`)).slice(0, 16)}`;

/** Leaves on `d`'s device the only key of `from`'s, as nubes up to 2.0.6 kept it. */
function keepAsBefore(d: string, from: string, full: string) {
  const [key] = Object.values(keysOf(from));
  for (const f of Object.keys(keysOf(d))) rmSync(join(credDirs.get(d) as string, f));
  writeFileSync(join(credDirs.get(d) as string, oldKeyName(full)), key as string);
}

/** Puts back the manifest of a branch (main) in version 1, as nubes up to 2.0.6 wrote it. */
function asVersion1(full: string, contents: Record<string, string>): string {
  const { files } = JSON.parse(fake.files(full)[".nubes/manifest.json"] as string);
  const v1 = Object.fromEntries(
    Object.entries<{ size: number; blobSha: string }>(files).map(([p, { size, blobSha }]) => [
      p,
      { plainSha: gitBlobSha(new TextEncoder().encode(contents[p])), size, blobSha },
    ]),
  );
  return fake.push(full, { ".nubes/manifest.json": JSON.stringify({ version: 1, files: v1 }) });
}

let repo = "";
let n = 0;
beforeEach(() => {
  repo = `octo/files${++n}`;
  fake.addRepo(repo);
});

describe.skipIf(!has)("nubes CLI", () => {
  test("selftest and skill", async () => {
    const d = folder();
    expect(await nubes(d, ["selftest"])).toContain("selftest ok");
    expect(await nubes(d, ["skill"])).toContain("name: nubes");
  });

  test("init refuses a token that can read the repository but not write to it", async () => {
    fake.tokens.add("read-only");
    fake.readOnly.add("read-only");
    fake.push(repo, { "a.txt": "A" });
    const d = folder();
    await expect(nubes(d, ["init", repo], "laptop", "read-only")).rejects.toThrow(
      /can read .* but not write/,
    );
    expect(existsSync(join(d, ".nubes/config.json"))).toBe(false);
    await nubes(d, ["init", repo]);
    expect(existsSync(join(d, ".nubes/config.json"))).toBe(true);
  });

  test("init says that a repository is public, unless the folder is encrypted", async () => {
    const warning = /is not a private repository: anyone can read the files/;
    expect(await nubes(folder(), ["init", repo])).not.toMatch(warning);
    fake.setPrivate(repo, false);
    const d = folder();
    expect(await nubes(d, ["init", repo])).toMatch(warning);
    expect(existsSync(join(d, ".nubes/config.json"))).toBe(true);
    const pass = { NUBES_PASSPHRASE: "a long passphrase" };
    const vault = ["init", `${repo}:vault`, "--encrypt"];
    expect(await nubes(folder(), vault, "laptop", "test-token", pass)).not.toMatch(warning);
  });

  test("init + sync uploads a folder in one commit; a second device gets it", async () => {
    const a = folder();
    write(a, "docs/report.txt", "v1");
    write(a, "photo.jpg", "jpeg");
    write(a, ".DS_Store", "junk");
    await nubes(a, ["init", repo]);
    expect(await nubes(a, ["status"])).toContain("would upload 2");
    await nubes(a, ["sync"]);
    expect(fake.files(repo)).toMatchObject({ "docs/report.txt": "v1", "photo.jpg": "jpeg" });
    expect(fake.files(repo)[".DS_Store"]).toBeUndefined();
    // meta commit + sync commit
    expect(fake.commitCount(repo)).toBe(2);
    expect(await nubes(a, ["sync"])).toContain("up to date");

    const b = folder();
    await nubes(b, ["init", repo], "ipad");
    await nubes(b, ["sync"], "ipad");
    expect(read(b, "docs/report.txt")).toBe("v1");
    expect(existsSync(join(b, ".nubes/state.json"))).toBe(true);
  });

  test("edits, deletions and conflicts between two devices", async () => {
    const a = folder();
    const b = folder();
    write(a, "notes.md", "base");
    write(a, "old.txt", "old");
    await nubes(a, ["init", repo]);
    await nubes(a, ["sync"]);
    await nubes(b, ["init", repo], "desk");
    await nubes(b, ["sync"], "desk");

    // A deletes old.txt and edits notes.md; B edits notes.md too.
    rmSync(join(a, "old.txt"));
    write(a, "notes.md", "from a");
    await nubes(a, ["sync"]);
    write(b, "notes.md", "from b!");
    const out = await nubes(b, ["sync"], "desk");
    expect(out).toContain("changed on both sides");

    expect(existsSync(join(b, "old.txt"))).toBe(false);
    expect(read(b, "notes.md")).toBe("from a");
    const copy = readdirSync(b).find((f) => f.startsWith("notes.conflict-desk-"));
    expect(copy).toBeDefined();
    expect(read(b, copy as string)).toBe("from b!");

    // A gets the conflict copy back on its next sync.
    await nubes(a, ["sync"]);
    expect(read(a, copy as string)).toBe("from b!");
    expect(fake.files(repo)["old.txt"]).toBeUndefined();
  });

  test("the web client's uploads reach the CLI, and the CLI's reach the web client", async () => {
    const gh = new GitHub("test-token", { api });
    const remote = new Remote(gh, { full: repo, branch: "main", prefix: "" });
    await remote.apply(async () => {
      const sha = await gh.createBlob(repo, new TextEncoder().encode("dropped on the iPad"));
      return [{ path: "inbox/scan.txt", sha }];
    }, "nubes: 1 added (from web)");

    const a = folder();
    await nubes(a, ["init", repo]);
    await nubes(a, ["sync"]);
    expect(read(a, "inbox/scan.txt")).toBe("dropped on the iPad");

    write(a, "inbox/reply.txt", "from the mac");
    await nubes(a, ["sync"]);
    const s = await remote.state();
    expect([...s.files.keys()].sort()).toEqual(["inbox/reply.txt", "inbox/scan.txt"]);
  });

  test("an encrypted folder: the CLI encrypts what the web app decrypts, and the reverse", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const a = folder();
    write(a, "taxes/2026.pdf", "%PDF secret");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    await nubes(a, ["sync"]); // the key is kept: no passphrase needed any more
    const stored = fake.files(repo);
    expect(stored["taxes/2026.pdf.pqbox"]).toBeDefined();
    expect(stored["taxes/2026.pdf.pqbox"]).not.toContain("secret");
    expect(stored["taxes/2026.pdf"]).toBeUndefined();
    expect(Object.keys(stored).some((p) => p.includes("credentials"))).toBe(false);

    // The web app opens it with the passphrase, reads, and writes.
    const gh = new GitHub("test-token", { api });
    const web = new Remote(gh, { full: repo, branch: "main", prefix: "" });
    const s = await web.state();
    expect([...s.files.keys()]).toEqual(["taxes/2026.pdf"]);
    await web.unlock(s, pass.NUBES_PASSPHRASE);
    const pdf = s.files.get("taxes/2026.pdf")?.sha as string;
    expect(new TextDecoder().decode(await web.get(pdf))).toBe("%PDF secret");
    await web.apply(async (now) => {
      const data = new TextEncoder().encode("written on the iPad");
      const sha = gitBlobSha(data);
      await web.put(data, sha, now);
      return [{ path: "ipad.txt", sha }];
    }, "nubes: 1 added (from ipad)");

    await nubes(a, ["sync"]);
    expect(read(a, "ipad.txt")).toBe("written on the iPad");

    // A second device needs the passphrase once; `lock` forgets the key.
    const b = folder();
    await expect(nubes(b, ["init", repo], "desk")).rejects.toThrow(/NUBES_PASSPHRASE/);
    await expect(
      nubes(b, ["init", repo], "desk", "test-token", { NUBES_PASSPHRASE: "wrong" }),
    ).rejects.toThrow(/wrong passphrase/);
    await nubes(b, ["init", repo], "desk", "test-token", pass);
    await nubes(b, ["sync"], "desk");
    expect(read(b, "taxes/2026.pdf")).toBe("%PDF secret");
    expect(await nubes(b, ["lock"], "desk")).toContain("key removed");
    await expect(nubes(b, ["sync"], "desk")).rejects.toThrow(/encrypted/);

    // A plain folder with files cannot be turned into an encrypted one.
    const c = folder();
    await expect(nubes(c, ["init", repo, "--encrypt"], "x", "test-token", pass)).rejects.toThrow(
      /already encrypted/,
    );
  });

  test("an encrypted folder whose key file was deleted is refused, never synced in clear", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const a = folder();
    write(a, "taxes.txt", "old secret");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    await nubes(a, ["sync"]);

    // Someone who can write to the repository (or GitHub) makes it look like a plain folder.
    fake.push(repo, {
      ".nubes/key.json": null,
      ".nubes/manifest.json": null,
      "taxes.txt.pqbox": null,
    });
    write(a, "taxes.txt", "new secret");
    write(a, "diary.txt", "another secret");
    const refused = () => expect(nubes(a, ["sync"])).rejects.toThrow(/was encrypted/);
    await refused();
    // The same once the key is forgotten on this device.
    await nubes(a, ["lock"]);
    await refused();
    await expect(nubes(a, ["push"])).rejects.toThrow(/was encrypted/);
    expect(Object.keys(fake.files(repo))).toEqual([".nubes/meta.json"]);
    expect(read(a, "taxes.txt")).toBe("new secret");
  });

  test("the manifest never holds content ids; one of version 1 is rewritten by the next sync, nothing lost", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const MANIFEST = ".nubes/manifest.json";
    const a = folder();
    write(a, "pin.txt", "1234");
    write(a, "docs/b.txt", "second");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    await nubes(a, ["sync"]);
    const id = (s: string) => gitBlobSha(new TextEncoder().encode(s));
    for (const blob of fake.blobs(repo)) expect(blob).not.toContain(id("1234"));
    const manifest = () => JSON.parse(fake.files(repo)[MANIFEST] as string);
    expect(manifest().version).toBe(2);

    // As an older nubes left it.
    const v1 = Object.fromEntries(
      Object.entries<{ size: number; blobSha: string }>(manifest().files).map(
        ([p, { size, blobSha }]) => [
          p,
          { plainSha: id(p === "pin.txt" ? "1234" : "second"), size, blobSha },
        ],
      ),
    );
    const at = fake.push(repo, { [MANIFEST]: JSON.stringify({ version: 1, files: v1 }) });
    const b = folder();
    await nubes(b, ["init", repo], "desk", "test-token", pass);
    expect(await nubes(b, ["status"], "desk")).toContain("would upload 0, download 2");
    expect(manifest().version).toBe(1); // `status` writes nothing
    await nubes(b, ["sync"], "desk");
    expect(manifest().version).toBe(2);
    expect(fake.files(repo)[MANIFEST]).not.toContain(id("1234"));
    expect(read(b, "pin.txt")).toBe("1234");
    // The first device sees the same files, and the next syncs add no commit.
    const commits = fake.commitCount(repo);
    expect(await nubes(a, ["sync"])).toContain("up to date");
    await nubes(b, ["sync"], "desk");
    expect(fake.commitCount(repo)).toBe(commits);
    // An old commit is still readable, through its own manifest.
    write(a, "pin.txt", "5678");
    await nubes(a, ["sync"]);
    await nubes(a, ["restore", "pin.txt", "--at", at]);
    expect(read(a, "pin.txt")).toBe("1234");

    // Without the key: names, not contents nor a wrong plan.
    await nubes(a, ["lock"]);
    expect(await nubes(a, ["ls"])).toContain("docs/b.txt");
    await expect(nubes(a, ["status"])).rejects.toThrow(/encrypted/);
    expect(await nubes(a, ["status"], "laptop", "test-token", pass)).toContain("would upload 1");
  });

  test("a version 1 folder can be pulled with a token that only reads; a full sync rewrites it", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const [a, b] = [folder(), folder()];
    write(a, "pin.txt", "1234");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    await nubes(b, ["init", repo], "desk", "test-token", pass);
    await nubes(a, ["sync"]);
    asVersion1(repo, { "pin.txt": "1234" });
    const before = fake.files(repo);
    fake.tokens.add("read-only");
    fake.readOnly.add("read-only");
    await nubes(b, ["pull"], "desk", "read-only");
    expect(read(b, "pin.txt")).toBe("1234");
    // Nothing to send: `sync` goes on too, and `pull` never writes.
    expect(await nubes(b, ["sync"], "desk", "read-only")).toContain("up to date");
    await nubes(b, ["pull"], "desk");
    expect(fake.files(repo)).toEqual(before);
    write(b, "new.txt", "new");
    await expect(nubes(b, ["sync"], "desk", "read-only")).rejects.toThrow(/not accessible/);

    await nubes(b, ["sync"], "desk");
    expect(JSON.parse(fake.files(repo)[".nubes/manifest.json"] as string).version).toBe(2);
    // Sealed, a new device needs the passphrase to pull, and still writes nothing.
    const c = folder();
    await nubes(c, ["init", repo], "phone", "test-token", pass);
    await nubes(c, ["lock"]);
    await expect(nubes(c, ["pull"], "phone", "read-only")).rejects.toThrow(/nubes unlock/);
    await nubes(c, ["pull"], "phone", "read-only", pass);
    expect(read(c, "new.txt")).toBe("new");
  });

  test("the key of another branch's folder is never used to write, nor deleted", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const a = folder();
    write(a, "pin.txt", "1234");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    await nubes(a, ["sync"]);
    asVersion1(repo, { "pin.txt": "1234" });
    const b = folder();
    write(b, "b.txt", "of the other branch");
    const other = ["init", repo, "--branch", "other", "--encrypt"];
    await nubes(b, other, "laptop", "test-token", pass);
    await nubes(b, ["sync"]);

    // One device, both folders, after an older nubes: it unlocked `other` last.
    credDirs.set(b, credDirs.get(a) as string);
    keepAsBefore(a, a, repo);
    const keyA = Object.values(keysOf(a))[0] as string;
    const c = folder();
    await nubes(c, ["init", repo, "--branch", "other"], "laptop", "test-token", pass);
    keepAsBefore(a, c, repo);
    const keyB = Object.values(keysOf(a))[0] as string;
    expect(keyB).not.toBe(keyA);
    const before = fake.files(repo);
    write(a, "new.txt", "new");
    for (const args of [["sync"], ["push"]])
      await expect(nubes(a, args)).rejects.toThrow(/nubes unlock/);
    expect(fake.files(repo)).toEqual(before);
    expect(Object.values(keysOf(a))).toEqual([keyB]);

    // With its passphrase, each folder has its own key, and no passphrase is asked again.
    await nubes(a, ["sync"], "laptop", "test-token", pass);
    write(b, "b.txt", "edited");
    await nubes(b, ["sync"]);
    write(a, "new.txt", "edited too");
    await nubes(a, ["sync"]);
    expect(keysOf(a)[oldKeyName(repo)]).toBe(keyB);
    expect(new Set(Object.values(keysOf(a)))).toEqual(new Set([keyA, keyB]));
    // `lock` forgets the folder's own.
    await nubes(a, ["lock"]);
    expect(new Set(Object.values(keysOf(a)))).toEqual(new Set([keyB]));
    await nubes(b, ["sync"]);

    // Another device finds everything in both.
    for (const [branch, want] of Object.entries({
      main: { "pin.txt": "1234", "new.txt": "edited too" },
      other: { "b.txt": "edited" },
    })) {
      const d = folder();
      await nubes(d, ["init", repo, "--branch", branch], "desk", "test-token", pass);
      await nubes(d, ["sync"], "desk");
      for (const [p, text] of Object.entries(want)) expect(read(d, p)).toBe(text);
    }
  });

  test("the right key kept by an older nubes is used without the passphrase; lock removes it", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const a = folder();
    write(a, "pin.txt", "1234");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    // In a folder without files, of version 1, then of version 2.
    keepAsBefore(a, a, repo);
    await nubes(a, ["sync"]);
    expect(Object.keys(keysOf(a))).toHaveLength(2);
    asVersion1(repo, { "pin.txt": "1234" });
    keepAsBefore(a, a, repo);
    await nubes(a, ["sync"]);
    expect(JSON.parse(fake.files(repo)[".nubes/manifest.json"] as string).version).toBe(2);
    keepAsBefore(a, a, repo);
    await nubes(a, ["sync"]);
    // Locked before the folder was read again: the key is found to be its own, and removed.
    keepAsBefore(a, a, repo);
    expect(await nubes(a, ["lock"])).toContain("key removed");
    expect(keysOf(a)).toEqual({});
  });

  test("a key file of another folder is refused, even with the same passphrase", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const [a, b] = [folder(), folder()];
    write(a, "pin.txt", "1234");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    await nubes(a, ["sync"]);
    asVersion1(repo, { "pin.txt": "1234" });
    await nubes(b, ["init", repo, "--branch", "other", "--encrypt"], "x", "test-token", pass);
    for (const f of [".nubes/key.json", ".nubes/meta.json"])
      fake.push(repo, { [f]: fake.files(repo, "other")[f] as string });
    const before = fake.files(repo);
    const c = folder();
    await expect(
      (async () => {
        await nubes(c, ["init", repo], "desk", "test-token", pass);
        await nubes(c, ["sync"], "desk");
      })(),
    ).rejects.toThrow(/opens nothing in this folder/);
    expect(fake.files(repo)).toEqual(before);
  });

  test("a wrong passphrase given to unlock leaves the key this device keeps", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const a = folder();
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    const kept = keysOf(a);
    await expect(
      nubes(a, ["unlock"], "laptop", "test-token", { NUBES_PASSPHRASE: "wrong" }),
    ).rejects.toThrow(/wrong passphrase/);
    expect(keysOf(a)).toEqual(kept);
  });

  test("a plain id added to a version 2 entry is dropped, as by the web app: never adopted nor sealed", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const MANIFEST = ".nubes/manifest.json";
    const a = folder();
    write(a, "pin.txt", "1234");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    await nubes(a, ["sync"]);
    const manifest = () => JSON.parse(fake.files(repo)[MANIFEST] as string);
    const m = manifest();
    const sealed = { ...m.files["pin.txt"] };
    const planted = "a file the attacker expects";
    m.files["pin.txt"].plainSha = gitBlobSha(new TextEncoder().encode(planted));
    fake.push(repo, { [MANIFEST]: JSON.stringify(m) });

    // The next commit keeps the true id, and a file with that content is uploaded.
    write(a, "other.txt", "x");
    await nubes(a, ["sync"]);
    expect(manifest().files["pin.txt"]).toEqual(sealed);
    write(a, "expected.txt", planted);
    await nubes(a, ["sync"]);
    const b = folder();
    await nubes(b, ["init", repo], "desk", "test-token", pass);
    await nubes(b, ["sync"], "desk");
    expect(read(b, "pin.txt")).toBe("1234");
    expect(read(b, "expected.txt")).toBe(planted);

    // In place of the sealed id: refused, by both.
    const web = new Pool(new GitHub("test-token", { api }), null, {
      full: repo,
      branch: "main",
      prefix: "",
    });
    const { blobSha, size } = sealed;
    for (const entry of [
      { blobSha, size, plainSha: m.files["pin.txt"].plainSha },
      { blobSha, size },
    ]) {
      fake.push(repo, { [MANIFEST]: JSON.stringify({ version: 2, files: { "pin.txt": entry } }) });
      await expect(nubes(a, ["sync"])).rejects.toThrow(/manifest.json was altered \(pin.txt\)/);
      await expect(web.state()).rejects.toThrow(/manifest.json was altered \(pin.txt\)/);
    }
  });

  test("a manifest of a later version is refused with its version, whatever its entries look like", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const a = folder();
    write(a, "a.txt", "A");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    await nubes(a, ["sync"]);
    for (const files of ['{"a.txt":{"sealed":"AAAA"}}', "[1]"]) {
      fake.push(repo, { ".nubes/manifest.json": `{"version":3,"files":${files}}` });
      const commits = fake.commitCount(repo);
      write(a, "b.txt", files);
      await expect(nubes(a, ["sync"])).rejects.toThrow(
        /unsupported .nubes\/manifest.json \(version 3\): .*update nubes on this device/,
      );
      expect(fake.commitCount(repo)).toBe(commits);
      expect(read(a, "a.txt")).toBe("A");
    }
  });

  test("a folder encrypted with age by an older nubes is refused, not taken for a plain one", async () => {
    fake.push(repo, {
      ".nubes/meta.json": '{"format":"nubes","version":2,"mode":"age"}',
      ".nubes/key.age": "age-encryption.org/v1",
      "a.txt.age": "age-encryption.org/v1",
    });
    const a = folder();
    await expect(nubes(a, ["init", repo])).rejects.toThrow(/encrypted with age by an older nubes/);
  });

  test("a file that would pass 100 MB once encrypted is skipped, and the rest syncs", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const a = folder();
    write(a, "small.txt", "fits");
    // Under 100 MiB in clear, over it once sealed by pqbox.
    write(a, "big.bin", "");
    truncateSync(join(a, "big.bin"), 100 * 1024 * 1024 - 1024);
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    const out = await nubes(a, ["sync"]);
    expect(out).toContain("big.bin: skipped, too large for GitHub");
    const stored = Object.keys(fake.files(repo));
    expect(stored).toContain("small.txt.pqbox");
    expect(stored).not.toContain("big.bin.pqbox");
  });

  test("a repository that is gone, hidden or emptied never empties the folder", async () => {
    const a = folder();
    write(a, "x.txt", "1");
    write(a, "docs/y.txt", "2");
    await nubes(a, ["init", repo]);
    await nubes(a, ["sync"]);
    const intact = () => {
      expect(read(a, "x.txt")).toBe("1");
      expect(read(a, "docs/y.txt")).toBe("2");
    };
    fake.removeRepo(repo);
    for (const cmd of ["pull", "sync", "push", "status"]) {
      await expect(nubes(a, [cmd])).rejects.toThrow(/404/);
      intact();
    }
    // There again, with no commit: the token sees it, the files are not in it.
    fake.addRepo(repo);
    for (const cmd of ["pull", "sync", "push", "status"]) {
      await expect(nubes(a, [cmd])).rejects.toThrow(/nothing was changed/);
      intact();
    }
    expect(fake.commitCount(repo)).toBe(0);
    // What the message says to do when it is on purpose.
    rmSync(join(a, ".nubes/state.json"));
    await nubes(a, ["sync"]);
    intact();
    expect(fake.files(repo)["x.txt"]).toBe("1");
  });

  test("a repository made again in the place of the synced one never empties the folder", async () => {
    const a = folder();
    write(a, "x.txt", "1");
    await nubes(a, ["init", repo]);
    await nubes(a, ["sync"]);
    // Deleted (or renamed) on GitHub, and another device started a new one of the same name.
    fake.removeRepo(repo);
    fake.addRepo(repo);
    fake.push(repo, { ".nubes/meta.json": "{}", "x.txt": "another file", "README.md": "new" });
    write(a, "y.txt", "2");
    for (const cmd of ["pull", "sync", "push", "status"])
      await expect(nubes(a, [cmd])).rejects.toThrow(/nothing was changed/);
    expect(read(a, "x.txt")).toBe("1");
    expect(existsSync(join(a, "README.md"))).toBe(false);
    expect(fake.commitCount(repo)).toBe(1);
    // What the message says to do when it is on purpose: both versions are kept.
    rmSync(join(a, ".nubes/state.json"));
    await nubes(a, ["sync"]);
    expect(Object.values(fake.files(repo)).sort()).toEqual(
      ["1", "2", "another file", "new", "{}"].sort(),
    );
  });

  test("a deleted manifest does not make the files of an encrypted folder look deleted", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const a = folder();
    write(a, "x.txt", "1");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    await nubes(a, ["sync"]);
    fake.push(repo, { ".nubes/manifest.json": null });
    for (const cmd of ["pull", "sync"])
      await expect(nubes(a, [cmd])).rejects.toThrow(/nothing was changed/);
    expect(read(a, "x.txt")).toBe("1");
  });

  test("a file saved while the sync downloads is kept, and the next sync keeps both", async () => {
    const a = folder();
    write(a, "a.txt", "one");
    await nubes(a, ["init", repo]);
    await nubes(a, ["sync"]);
    fake.push(repo, { "a.txt": "from the phone", "new.txt": "also from the phone" });
    const handle = fake.handle;
    fake.handle = (req) => {
      if (req.method === "GET" && req.url.includes("/git/blobs/")) {
        write(a, "a.txt", "typed just now");
        write(a, "new.txt", "made here just now");
      }
      return handle(req);
    };
    try {
      expect(await nubes(a, ["sync"])).toContain("a.txt changed during the sync");
    } finally {
      fake.handle = handle;
    }
    expect(read(a, "a.txt")).toBe("typed just now");
    expect(read(a, "new.txt")).toBe("made here just now");

    await nubes(a, ["sync"]);
    expect(read(a, "a.txt")).toBe("from the phone");
    expect(read(a, "new.txt")).toBe("also from the phone");
    const kept = readdirSync(a).filter((f) => f.includes(".conflict-"));
    expect(kept.map((f) => read(a, f)).sort()).toEqual(["made here just now", "typed just now"]);
  });

  test("an edit saved during a long sync is not taken for the version just synced", async () => {
    const a = folder();
    write(a, "a.txt", "one");
    await nubes(a, ["init", repo]);
    await nubes(a, ["sync"]);
    fake.push(repo, { "b.txt": "from the phone" });
    const handle = fake.handle;
    fake.handle = async (req) => {
      if (req.method === "GET" && req.url.includes("/git/blobs/")) {
        // Saved a while before the sync ends (its hash cache trusts older times only).
        write(a, "a.txt", "two");
        const past = new Date(Date.now() - 60_000);
        utimesSync(join(a, "a.txt"), past, past);
      }
      return handle(req);
    };
    try {
      await nubes(a, ["sync"]);
    } finally {
      fake.handle = handle;
    }
    await nubes(a, ["sync"]);
    expect(fake.files(repo)["a.txt"]).toBe("two");
  });

  test("a file added under a folder that is a link here is not written through it, nor deleted there", async () => {
    const a = folder();
    const elsewhere = folder();
    write(a, "a.txt", "A");
    symlinkSync(elsewhere, join(a, "photos"));
    await nubes(a, ["init", repo]);
    await nubes(a, ["sync"]);
    fake.push(repo, { "photos/1.jpg": "from the phone" });
    expect(await nubes(a, ["sync"])).toContain("- photos: a link here");
    await nubes(a, ["sync"]);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(fake.files(repo)["photos/1.jpg"]).toBe("from the phone");
  });

  test("a synced file or folder replaced by a link here is not deleted for everyone", async () => {
    const a = folder();
    const elsewhere = folder();
    write(a, "notes.txt", "N");
    write(a, "photos/1.jpg", "one");
    write(a, "photos/2.jpg", "two");
    write(a, "gone.txt", "G");
    await nubes(a, ["init", repo]);
    await nubes(a, ["sync"]);
    // Moved to another disk, a link left in their place.
    renameSync(join(a, "photos"), join(elsewhere, "photos"));
    symlinkSync(join(elsewhere, "photos"), join(a, "photos"));
    renameSync(join(a, "notes.txt"), join(elsewhere, "notes.txt"));
    symlinkSync(join(elsewhere, "notes.txt"), join(a, "notes.txt"));

    const lines = (out: string) => out.split("\n").filter((l) => /photos|notes/.test(l));
    const told = [
      "- notes.txt: a link here, left as it is in the repository (nubes does not follow links)",
      "- photos: a link here, left as it is in the repository (nubes does not follow links)",
    ];
    for (const args of [["status"], ["sync", "--dry-run"], ["push"], ["pull"], ["sync"], ["sync"]])
      expect([args, lines(await nubes(a, args)).sort()]).toEqual([args, told]);
    const kept = { "notes.txt": "N", "photos/1.jpg": "one", "photos/2.jpg": "two" };
    expect(fake.files(repo)).toMatchObject(kept);

    // What changes there meanwhile does not go through the link; the rest syncs.
    fake.push(repo, { "photos/1.jpg": "new", "photos/2.jpg": null, "notes.txt": "new" });
    rmSync(join(a, "gone.txt"));
    expect(lines(await nubes(a, ["sync"])).sort()).toEqual(told);
    expect(fake.files(repo)["gone.txt"]).toBeUndefined();
    expect(fake.files(repo)).toMatchObject({ "photos/1.jpg": "new", "notes.txt": "new" });
    expect([read(elsewhere, "photos/1.jpg"), read(elsewhere, "notes.txt")]).toEqual(["one", "N"]);

    // The files back in place of the links: compared with the last sync before them.
    rmSync(join(a, "photos"));
    renameSync(join(elsewhere, "photos"), join(a, "photos"));
    expect(await nubes(a, ["sync"])).not.toContain("conflict");
    expect(read(a, "photos/1.jpg")).toBe("new");
    expect(existsSync(join(a, "photos/2.jpg"))).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "a file with a backslash in its name is left out, and the rest syncs",
    async () => {
      const a = folder();
      write(a, "keep.txt", "K");
      write(a, "24\\12 notes.txt", "N");
      await nubes(a, ["init", repo]);
      expect(await nubes(a, ["sync"])).toContain("24\\12 notes.txt: skipped");
      expect(fake.files(repo)["keep.txt"]).toBe("K");
      expect(read(a, "24\\12 notes.txt")).toBe("N");
    },
  );

  test.skipIf(process.platform === "win32")(
    "a file only its owner can read stays so when a sync or a restore replaces it",
    async () => {
      const a = folder();
      const mode = (p: string) => (statSync(join(a, p)).mode & 0o777).toString(8);
      write(a, "secret.txt", "1");
      chmodSync(join(a, "secret.txt"), 0o600);
      await nubes(a, ["init", repo]);
      const first = /commit (\w+)/.exec(await nubes(a, ["sync"]))?.[1] as string;

      fake.push(repo, { "secret.txt": "2, from the phone" });
      await nubes(a, ["sync"]);
      expect([read(a, "secret.txt"), mode("secret.txt")]).toEqual(["2, from the phone", "600"]);

      await nubes(a, ["restore", "secret.txt", "--at", first]);
      expect([read(a, "secret.txt"), mode("secret.txt")]).toEqual(["1", "600"]);

      // Changed on both sides: the copy and the version that takes its place.
      fake.push(repo, { "secret.txt": "3, from the phone" });
      await nubes(a, ["sync"]);
      const copy = readdirSync(a).find((f) => f.includes(".conflict-")) as string;
      expect([read(a, copy), mode(copy)]).toEqual(["1", "600"]);
      expect([read(a, "secret.txt"), mode("secret.txt")]).toEqual(["3, from the phone", "600"]);
    },
  );

  test("a folder replaced by a file elsewhere is replaced here by the same sync", async () => {
    const a = folder();
    write(a, "notes/one.txt", "1");
    write(a, "keep.txt", "K");
    await nubes(a, ["init", repo]);
    await nubes(a, ["sync"]);
    fake.push(repo, { "notes/one.txt": null, notes: "one file now" });
    expect(await nubes(a, ["sync"])).not.toContain("changed during the sync");
    expect(read(a, "notes")).toBe("one file now");
    // The same name in another case: one and the same file on macOS.
    fake.push(repo, { "keep.txt": null, "Keep.txt": "K" });
    await nubes(a, ["sync"]);
    expect(readdirSync(a)).toContain("Keep.txt");
  });

  test("restore never drops changes that were never synced, unless told to", async () => {
    const a = folder();
    write(a, "x.txt", "1");
    await nubes(a, ["init", repo]);
    const first = /commit (\w+)/.exec(await nubes(a, ["sync"]))?.[1] as string;
    write(a, "x.txt", "2");
    await nubes(a, ["sync"]);
    const back = ["restore", "x.txt", "--at", first];

    write(a, "x.txt", "3, not synced");
    await expect(nubes(a, back)).rejects.toThrow(/never synced/);
    expect(read(a, "x.txt")).toBe("3, not synced");
    await nubes(a, ["sync"]);
    await nubes(a, back);
    expect(read(a, "x.txt")).toBe("1");

    // Neither the version restored nor an edit on top of it is anywhere else but the first.
    write(a, "x.txt", "4, not synced");
    await expect(nubes(a, back)).rejects.toThrow(/never synced/);
    await nubes(a, [...back, "--force"]);
    expect(read(a, "x.txt")).toBe("1");
  });

  test("push and pull go one way; restore brings back an old version", async () => {
    const a = folder();
    write(a, "x.txt", "1");
    await nubes(a, ["init", repo]);
    await nubes(a, ["push"]);
    fake.push(repo, { "y.txt": "remote" });
    write(a, "x.txt", "2");
    await nubes(a, ["push"]);
    expect(existsSync(join(a, "y.txt"))).toBe(false);
    expect(fake.files(repo)["x.txt"]).toBe("2");
    await nubes(a, ["pull"]);
    expect(read(a, "y.txt")).toBe("remote");

    const log = await nubes(a, ["log", "x.txt"]);
    const first = log.trim().split("\n").at(-1)?.split(" ")[0] as string;
    await nubes(a, ["restore", "x.txt", "--at", first]);
    expect(read(a, "x.txt")).toBe("1");
    expect(await nubes(a, ["ls"])).toContain("2 file(s)");
  });

  test("a damaged entry of the current manifest does not stand in the way of older versions", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const MANIFEST = ".nubes/manifest.json";
    const a = folder();
    write(a, "pin.txt", "1234");
    write(a, "other.txt", "first");
    await nubes(a, ["init", repo, "--encrypt"], "laptop", "test-token", pass);
    const healthy = /commit (\w+)/.exec(await nubes(a, ["sync"]))?.[1] as string;
    write(a, "other.txt", "second");
    await nubes(a, ["sync"]);

    const manifest = JSON.parse(fake.files(repo)[MANIFEST] as string);
    manifest.files["pin.txt"].id = manifest.files["other.txt"].id;
    for (const damaged of [JSON.stringify(manifest), "not JSON"]) {
      fake.push(repo, { [MANIFEST]: damaged });
      write(a, "other.txt", "second");
      expect(await nubes(a, ["log"])).toContain(healthy);
      expect(await nubes(a, ["restore", "other.txt", "--at", healthy])).toContain("restored");
      expect(read(a, "other.txt")).toBe("first");
      expect(await nubes(a, ["restore", "pin.txt", "--at", healthy])).toContain("already has");
      // The version asked for is still checked, and so is everything before a sync.
      const at = ["restore", "pin.txt", "--at", "main"];
      await expect(nubes(a, at)).rejects.toThrow(/altered|invalid manifest/);
      await expect(nubes(a, ["sync"])).rejects.toThrow(/altered|invalid manifest/);
    }
  });

  test("watch reacts to file events within seconds, and polls the branch with its ETag", async () => {
    const a = folder();
    write(a, "first.txt", "1");
    await nubes(a, ["init", repo]);
    const p = Bun.spawn([BIN, "watch", "--interval", "2"], {
      stdout: "ignore",
      stderr: "ignore",
      cwd: a,
      env: env(a),
    });
    const until = async (cond: () => boolean, ms = 15_000) => {
      const end = Date.now() + ms;
      while (!cond()) {
        if (Date.now() > end) throw new Error("timed out");
        await Bun.sleep(100);
      }
    };
    try {
      await until(() => fake.files(repo)["first.txt"] === "1");
      // A local edit is pushed after the 2 s debounce, not at the next poll.
      const before = fake.stats.notModified;
      write(a, "notes/new.md", "# new");
      await until(() => fake.files(repo)["notes/new.md"] === "# new", 10_000);
      // A remote change comes down at the next poll.
      fake.push(repo, { "from-ipad.txt": "hi" });
      await until(() => existsSync(join(a, "from-ipad.txt")), 10_000);
      expect(read(a, "from-ipad.txt")).toBe("hi");
      // Unchanged polls were answered 304.
      await until(() => fake.stats.notModified > before, 10_000);
    } finally {
      p.kill();
      await p.exited;
    }
  });

  test("watch follows .nubesignore: a file no longer left out is synced again when it changes", async () => {
    const a = folder();
    write(a, ".nubesignore", "*.log\n");
    write(a, "a.log", "1");
    await nubes(a, ["init", repo]);
    const p = Bun.spawn([BIN, "watch", "--interval", "60"], {
      stdout: "ignore",
      stderr: "ignore",
      cwd: a,
      env: env(a),
    });
    const sent = async (path: string, text: string) => {
      const end = Date.now() + 10_000;
      while (fake.files(repo)[path] !== text) {
        if (Date.now() > end) throw new Error(`${path} was never sent`);
        await Bun.sleep(100);
      }
    };
    try {
      await sent(".nubesignore", "*.log\n");
      write(a, ".nubesignore", "*.tmp\n");
      await sent("a.log", "1");
      write(a, "a.log", "2, edited");
      await sent("a.log", "2, edited");
    } finally {
      p.kill();
      await p.exited;
    }
  });

  describe("watch does not ask GitHub again and again", () => {
    /** Runs watch for `ms`: how many times it tried to sync, then `after`, if it still runs. */
    async function watched(a: string, interval: number, ms: number, after = async () => {}) {
      const start = fake.log.length;
      const p = Bun.spawn([BIN, "watch", "--interval", String(interval)], {
        stdout: "ignore",
        stderr: "ignore",
        cwd: a,
        env: env(a),
      });
      try {
        await Bun.sleep(ms);
        // Every sync, and nothing else here, reads the repository's tree.
        const syncs = fake.log
          .slice(start)
          .filter((l) => l.startsWith(`GET /repos/${repo}/git/trees/`)).length;
        await after();
        return syncs;
      } finally {
        p.kill();
        await p.exited;
      }
    }

    test("while a change here is refused, and sends it once it is accepted", async () => {
      const a = folder();
      write(a, "first.txt", "1");
      await nubes(a, ["init", repo]);
      await nubes(a, ["sync"]);
      write(a, "second.txt", "2");
      fake.readOnly.add("test-token");
      try {
        const syncs = await watched(a, 2, 5_000, async () => {
          fake.readOnly.delete("test-token");
          const end = Date.now() + 10_000;
          while (fake.files(repo)["second.txt"] !== "2") {
            if (Date.now() > end) throw new Error("never sent");
            await Bun.sleep(100);
          }
        });
        expect(syncs).toBeGreaterThan(0);
        expect(syncs).toBeLessThan(5);
      } finally {
        fake.readOnly.delete("test-token");
      }
    });

    test("for a file too large for GitHub", async () => {
      const a = folder();
      write(a, "big.bin", "");
      truncateSync(join(a, "big.bin"), 100 * 1024 * 1024 + 1);
      write(a, "small.txt", "fits");
      await nubes(a, ["init", repo]);
      const syncs = await watched(a, 60, 12_000);
      expect(fake.files(repo)["small.txt"]).toBe("fits");
      expect(syncs).toBeLessThan(4);
    });
  });

  test("service install --print writes a launchd agent or a systemd unit running watch", async () => {
    const a = folder();
    await nubes(a, ["init", repo]);
    const out = await nubes(a, ["service", "install", "--print"]);
    if (process.platform === "darwin") {
      expect(out).toContain("<key>Label</key>");
      expect(out).toContain(`<string>${realpathSync(a)}</string>`);
      expect(out).toContain("<string>watch</string>");
    } else {
      expect(out).toContain(`-C "${realpathSync(a)}" watch`);
      expect(out).toContain("WantedBy=default.target");
    }
    expect(await nubes(a, ["service", "status"])).toContain("no service");
  });

  test("a prefix syncs only a sub-folder of the repository", async () => {
    fake.push(repo, { "README.md": "not synced" });
    const a = folder();
    write(a, "a.txt", "A");
    await nubes(a, ["init", `${repo}:cloud/docs`]);
    await nubes(a, ["sync"]);
    expect(fake.files(repo)["cloud/docs/a.txt"]).toBe("A");
    expect(existsSync(join(a, "README.md"))).toBe(false);
  });

  test(".nubesignore keeps files local", async () => {
    const a = folder();
    write(a, ".nubesignore", "*.tmp\nbuild/\n");
    write(a, "a.tmp", "x");
    write(a, "build/out.bin", "x");
    write(a, "keep.txt", "x");
    await nubes(a, ["init", repo]);
    await nubes(a, ["sync"]);
    expect(Object.keys(fake.files(repo)).sort()).toEqual([
      ".nubes/meta.json",
      ".nubesignore",
      "keep.txt",
    ]);
  });
});

describe.skipIf(!has)("nubes CLI with a pool of repositories", () => {
  let name = "";
  beforeEach(() => {
    name = `pool${n}`;
  });
  const member = (i: number) => `octo/${name}-${i}`;
  const own = (files: Record<string, string>) =>
    Object.keys(files)
      .filter((p) => !p.startsWith(".nubes/"))
      .sort();

  test("init <name> creates the first private repository; another device joins it", async () => {
    const a = folder();
    write(a, "notes/todo.md", "milk");
    const out = await nubes(a, ["init", name]);
    expect(out).toContain(`created the private repository ${member(1)}`);
    expect(fake.hasRepo(member(1))).toBe(true);
    const meta = JSON.parse(fake.files(member(1))[".nubes/meta.json"] as string);
    expect(meta).toMatchObject({ format: "nubes", version: 3, pool: name, index: 1 });
    await nubes(a, ["sync"]);
    expect(own(fake.files(member(1)))).toEqual(["notes/todo.md"]);

    const b = folder();
    expect(await nubes(b, ["init", name], "ipad")).not.toContain("created the private");
    await nubes(b, ["sync"], "ipad");
    expect(read(b, "notes/todo.md")).toBe("milk");
    expect(fake.hasRepo(member(2))).toBe(false);
    expect(await nubes(b, ["status"], "ipad")).toContain(`${member(1)}: `);
  });

  test("a full repository spills new files into a new one; edits stay where they are", async () => {
    const a = folder();
    write(a, "old.txt", "v1");
    await nubes(a, ["init", name, "--max-size", "1G"]);
    await nubes(a, ["sync"]);
    fake.setSize(member(1), 2 * 1024 ** 3);

    write(a, "new.txt", "fresh");
    write(a, "old.txt", "v2");
    const out = await nubes(a, ["sync"]);
    expect(out).toContain(`created the private repository ${member(2)}`);
    expect(out).toContain(`in ${member(1)}`);
    expect(out).toContain(`in ${member(2)}`);
    expect(fake.files(member(1))["old.txt"]).toBe("v2");
    expect(fake.files(member(1))["new.txt"]).toBeUndefined();
    expect(fake.files(member(2))["new.txt"]).toBe("fresh");
    expect(JSON.parse(fake.files(member(2))[".nubes/meta.json"] as string).index).toBe(2);

    // Another device sees one folder.
    const b = folder();
    await nubes(b, ["init", name], "ipad");
    await nubes(b, ["sync"], "ipad");
    expect(read(b, "new.txt")).toBe("fresh");
    expect(read(b, "old.txt")).toBe("v2");
    expect(await nubes(b, ["ls"], "ipad")).toContain("2 file(s)");
    const status = await nubes(b, ["status"], "ipad");
    expect(status).toContain(`${member(1)}: 2.0 GB of 1.0 GB (full`);

    // Deleting a file deletes it in its own repository.
    rmSync(join(b, "new.txt"));
    await nubes(b, ["sync"], "ipad");
    expect(fake.files(member(2))["new.txt"]).toBeUndefined();
    await nubes(a, ["sync"]);
    expect(existsSync(join(a, "new.txt"))).toBe(false);

    // log and restore find the right repository.
    const log = await nubes(a, ["log", "old.txt"]);
    const first = log.trim().split("\n").at(-1)?.split(" ")[0] as string;
    await nubes(a, ["restore", "old.txt", "--at", first]);
    expect(read(a, "old.txt")).toBe("v1");
  });

  test("the same new path in two repositories: one keeps it, the other becomes a conflict copy", async () => {
    const a = folder();
    await nubes(a, ["init", name]);
    await nubes(a, ["sync"]);
    fake.addRepo(member(2));
    fake.push(member(2), { ".nubes/meta.json": JSON.stringify({ format: "nubes", pool: name }) });
    fake.push(member(1), { "x.txt": "from one", "same.txt": "S" });
    fake.push(member(2), { "x.txt": "from two", "same.txt": "S" });
    await nubes(a, ["sync"]);
    expect(read(a, "x.txt")).toBe("from one");
    const copy = readdirSync(a).find((f) => f.startsWith("x.conflict-")) as string;
    expect(copy).toBeDefined();
    expect(read(a, copy)).toBe("from two");
    expect(own(fake.files(member(1)))).toEqual(["same.txt", "x.txt"]);
    expect(own(fake.files(member(2)))).toEqual([copy]);
    expect(await nubes(a, ["sync"])).toContain("up to date");
  });

  test("an encrypted pool: one passphrase, the key follows into new repositories", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const a = folder();
    write(a, "a.txt", "secret one");
    await nubes(a, ["init", name, "--encrypt"], "laptop", "test-token", pass);
    await nubes(a, ["sync"]);
    expect(fake.files(member(1))["a.txt.pqbox"]).not.toContain("secret");
    fake.setSize(member(1), 6 * 1024 ** 3);
    write(a, "b.txt", "secret two");
    await nubes(a, ["sync"]);
    const two = fake.files(member(2));
    expect(two[".nubes/key.json"]).toBe(fake.files(member(1))[".nubes/key.json"] as string);
    expect(two["b.txt.pqbox"]).toBeDefined();
    expect(two["b.txt.pqbox"]).not.toContain("secret");

    const b = folder();
    await nubes(b, ["init", name], "desk", "test-token", pass);
    await nubes(b, ["sync"], "desk");
    expect(read(b, "a.txt")).toBe("secret one");
    expect(read(b, "b.txt")).toBe("secret two");
    expect(await nubes(b, ["lock"], "desk")).toContain("key removed");
    await expect(nubes(b, ["sync"], "desk")).rejects.toThrow(/encrypted/);
  });

  test("an encrypted pool with one repository that lost its key is refused, never sent in clear", async () => {
    const pass = { NUBES_PASSPHRASE: "correct horse battery staple" };
    const a = folder();
    write(a, "a.txt", "SECRET one");
    await nubes(a, ["init", name, "--encrypt"], "laptop", "test-token", pass);
    await nubes(a, ["sync"]);
    fake.setSize(member(1), 6 * 1024 ** 3);
    write(a, "b.txt", "SECRET two");
    await nubes(a, ["sync"]);
    const key = fake.files(member(1))[".nubes/key.json"] as string;
    const nothingInClear = () => {
      for (const i of [1, 2]) expect(fake.blobs(member(i)).join("\n")).not.toContain("SECRET");
    };

    // The key file deleted from the second one.
    fake.push(member(2), { ".nubes/key.json": null });
    write(a, "b.txt", "SECRET two, edited");
    write(a, "c.txt", "SECRET three");
    const refused = () => expect(nubes(a, ["sync"])).rejects.toThrow(member(2));
    await refused();
    // Its manifest too: the encrypted files then look like plain ones.
    fake.push(member(2), { ".nubes/manifest.json": null });
    await refused();
    expect(read(a, "b.txt")).toBe("SECRET two, edited");
    // The same on a device that joins now.
    const b = folder();
    await expect(nubes(b, ["init", name], "desk", "test-token", pass)).rejects.toThrow(member(2));
    nothingInClear();

    // Someone else's key file there.
    fake.push(member(2), { ".nubes/key.json": key.replace(/"salt": "..../, '"salt": "AAAA') });
    await expect(nubes(a, ["sync"])).rejects.toThrow(/another key/);
    nothingInClear();

    // Emptied of everything: it gets the key again first.
    fake.push(
      member(2),
      Object.fromEntries(Object.keys(fake.files(member(2))).map((p) => [p, null])),
    );
    fake.push(member(2), { ".nubes/meta.json": `{"format":"nubes","version":3,"pool":"${name}"}` });
    await nubes(a, ["push"]);
    expect(fake.files(member(2))[".nubes/key.json"]).toBe(key);
    expect(Object.keys(fake.files(member(2)))).toContain("c.txt.pqbox");
    nothingInClear();
  });

  describe("a pool encrypted before manifest version 2", () => {
    // test/fixtures/pool-v1.json: two repositories, written by the CLI and the
    // web app of the last version that wrote version 1 (commit 552db35).
    const PASS = "correct horse battery staple";
    const pass = { NUBES_PASSPHRASE: PASS };
    const contents: Record<string, string> = {
      "pin.txt": "1234",
      "docs/été.md": "written by the CLI in the first repository",
      "both.txt": "from the first repository",
      "second.txt": "written by the CLI in the second repository",
      "web.txt": "written by the web app in the second repository",
    };
    const COPY = "from the second repository"; // of both.txt, too
    let first: string[] = [];
    beforeEach(() => {
      const saved: Record<string, string>[] = JSON.parse(
        readFileSync(resolve(import.meta.dir, "fixtures/pool-v1.json"), "utf8"),
      );
      first = saved.map((files, i) => {
        fake.addRepo(member(i + 1));
        const raw = Object.entries(files).map(([p, b64]) => {
          const data = new Uint8Array(Buffer.from(b64, "base64"));
          if (p !== ".nubes/meta.json") return [p, data] as const;
          return [p, JSON.stringify({ ...JSON.parse(Buffer.from(data).toString()), pool: name })];
        });
        return fake.push(member(i + 1), Object.fromEntries(raw));
      });
    });
    const text = (i: number) => fake.files(member(i))[".nubes/manifest.json"] as string;
    const versions = () => [1, 2].map((i) => JSON.parse(text(i)).version);
    const commits = () => [1, 2].map((i) => fake.commitCount(member(i)));
    const webPool = () =>
      new Pool(new GitHub("test-token", { api }), { owner: "octo", name, maxSize: 5 * 1024 ** 3 });
    const sealed = () => {
      expect(versions()).toEqual([2, 2]);
      for (const i of [1, 2]) {
        expect(text(i)).not.toContain("plainSha");
        for (const c of [...Object.values(contents), COPY])
          expect(text(i)).not.toContain(gitBlobSha(new TextEncoder().encode(c)));
      }
    };
    /** Everything is there, for a new CLI device and for the web app. */
    async function complete() {
      const d = folder();
      await nubes(d, ["init", name], "new", "test-token", pass);
      await nubes(d, ["sync"], "new");
      const copy = readdirSync(d).find((f) => f.startsWith("both.conflict-")) as string;
      const want = { ...contents, [copy]: COPY };
      for (const [p, c] of Object.entries(want)) expect(read(d, p)).toBe(c);
      const web = webPool();
      await web.unlock(await web.state(), PASS);
      const s = await web.state();
      expect([...s.files.keys()].sort()).toEqual(Object.keys(want).sort());
      for (const [p, f] of s.files)
        expect(new TextDecoder().decode(await web.get(f.sha))).toBe(want[p] as string);
    }

    test("the CLI reads it, rewrites both manifests, and loses nothing", async () => {
      const a = folder();
      // Joining a pool already gets its repositories ready to be written.
      await nubes(a, ["init", name], "desk", "test-token", pass);
      sealed();
      await nubes(a, ["sync"], "desk");
      await complete();
      const before = commits();
      expect(await nubes(a, ["sync"], "desk")).toContain("up to date");
      expect(commits()).toEqual(before);
      // The old commits still open, in the repository that is not the first too.
      write(a, "second.txt", "edited");
      await nubes(a, ["sync"], "desk");
      await nubes(a, ["restore", "second.txt", "--at", first[1] as string], "desk");
      expect(read(a, "second.txt")).toBe(contents["second.txt"] as string);
      // A repository added since starts in version 2, with the same key.
      for (const i of [1, 2]) fake.setSize(member(i), 6 * 1024 ** 3);
      write(a, "third.txt", "in a third one");
      await nubes(a, ["sync"], "desk");
      const third = fake.files(member(3));
      expect(JSON.parse(third[".nubes/manifest.json"] as string).version).toBe(2);
      expect(third[".nubes/key.json"]).toBe(fake.files(member(1))[".nubes/key.json"] as string);
    });

    test("the web app reads it, rewrites both manifests with its next change, and loses nothing", async () => {
      const web = webPool();
      await web.unlock(await web.state(), PASS);
      const s = await web.state();
      expect(new TextDecoder().decode(await web.get(s.files.get("pin.txt")?.sha as string))).toBe(
        "1234",
      );
      expect(versions()).toEqual([1, 1]);
      expect(s.hasMeta).toBe(false);
      await web.ensureMeta(s);
      sealed();
      const before = commits();
      await web.ensureMeta(await web.state());
      expect(commits()).toEqual(before);
      await complete();
    });

    test("an upgrade that stopped after one repository is finished by the CLI, or by the web app", async () => {
      const cli = async () => {
        const a = folder();
        await nubes(a, ["init", name], "desk", "test-token", pass);
        await nubes(a, ["sync"], "desk");
      };
      const web = async () => {
        const p = webPool();
        await p.unlock(await p.state(), PASS);
        await p.ensureMeta(await p.state());
      };
      const old = [1, 2].map(text);
      for (const finish of [cli, web]) {
        for (const i of [1, 2])
          fake.push(member(i), { ".nubes/manifest.json": old[i - 1] as string });
        const p = webPool();
        await p.unlock(await p.state(), PASS);
        const s = await p.state();
        await p.members[0]?.upgradeManifest(s.members?.[0] as RemoteState);
        expect(versions()).toEqual([2, 1]);
        await finish();
        sealed();
      }
    });
  });

  test("the web app reads and writes the same pool as the CLI", async () => {
    const a = folder();
    write(a, "cli.txt", "from the terminal");
    await nubes(a, ["init", name, "--max-size", "1G"]);
    await nubes(a, ["sync"]);
    fake.setSize(member(1), 2 * 1024 ** 3);

    const gh = new GitHub("test-token", { api });
    const web = new Pool(gh, { owner: "octo", name, maxSize: 1024 ** 3 });
    const s = await web.state();
    expect([...s.files.keys()]).toEqual(["cli.txt"]);
    await web.apply(async (now) => {
      const data = new TextEncoder().encode("from the browser");
      const sha = gitBlobSha(data);
      await web.put(data, sha, now, "web.txt");
      return [{ path: "web.txt", sha }];
    }, "nubes: 1 added (from ipad)");
    expect(fake.files(member(2))["web.txt"]).toBe("from the browser");

    await nubes(a, ["sync"]);
    expect(read(a, "web.txt")).toBe("from the browser");
    write(a, "web.txt", "edited in the terminal");
    await nubes(a, ["sync"]);
    expect(fake.files(member(2))["web.txt"]).toBe("edited in the terminal");
  });

  test("a repository of the pool that is gone or emptied never empties the folder", async () => {
    const a = folder();
    write(a, "one.txt", "1");
    await nubes(a, ["init", name]);
    await nubes(a, ["sync"]);
    fake.setSize(member(1), 6 * 1024 ** 3);
    write(a, "two.txt", "2");
    await nubes(a, ["sync"]);
    expect(fake.files(member(2))["two.txt"]).toBe("2");
    fake.removeRepo(member(2));
    await expect(nubes(a, ["pull"])).rejects.toThrow(/404/);
    fake.addRepo(member(2));
    await expect(nubes(a, ["pull"])).rejects.toThrow(member(2));
    expect(read(a, "one.txt")).toBe("1");
    expect(read(a, "two.txt")).toBe("2");
  });

  test("pull writes nothing to the repositories, even with the same path in two of them", async () => {
    const a = folder();
    write(a, "one.txt", "1");
    await nubes(a, ["init", name]);
    await nubes(a, ["sync"]);
    fake.setSize(member(1), 6 * 1024 ** 3);
    write(a, "two.txt", "2");
    await nubes(a, ["sync"]);
    // Two devices added the same new files at once, to two repositories.
    fake.push(member(1), { "same.txt": "same", "both.txt": "from the phone" });
    fake.push(member(2), { "same.txt": "same", "both.txt": "from the desk" });
    const commits = () => [fake.commitCount(member(1)), fake.commitCount(member(2))];
    const before = commits();
    fake.tokens.add("reader");
    fake.readOnly.add("reader");
    await nubes(a, ["pull"], "laptop", "reader");
    expect(commits()).toEqual(before);
    expect(read(a, "same.txt")).toBe("same");
    expect(read(a, "both.txt")).toBe("from the phone");

    // The next sync cleans up, and loses neither version.
    await nubes(a, ["sync"]);
    const texts = () => [
      ...Object.values(fake.files(member(1))),
      ...Object.values(fake.files(member(2))),
    ];
    for (const text of ["from the phone", "from the desk"]) {
      expect(texts().filter((t) => t === text)).toHaveLength(1);
      expect(readdirSync(a).filter((f) => f !== ".nubes" && read(a, f) === text)).toHaveLength(1);
    }
  });

  test("a public repository of the pool's name is refused before anything is sent, empty or not", async () => {
    const a = folder();
    write(a, "a.txt", "SECRET");
    fake.addRepo(member(1), { private: false });
    await expect(nubes(a, ["init", name])).rejects.toThrow(/not a private repository/);
    fake.push(member(1), { ".nubes/meta.json": JSON.stringify({ format: "nubes", pool: name }) });
    await expect(nubes(a, ["init", name])).rejects.toThrow(/not a private repository/);
    expect(existsSync(join(a, ".nubes/config.json"))).toBe(false);
    fake.setPrivate(member(1), true);
    await nubes(a, ["init", name]);

    // The next one, when the first is full.
    await nubes(a, ["sync"]);
    write(a, "b.txt", "SECRET too");
    fake.setSize(member(1), 6 * 1024 ** 3);
    fake.addRepo(member(2), { private: false });
    await expect(nubes(a, ["sync"])).rejects.toThrow(`${member(2)} is not a private repository`);
    expect(fake.blobs(member(2))).toEqual([]);
  });

  test("a repository made public after the folder was linked receives nothing more", async () => {
    const a = folder();
    write(a, "a.txt", "one");
    await nubes(a, ["init", name]);
    await nubes(a, ["sync"]);
    fake.setPrivate(member(1), false);
    write(a, "a.txt", "SECRET edit");
    await expect(nubes(a, ["sync"])).rejects.toThrow(/not a private repository/);
    expect(fake.blobs(member(1)).join("\n")).not.toContain("SECRET");
  });

  test("a token that cannot create repositories, and a name already taken, are refused", async () => {
    fake.tokens.add("no-admin");
    fake.noAdmin.add("no-admin");
    const a = folder();
    await expect(nubes(a, ["init", name], "laptop", "no-admin")).rejects.toThrow(/Administration/);
    expect(existsSync(join(a, ".nubes/config.json"))).toBe(false);

    fake.addRepo(member(1));
    fake.push(member(1), { "README.md": "someone else's" });
    await expect(nubes(a, ["init", name])).rejects.toThrow(/not part of the nubes pool/);
  });
});
