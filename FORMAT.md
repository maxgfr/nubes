# nubes repository format (version 4)

A nubes folder is a branch of a GitHub repository, optionally restricted to a
sub-folder (the *prefix*). Nothing in it is specific to nubes except one file:

```
.nubes/meta.json        at the repository root
{ "format": "nubes", "version": 1, "mode": "plain", "createdAt": "<RFC 3339>" }
```

It is written by the first client that uses the repository (through the
contents API, which also works on an empty repository). The rest of the tree
is the user's files, stored as regular blobs (`100644`, or `100755` for
executables). Symlinks and submodules are ignored by nubes.

## Paths

Relative, `/`-separated, no empty, `.` or `..` component, no backslash or NUL.
Anything else in a tree is never written to disk (`unsafePath` skip). Paths
under `.nubes/` at the top of the nubes folder (the prefix, or the
repository root) are nubes' own and are never synced.

## Encrypted folders (version 4, `"mode": "pqbox"`)

A nubes folder can be encrypted end to end with
[pqbox](https://github.com/maxgfr/pqbox) and its default suite `pqbox-max`
(post-quantum hybrid: ML-KEM-1024 + ECDH P-384). It is chosen when the folder
is created, and only for an empty folder; a plain folder is never converted
(create a new repository, or a new folder `owner/repo:folder`, and copy the
files there). A folder is encrypted when it holds `.nubes/key.json`:

```
<folder>/.nubes/meta.json      { "format": "nubes", "version": 4, "mode": "pqbox", "suite": "pqbox-max", "publicKey": "<base64>", "createdAt": … }
<folder>/.nubes/key.json       the folder's key pair, locked by the passphrase (below)
<folder>/.nubes/manifest.json  { "version": 2, "files": { "<path>": { "id", "size", "blobSha" } } }
<folder>/<path>.pqbox          each file: a pqbox sealed box to the folder's public key
```

- **Files.** Each file is a pqbox sealed box (`pqbox-max`): a fresh KEM
  encapsulation to the folder's public key (ML-KEM-1024 + ECDH P-384,
  combined with SHA3-256), HKDF-SHA-256, then XChaCha20-Poly1305. A sealed
  file is the plain size plus 1,711 bytes.
- **Key file.** `key.json` is

  ```
  { "format": "nubes-key", "version": 1, "salt": "<base64, 16 bytes>", "key": "<base64>" }
  ```

  `key` is a pqbox AEAD ciphertext (XChaCha20-Poly1305, associated data
  `nubes/v1/key-file`) of `{ "secretKey": "<base64>", "publicKey": "<base64>" }`
  (the pqbox KEM key pair), under the key
  `HKDF-SHA-256(Argon2id(passphrase, salt), info = "nubes/v1/folder-key")`.
  Argon2id is pqbox's `password::derive_key` (`passwordDeriveKey` in the web
  app) with the costs of key file version 1: 64 MiB, 3 passes, 1 lane. The
  costs belong to the version and are never read from the file: other costs
  mean a new version. A `key.json` of another format or version is refused.
- Only the contents are encrypted: paths, sizes and dates stay visible.
- A device remembers that a folder is encrypted (`"encrypted": true` in the
  CLI's `config.json`, in the web app's link) and refuses it without
  `key.json`. Any device refuses a folder that has a `manifest.json` and no
  `key.json`: the manifest is only ever written next to one.
- **Manifest.** `id` is the git blob id of the plain content (20 bytes),
  sealed: base64 of a pqbox AEAD ciphertext (XChaCha20-Poly1305) under
  `HKDF-SHA-256(<pqbox secret key>, info = "nubes/v2/manifest-key")`, with
  associated data `nubes/v2/plain-id\n<blobSha>\n<path>` (so it opens for that
  blob and that path only; one that does not open makes the folder refused,
  except by `nubes log` and `nubes restore`, to get back what it was before).
  A keyed hash would hide it as well, but the plain id is needed back: the
  engine compares it with the local files', as in a plain folder, and a
  download is checked against it. An entry that does not change keeps its
  bytes. A device without the key lists names and sizes, and can delete; it
  cannot plan a sync. An entry has the id of the manifest's version only: a
  `plainSha` in version 2 (or an `id` in version 1) is dropped when read, and an
  entry without its own is refused. `size` is not sealed: it is shown, and
  counted when a pool chooses a repository.
- **Manifest version 1** had `plainSha`, the same id in clear, in place of
  `id`: a reader could check a guess of a file's content. It is still read, in
  old commits too. A device with the key rewrites it in version 2 before its
  next change, or when it joins a pool with `nubes init` (one more commit in
  each repository, no file touched); older commits keep it. `nubes pull` and
  `nubes status` do not, nor does a token that may only read. A
  nubes that only knows version 1 refuses version 2 without writing anything
  (its CLI says ``invalid manifest: missing field `plainSha` ``: it reads the
  entries before the version; its web app names the version), and a commit it had prepared on the earlier state is refused by GitHub (the
  branch moved).
- Encryption is not deterministic, so the same content stored again gets a
  new `blobSha`. The manifest records it so that unchanged content is never
  encrypted or uploaded again (a move reuses the blob).
- The manifest is written in the same commit as the files. A `<path>.pqbox`
  whose blob is not the manifest's (written by something else than nubes),
  and any other file, are left alone.
- Each device asks the passphrase once and keeps the secret key: the CLI in
  the macOS Keychain or a 0600 file next to its credentials (base64url), the
  web app like its token (localStorage when signed in to stay, else the tab's
  session), with the public key. It is kept per repository, branch and folder
  (up to CLI 2.0.6, the branch did not count).
- **A kept key is checked against the folder before it is used**, as the folder
  may have been made again, or the key kept for another branch: in version 2 it
  must open one of the ids; in version 1, or without files, it must be the
  `publicKey` of the folder's `meta.json`, and open one of the three smallest
  files if there are any. A key that does not pass is left where it is, nothing
  is written, and the passphrase is asked. The key that `key.json` then gives
  must open an id or a file too.
- `manifest.json` of another version than 1 and 2 is refused, with its version
  in the message, whatever its entries look like.
- Version 2 (age, X25519) is no longer read: a folder that holds
  `.nubes/key.age` and no `key.json` is refused with a message, never taken
  for a plain folder.

## Pools (version 3)

A nubes folder can also be spread over several repositories of one account,
named `<name>-1`, `<name>-2`… (a *pool*; `nubes init <name>`, or a name in
the web app). nubes creates them, private, as they fill up. Each member is a
whole repository (no prefix) on its default branch, and says it belongs:

```
<name>-<n>/.nubes/meta.json   { "format": "nubes", "version": 3, "mode": "plain", "pool": "<name>", "index": n, "maxSize": <bytes>, "createdAt": … }
```

- **Members** are numbered from 1 without gaps. A client knows the members it
  has seen and checks whether `<name>-<n+1>` exists before each sync. A
  repository of that name whose meta.json does not say `"pool": "<name>"`
  (and that is not empty) is refused, never taken over.
- **The folder** is the union of the members' trees (`merge` in
  `crates/core/src/pool.rs`). A path lives in one member, its *owner*. If two
  members hold the same path (two devices added it at the same time), the
  lowest index keeps it: an identical copy elsewhere is deleted, a different
  one is renamed to a conflict copy in its member. The planner then runs on
  the union, as for one repository.
- **Placement** (`place`): a change to an existing path goes to its owner (a
  file never moves between repositories, so no change ever needs a commit in
  two of them). A new path goes to the first member with room that already
  holds the same content (a rename uploads nothing), else to the first member
  with room, else to a new member. A member has room if its size (GitHub's
  `size`, every version counted, updated with a delay) plus what the sync
  already placed in it, plus the file, stays within `maxSize` (5 GiB by
  default, set when the pool is created); an empty member always takes one
  file.
- **Commits**: one per member that changes, members that receive files first
  and those that only lose some last, each fast-forward only. If one of them
  moved meanwhile, the client reads every member again and plans again: what
  was already committed then looks the same on both sides.
- **Encryption**: the whole pool or none of it. An encrypted member's
  meta.json says `"version": 4, "mode": "pqbox"` with the public key, next
  to its pool fields. The first member's `key.json` is copied byte for byte
  into every new member (same key pair, same passphrase), each member has its
  own `manifest.json`. A member without `key.json` gets it before anything
  else is written there, and only if it holds no file; one that holds files
  and no `key.json`, or another `key.json`, makes the whole pool refused. A device keeps one key for the pool.

## Local state (CLI: `<folder>/.nubes/`, web: IndexedDB)

- `config.json`: `{ repo, branch, prefix, device }`, or for a pool
  `{ pool: { owner, name, maxSize }, device }`.
- `state.json`: `{ head, files: { <path>: { sha, size, mtime } } }`, the base
  snapshot of the last sync. `sha` is the git blob id, `mtime` (ns) is set
  only when the local file is known to have that content, and lets the next
  scan skip re-hashing unchanged files. A pool records `heads` (repository →
  commit) instead of `head`, and `members` (`[{ repo, branch }]`).

## Sync

`plan(base, local, remote)` in `crates/core/src/plan.rs`; the cases are
listed in `crates/core/tests/vectors.json`. A sync then:

1. uploads the missing blobs (`POST /git/blobs`, skipped for ids already in the tree);
2. creates one tree on top of the remote tree (`base_tree`, `sha: null` deletes) and one commit;
3. moves the branch without force; if GitHub refuses (someone pushed), it starts over from step 0;
4. writes downloads through a temporary file and a rename, renames conflict copies, deletes;
5. stores the planned next base.

In a pool, steps 1 to 3 run once per member that changes (see Pools), and
a new member is created first if the placement asks for one.

Conflict copies are named `<stem>.conflict-<device>-<YYYYMMDD-HHMM>[-n]<ext>`.
