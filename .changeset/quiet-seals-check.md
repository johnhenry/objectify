---
"@johnhenry/objectify": minor
---

Behaviour changes:

- Security: Python classes no longer run unless the store is opened with `new Objectify({ allowUnsandboxedPython: true })`, matching the CLI's `--allow-unsandboxed-python`.
- `create({ class })` now fails when no class file exists, and stores the class's state schema (using Deno for TypeScript, or Python with the opt-in above), so non-conforming writes are rejected. The first TypeScript extraction downloads `ts-json-schema-generator`.
- Malformed `expire` and `since` strings throw.

Fixes: `list()` hides expired objects; `list({ since })` accepts durations; concurrent writers no longer collide; `set(undefined)` gives a readable error; TypeScript classes can `import { DoBase } from 'objectify'`; Python dataclass classes with postponed annotations load; Deno permissions follow `class.json` as the CLI does.
