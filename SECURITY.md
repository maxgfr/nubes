# Security

## Model

- **No nubes server.** The web app is static files on GitHub Pages; the CLI is
  a single binary. Both talk to `api.github.com` only.
- **Your token, your scope.** For a folder spread over repositories nubes
  creates (`nubes init <name>`, or a name in the web app), the token needs
  *All repositories* with *Contents* and *Administration: Read and write*:
  it can then read, write and administer every repository of your account,
  deleting them included (nubes never does). Treat it like a password.
  nubes only creates private repositories named `<name>-<n>` and only writes
  to those whose `.nubes/meta.json` says they belong to that name; a public
  one of that name is refused, as is one whose visibility GitHub does not
  tell. (An existing repository you pick yourself is yours to keep private.)
  To keep a token to one repository, use one existing repository instead
  (`nubes init owner/repo`): a fine-grained token limited to it with
  *Contents: Read and write* can read and write that repository's contents
  and nothing else.
- **Plain folders are not encrypted.** Keep the repository private: anyone
  with access to it, and GitHub itself, can read the files.
- **Encrypted folders** (`nubes init owner/repo --encrypt`, or "Encrypt the
  files end to end" in the web app) store each file's content as a sealed box
  of [pqbox](https://github.com/maxgfr/pqbox), suite `pqbox-max`: a fresh
  hybrid key encapsulation per file (ML-KEM-1024 + ECDH P-384: breaking it
  takes breaking both, and against a quantum computer it rests on
  ML-KEM-1024), HKDF-SHA-256, then XChaCha20-Poly1305. GitHub then sees the file names, sizes, dates and
  commit messages, not the contents.
  `.nubes/manifest.json` records the git id (a SHA-1) of each *plain* file, so
  that unchanged files are not uploaded again; it is sealed with a key derived
  from the folder's.
- **Folders encrypted before manifest version 2** had these ids in clear.
  Someone who can read the repository cannot turn an id back into a file, but
  can check a guess: whether you hold a given known file, or which of a few
  possible contents a short file has (a PIN, a yes or no). The next sync
  rewrites the manifest, but **the repository's Git history keeps the old
  ones**: for every version of a file synced before that, the guess can still
  be checked. If that matters, create a new encrypted folder, copy the files
  there, and delete the old repository.
- All of nubes' cryptography goes through
  pqbox (the Rust crate in the CLI, the npm package in the browser);
  randomness comes from the operating system's (or the browser's) CSPRNG.
- The folder's key pair is in the repository (`.nubes/key.json`), encrypted
  with your passphrase: Argon2id (pqbox's `derive_key`, 64 MiB, 3 passes),
  HKDF-SHA-256, then XChaCha20-Poly1305. The costs are fixed by the key
  file's version, never read from the file, so someone who can write to the
  repository cannot weaken them or make a device spend more. The
  passphrase's strength is the folder's: Argon2id slows down guessing, it
  does not make a weak passphrase strong. Nobody can reset it.
- Encryption protects the contents, not the folder's shape: someone who can
  write to the repository cannot read the files, but can delete them, or swap
  which encrypted file a name points to (a version 1 `.nubes/manifest.json`
  put back is accepted, with the ids it gives), or add files sealed to the folder's public key (sealed
  boxes do not authenticate who wrote them), or put an older version of the
  folder back: devices then sync to it as to any other change. The history
  keeps every earlier version. They cannot turn encryption off on a device that
  knows the folder as encrypted: once a key file is gone, from one repository
  of a pool or from all of them, the device refuses the folder instead of
  sending files in clear. A repository added to the pool, or emptied, gets the
  folder's key before anything is written to it.
  A replaced `key.json` is not used by devices that already keep the key, and
  a new device would refuse it ("wrong passphrase", or that it opens nothing in
  the folder if it is the one of your other folder with the same passphrase); in a pool, a `key.json`
  that differs from the others is refused by every device. A device never
  takes the public key from `meta.json`, only from the key it unlocked; it compares
  the two before it uses a key it kept (with a changed `meta.json` it asks the passphrase).
- The web app lists an encrypted folder before its passphrase is given: names
  and sizes as the repository gives them, not checked. A file opened from that
  list once the key is there is checked against its name first.
- A new device only knows what the repository says. If someone removed every
  trace of encryption (key file, manifest, encrypted files), it sees a plain
  folder: when a folder you encrypted does not ask for its passphrase, stop.
- pqbox, and the post-quantum crates under it, have not been independently
  audited (see pqbox's
  [threat model](https://github.com/maxgfr/pqbox/blob/main/THREAT_MODEL.md)).
- Outside pqbox, on purpose: git's SHA-1 blob ids (git's object format; they
  name content and catch corruption, they are not what keeps it secret), TLS
  to `api.github.com` (HTTPS), and the SHA-256 checksums of the release
  binaries (what Homebrew checks).
- A device keeps the folder's key, not the passphrase: the CLI in the macOS
  Keychain or a 0600 file, the web app like its token. Anyone with access to
  that device's storage can read the folder: `nubes lock` (CLI) or "Forget
  the key here" (web) removes it, and signing out of the web app does too.

## Web app

- Strict Content Security Policy injected at build time: scripts from the
  page's origin only (plus WebAssembly), `connect-src` limited to
  `api.github.com`, no inline script or style, Trusted Types required.
- No third-party script, font, analytics or CDN.
- The token is in `localStorage` only if you choose "stay signed in",
  otherwise in `sessionStorage`. Signing out removes it. Anyone with access to
  your browser profile can read it: revoke it on GitHub if a device is lost.
- The browser keeps one storage per *origin*. `nubes.maxgfr.fr` serves nubes
  alone. The old address, `maxgfr.github.io`, is shared with the author's
  other projects: a page of any of them could read this storage, the token and
  the keys of encrypted folders included. `/move.html` copies what was stored
  there, inside the browser and after you confirm, then offers to delete the
  old copy. Do not clear the site data of `maxgfr.github.io` for that: it
  would erase what the other projects keep there too.
- The page refuses to run inside a frame.
- Offline copies stay in the browser's storage for this site: the last
  listing, files added offline and text typed in the editor but not saved in
  IndexedDB, the files of folders marked "Keep offline" in Cache Storage (all
  of them decrypted, for an encrypted folder). Signing out erases the listings
  and the offline files of every folder opened in this browser, and says so if
  it could not. Files added offline and not sent yet stay until they are, text
  not saved until you save or discard it: no repository has them. Before
  signing out, the page names those of encrypted folders and asks whether to
  erase or keep them; the same for the current folder before leaving it or
  forgetting its key, which also erases its offline files. When the token
  expires, the page signs out by itself: nobody is asked, they stay.

## CLI

- The token comes from `NUBES_TOKEN`, the macOS Keychain (written through
  `security -i` on stdin, never on a command line), a 0600 file on Linux, or
  `gh auth token`.
- Paths from the remote tree are validated before anything is written, and
  every downloaded or uploaded blob is checked against its git id.

## Reporting

Open a private security advisory on https://github.com/maxgfr/nubes/security/advisories.
