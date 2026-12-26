# @johnhenry/objectify

## 0.1.3

### Patch Changes

- 19a871a: A comma in the path of the store, or in a `read` or `write` path of `class.json`, is part of the path. It used to separate two paths, so a TypeScript class could not read the files next to it.

  **If your `class.json` has two paths in one string, split them.** `"read": ["/a,/b"]` allowed the two paths `/a` and `/b` until now. From now on it is one path with the name `/a,/b`; write `"read": ["/a", "/b"]` for two. The same goes for `write`.

  Deno 1.x and Deno 2.9.6 to 2.9.10 (denoland/deno#37114) can't take a path with a comma. With these, objectify leaves the path out of the permissions, and a warning names the path and the Deno version.

  A TypeScript class also gets its schema when the path has a `*`, `?` or `[` in it.

## 0.1.2

### Patch Changes

- b2424a8: Classes run when the path of the store has a `'`, `"`, `\`, `%` or `#` in it, which includes every Windows path. The path went into the generated script as it was, so the call failed and no schema was stored. Deno and Python are also found on a Windows machine without `which`.
- 1ffeb71: A database file that `new Objectify()` refuses, because its tables or schema version don't match, is closed again. On Windows it could not be deleted or moved until the process ended.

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
