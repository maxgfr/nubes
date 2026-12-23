# AGENTS.md

- `crates/core`: the sync engine (pure Rust). Any rule change goes with a new
  case in `crates/core/tests/vectors.json`, which both `cargo test` and
  `bun run test` (through WebAssembly) replay.
- `crates/wasm`: wasm-bindgen wrapper; `bun run engine` builds it into
  `src/engine/pkg` (git-ignored). The `wasm-bindgen` crate is pinned to the
  CLI version used in CI.
- `cli/`: the `nubes` binary. `src/github.rs` mirrors `src/github/client.ts`;
  keep the two clients in step.
- `src/`: the Preact web app. Only `api.github.com` is reachable (CSP in
  `scripts/build.ts`); URLs must stay relative (the site works under any base).
  `public/move.html` is the same on every site of maxgfr.fr: never edited here.
- Cryptography goes through pqbox only (`pqbox` crate and npm package, suite
  `pqbox-max`), never a hand-written primitive. `cli/src/crypt.rs` and
  `src/crypto.ts` mirror each other: same labels (`nubes/v<N>/<purpose>`),
  same key file, Argon2id costs fixed by the key file's version (never read
  from it). The passphrase key's known answer, `test/fixtures/encrypted-v1`,
  `test/fixtures/manifest-v2` and `test/fixtures/pool-v1.json` are frozen: a
  change there locks every encrypted folder out.
- `test/fake-github.ts`: in-memory GitHub used by every test. Never call the
  real API from tests.
- Commits follow Conventional Commits: `fix`/`feat` on `cli/` or `crates/`
  release a new CLI version (`cli-v*` tags) picked up daily by
  `maxgfr/homebrew-tap`.

Checks: `bun run typecheck && bun run lint && bun run test && cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace && bun run test:e2e`.
