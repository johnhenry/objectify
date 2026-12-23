# Contributing

## Prerequisites

For the CLI (`src/main.rs`):

- [Rust](https://rustup.rs) 1.70 or later, with `cargo`. CI builds and tests with the current stable toolchain.
- A C compiler (`cc`, so `gcc` or `clang`). `rusqlite` is built with its `bundled` feature, which compiles SQLite from source during `cargo build`. Without one the build fails in the `libsqlite3-sys` build script.

For the TypeScript adapter (`packages/objectify`) and the npm launcher (`npm/objectify-cli`):

- Node.js 26 or later, and npm. `npm ci` at the repository root installs every workspace, including `better-sqlite3`, a native addon that installs from its N-API prebuilds.

Optional, at run time only:

- [Deno](https://deno.land), to call methods on TypeScript classes (`objectify use <id> <method>`).
- Python 3 (`python3`, else `python`, on `PATH`), to call methods on Python classes.

No test starts Deno or Python, so `cargo test` and `npm test` do not need them.

On NixOS the nixpkgs attributes are `cargo rustc gcc`, plus `deno` and `python3` for class methods.

## Building

```sh
git clone <repo>
cd objectify
cargo build          # debug
cargo build --release  # optimized, stripped binary
```

The binary lands at `target/release/objectify` (or `target/debug/objectify` for debug builds). SQLite is compiled and linked statically, so no system libraries are required, only the C compiler above.

## Project structure

```
src/
  main.rs       — everything: CLI, context resolution, DB, IDs,
                  time utilities, class runner, all command implementations
Cargo.toml
Cargo.lock
```

The codebase is intentionally kept in a single file. Resist splitting it unless a module becomes independently testable and reusable.

## Running tests

```sh
cargo test                      # the CLI
npm ci && npm test              # the TypeScript adapter: builds it, then runs node --test
node --test npm/objectify-cli/test/   # the npm launcher's platform resolution
```

## Key design constraints to preserve

**IDs are ULIDs with prefix resolution.** Do not switch to sequential integers or UUIDs. Prefix resolution (any unambiguous prefix resolves to the full ID) is load-bearing for ergonomics.

**stdout is always valid JSON, stderr is always `{"error": "..."}`.** Every code path must honor this. Table output for human-readable commands (`list`, `log`) is only rendered when stdout is a TTY — piping always gets JSON.

**`set` is always full replacement.** Never add merge semantics. Agents rely on explicit read-then-write for predictability.

**History is append-only.** `rewind` writes a new version, never deletes. `destroy` and `gc` are the only deletions, and they are explicit and permanent.

**Full snapshots, no deltas.** Every event row stores the complete JSON state. This keeps the schema simple and history directly readable without reconstruction.

**Deno is optional.** The commands `get`, `set`, `list`, `log`, `diff`, `rewind`, `fork`, and `gc` must never require Deno. Only `use <id> <method>` (class method dispatch) touches Deno.

**No background processes.** No daemon, no cron, no pid files. GC is lazy and triggered only by `objectify gc`.

## Adding a command

1. Add a variant to the `Command` enum in `main.rs`.
2. Write a `cmd_<name>` function that returns `Result<()>`.
3. Add a match arm in `run()`.
4. Document it in `README.md` and add a line to `CHANGELOG.md`.

## Making a release

See "Releasing" in [README.md](README.md#releasing). In short: main is the release
branch. Bump `Cargo.toml` and add a `CHANGELOG.md` section as usual; the npm packages
release when their version bump merges to `main` (no tags or GitHub Releases are
created by hand -- they are by-products of the publish workflows).

## Reporting issues

Open a GitHub issue. Include the objectify version (`objectify --version`), the command that failed, and the full stderr output.
