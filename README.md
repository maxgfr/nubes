# nubes

[![CI](https://github.com/maxgfr/nubes/actions/workflows/ci.yml/badge.svg)](https://github.com/maxgfr/nubes/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/maxgfr/nubes?filter=cli-v*&label=cli)](https://github.com/maxgfr/nubes/releases)

**Your files in private GitHub repositories you own.** Give your folder a name:
nubes creates the repositories (`<name>-1`, then `<name>-2` when the first one
is full…) and shows them as one folder. Drop files in the browser from any
device, sync a folder from the terminal, get every version back from the
history. There is no nubes server: the web app and the CLI talk to the GitHub
API directly with a fine-grained token you create.

**Web app:** https://nubes.maxgfr.fr/ · **CLI:** `brew install maxgfr/tap/nubes`

Used it at its old address, `maxgfr.github.io/nubes`? A browser keeps the data of
each address apart: https://nubes.maxgfr.fr/move.html copies yours. A folder of
this computer kept in sync has to be linked again.

## How it works

- Files are stored **as plain files** in private repositories of your account
  (or in one repository you pick, or a sub-folder of one). You can read them
  on github.com, clone them with git, and the history keeps every version.
- **One name, as many repositories as needed.** GitHub recommends keeping a
  repository under 5 GB (every version counts). New files go to the first
  repository with room; when all are full, nubes creates the next one,
  private. A file stays in the repository that holds it, edits included, so
  no change ever spans two commits for one file. The limit is 5 GB by
  default (`--max-size`).
- Each change is **one commit** per repository it touches: dropping 40 photos
  makes one commit, not 40.
  A commit only lands if nobody else committed in the meantime; otherwise
  nubes reads the branch again and re-plans. Several devices can work at the
  same time without overwriting each other.
- A file is identified by its **git blob id** (the SHA-1 git computes), so
  nubes compares a local file with the remote copy without downloading it,
  and never uploads the same content twice.
- The sync engine (`crates/core`, in Rust) is **shared**: the CLI runs it
  natively, the web app runs the same code compiled to WebAssembly. Both
  replay the same test vectors (`crates/core/tests/vectors.json`).

### Sync rules

| Situation | What happens |
|---|---|
| Changed on one side | Copied to the other side |
| Deleted on one side, unchanged on the other | Deleted on both |
| Deleted on one side, **edited** on the other | The edit wins |
| Edited on both sides | Both kept: your copy becomes `name.conflict-<device>-<date>.ext` |
| Larger than 100 MB | Skipped (GitHub's limit), and reported |
| The same new path added to two repositories at once | The first repository keeps it; the other copy becomes a conflict copy (or is dropped if identical) |

`.nubesignore` (gitignore syntax) keeps files out. `.nubes/`, `.git/`,
`.DS_Store`, `Thumbs.db` and Office lock files are always ignored.

## Devices

| Device | How |
|---|---|
| **iPad, iPhone, Android, any browser** | Open the web app. Upload files or whole folders (button, drag from the Files app, paste an image, or take a photo), preview, edit text and Markdown notes, browse photos in a grid, search and sort every file, select several to move, zip or delete at once, restore old versions or recently deleted files, see the activity of each device. Files added offline are sent when the network is back (two of the same name become two versions); a folder marked "Keep offline" opens without a network. What other devices push shows up within 30 s, or as soon as you come back to the tab. Install it to the home screen as an app. |
| **Mac, Linux** | The CLI: `nubes sync` on demand, `nubes watch` to keep a folder in sync, `nubes service install` to do it in the background from every login. |
| **Chrome, Edge (desktop)** | The web app can also keep a local folder in two-way sync while the tab is open ("Sync a folder of this computer"), with the same engine as the CLI. |

Safari (iPadOS, macOS) does not let a web page keep write access to a folder,
so the browser cannot mirror a folder of the Files app by itself. Because the
repository is ordinary git, a git client for iPad (Working Copy, for
instance) can clone it into Files when you need that.

## Setup

1. Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new).
   GitHub's defaults give a token nubes cannot use, so on that page:
   - **Repository access**: choose **All repositories** (nubes creates its
     repositories as they fill up);
   - **Permissions**: click **Add permissions**, check **Contents** and
     **Administration**, set both to **Read and write**;
   - **Generate token** and copy it.
2. Paste it in the web app and give your folder a name (`nubes` by default),
   or run `nubes login` then `nubes init <name>`. nubes creates the private
   repository `<name>-1` right away. Use the same name on every device.

To use **one existing repository** instead (no repository created for you),
give the token **Only select repositories** with that repository and
**Contents: Read and write** only, then pick it under "Use an existing
repository instead" in the web app, or run `nubes init owner/repo`. Such a
token cannot see or touch anything else (see [`SECURITY.md`](SECURITY.md)).

The token is kept in your browser (local storage if you choose "stay signed
in", the tab's session storage otherwise) and is only ever sent to
`api.github.com`; the page's Content Security Policy forbids any other
destination. The CLI keeps it in the macOS Keychain, or in
`~/.config/nubes/credentials` (mode 0600) on Linux. `NUBES_TOKEN` and
`gh auth token` work too.

## CLI

```sh
brew install maxgfr/tap/nubes

nubes login                      # paste the token (checked with GitHub, then stored)
cd ~/Documents/cloud
nubes init nubes                 # repositories nubes-1, nubes-2… (--max-size 5G, --device name)
nubes init you/nubes-files       # or one existing repository: you/repo:sub/folder, --branch name
nubes status                     # what a sync would do
nubes sync                       # two-way, one commit
nubes init vault --encrypt       # a new folder, encrypted end to end with a passphrase
nubes watch                      # sync within seconds of a change, while running
nubes service install            # the same in the background, from every login
```

| Command | |
|---|---|
| `nubes push` / `nubes pull` | One direction only (`pull` never loses an unpushed edit: it keeps a conflict copy) |
| `nubes watch [--interval 15]` | Syncs 2 s after a local change, and when the repository changes (checked every 15 s with an ETag: an unchanged repository costs no rate limit) |
| `nubes service install` / `status` / `uninstall` | Runs `nubes watch` for this folder from every login: a LaunchAgent on macOS (log in `.nubes/watch.log`), a `systemd --user` unit on Linux (`journalctl --user -u nubes-…`). Needs a stored token (`nubes login`) |
| `nubes ls [folder]` | List the remote files (all the repositories of the folder) |
| `nubes log [path]` | Commits that changed a path |
| `nubes restore <path> --at <commit>` | Write an older version into the folder (then `nubes sync`); refused if the file has changes never synced, unless `--force` |
| `nubes whoami` | Account and token source in use |
| `nubes unlock` / `nubes lock` | Enter an encrypted folder's passphrase (the device then keeps its key) / forget the key. `NUBES_PASSPHRASE` works too |
| `nubes skill` | Print the agent skill |

The folder's state lives in `.nubes/` (config and the last synced snapshot).
Without `state.json` the next sync sees both sides as new: identical files
match, differing ones become conflict copies, nothing is deleted.

## Encryption

A folder can be encrypted end to end when it is created: `nubes init <name>
--encrypt` (or `owner/repo --encrypt`, `owner/repo:folder`), or "Encrypt the
files end to end" when naming the folder in the web app. Each file is stored
as `<name>.pqbox`, a sealed box of [pqbox](https://github.com/maxgfr/pqbox)
with its default suite `pqbox-max`: post-quantum hybrid encryption
(ML-KEM-1024 + ECDH P-384 key exchange, then XChaCha20-Poly1305): reading a
file takes breaking both halves, and against a future quantum computer the
contents rest on ML-KEM-1024. nubes signs nothing: the hybrid covers the
contents only, not the transport (TLS to GitHub) or git's ids. The folder's key is in the
repository (copied into each new repository of the folder: one passphrase
for all of them), locked by your passphrase (Argon2id), which each device
asks for once.
GitHub then sees file names and sizes, not contents (for a folder encrypted by
an older nubes, its Git history also keeps a SHA-1 fingerprint of each file, with
which a guess can be checked: see `SECURITY.md`). Update nubes on every device:
an older one refuses the folder, and changes nothing in it, once a newer one has
written there (the CLI with the message `invalid manifest`). A plain folder cannot be
converted: create a new one and copy the files. See [`FORMAT.md`](FORMAT.md)
and [`SECURITY.md`](SECURITY.md).

## Agent skill

```sh
npx skills add maxgfr/nubes
```

Teaches coding agents to use the `nubes` CLI ([`skills/nubes/SKILL.md`](skills/nubes/SKILL.md)).

## Limits

- 100 MB per file (GitHub's limit for blobs), 4 KB less in an encrypted
  folder (encryption adds 1.7 KB). Larger files are skipped and reported,
  never split. Git LFS (2 GB per file, but a 10 GB storage and bandwidth
  quota) and release assets are not reachable from the browser, so nubes
  does not use them.
- GitHub recommends a repository under 1 GB, and strongly under 5 GB. Every
  version counts. The web app shows the size, and `nubes status` warns past
  1 GB.
- About 5,000 API requests an hour per token. Syncing an unchanged folder
  costs one request (none for `nubes watch`, whose checks are conditional);
  a change costs about three plus one per new file.
- Empty folders do not exist in git: a folder appears once it has a file.

## Development

```sh
bun install
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.128
bun run engine      # Rust → WebAssembly (src/engine/pkg)
bun run dev         # http://localhost:5173/?nosw
bun run test        # unit tests, engine vectors, CLI against a fake GitHub
cargo test --workspace
bun run test:e2e    # Playwright: Chromium, iPad (Chromium and WebKit)
```

The tests never touch GitHub: `test/fake-github.ts` is an in-memory GitHub
(real blob ids, fast-forward-only refs, GitHub's quirks) that serves the unit
tests, the Playwright tests and the CLI integration tests.

See [FORMAT.md](FORMAT.md) for the repository format and [SECURITY.md](SECURITY.md)
for the threat model.

## License

MIT
