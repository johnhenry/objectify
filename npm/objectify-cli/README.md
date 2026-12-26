# @johnhenry/objectify-cli

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fobjectify-cli.svg)](https://www.npmjs.com/package/@johnhenry/objectify-cli)

`objectify` — persistent, versioned JSON objects backed by SQLite. A stateful,
agent-friendly CLI: `create` an object, `use` it to read/write state, `log` /
`diff` / `rewind` through its version history, `fork` an independent copy.

Full CLI reference, architecture notes, and "designed for agents" docs live at
**https://opensource.johnhenry.me/objectify/**.

> **This is the first npm distribution of the `objectify` CLI.** The CLI has
> existed as a `cargo build --release` / GitHub-release binary before now —
> this package (and its per-platform siblings) is a new packaging story,
> not an import of a previously-published npm package. Versioning starts at
> `0.0.0`, matching this project's usual convention for a package's first
> appearance under the `@johnhenry` scope, extended here to cover "first npm
> appearance at all," since there's no prior npm version to restart from.
> Named `objectify-cli` rather than plain `objectify` because
> [`@johnhenry/objectify`](https://www.npmjs.com/package/@johnhenry/objectify)
> is this project's TypeScript adapter package — the CLI command you actually
> run is still `objectify`, only the npm package name differs.

## Install

```sh
npm install -g @johnhenry/objectify-cli
```

or run it without installing:

```sh
npx @johnhenry/objectify-cli --help
```

## How this works

This package is a thin ~100-line Node.js shim (`bin/objectify.js`). It ships
no compiled code itself — it detects your OS/architecture at runtime and
delegates to the real binary, which lives in one of seven tiny per-platform
packages:

| Package | Platform |
|---|---|
| `@johnhenry/objectify-cli-darwin-arm64` | macOS, Apple Silicon |
| `@johnhenry/objectify-cli-darwin-x64` | macOS, Intel |
| `@johnhenry/objectify-cli-linux-x64` | Linux, x64 (glibc) |
| `@johnhenry/objectify-cli-linux-arm64` | Linux, arm64 (glibc) |
| `@johnhenry/objectify-cli-linux-x64-musl` | Linux, x64 (musl, e.g. Alpine) |
| `@johnhenry/objectify-cli-linux-arm64-musl` | Linux, arm64 (musl, e.g. Alpine) |
| `@johnhenry/objectify-cli-win32-x64` | Windows, x64 |

`npm install` only downloads the one matching your machine — it's listed as
an `optionalDependency` with `os`/`cpu` fields, which is how npm decides which
optional dependencies to actually fetch. This is the same pattern used by
`esbuild`, `@swc/core`, and `turbo`. No postinstall script runs and no network
request happens beyond npm's own package resolution — see
[`bin/objectify.js`](./bin/objectify.js) for the full resolution logic and
error messages if the right platform package didn't get installed.

## Platform support

Linux `x64` and `arm64` each have two builds: one for glibc and one for musl
(Alpine-based images). `bin/objectify.js` detects musl at runtime (via
`process.report`, falling back to `ldd --version`) and picks the right one
automatically.

## Integrity

Every package published from CI carries an [npm provenance
attestation](https://docs.npmjs.com/generating-provenance-statements)
(Sigstore-backed, tying the published package back to the exact GitHub
Actions run, commit, and source repo that built it) — check with
`npm audit signatures` after installing.

On top of that, this package ships a `checksums.json` manifest pinning the
expected SHA-256 of each platform binary for this version. Before executing
anything, `bin/objectify.js` hashes the resolved binary and compares it
against the pinned value, refusing to run on a mismatch. This is
defense-in-depth on top of provenance, not a replacement for it — see
[`bin/objectify.js`](./bin/objectify.js) (`verifyChecksum`) for details.

## License

MIT — see [LICENSE](./LICENSE).
