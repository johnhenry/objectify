# @johnhenry/objectify

## 0.1.1

### Patch Changes

- 9bba988: Calls to TypeScript classes work when the store is opened with a relative `dir`, such as `new Objectify({ dir: '.objectify' })`.

## 0.1.0

### Minor Changes

- f8d46ab: Behaviour changes:

  - Security: Python classes no longer run unless the store is opened with `new Objectify({ allowUnsandboxedPython: true })`, matching the CLI's `--allow-unsandboxed-python`.
  - `create({ class })` now fails when no class file exists, and stores the class's state schema (using Deno for TypeScript, or Python with the opt-in above), so non-conforming writes are rejected. The first TypeScript extraction downloads `ts-json-schema-generator`.
  - Malformed `expire` and `since` strings throw.

  Fixes: `list()` hides expired objects; `list({ since })` accepts durations; concurrent writers no longer collide; `set(undefined)` gives a readable error; TypeScript classes can `import { DoBase } from 'objectify'`; Python dataclass classes with postponed annotations load; Deno permissions follow `class.json` as the CLI does.

## 0.0.2

### Patch Changes

- 6a60864: Security: validate class names in the TypeScript adapter. `Objectify.create({ class })` and class-file lookup (`findClassFile` / `ObjectRef.call`) now reject any class name that is not composed solely of ASCII letters, digits, `_` and `-`, so a name such as `../../tmp/x` can no longer resolve to and execute a `.ts`/`.py` file outside the classes directory. This brings the adapter in line with the Rust CLI, which has validated class names since the fix for #7.
