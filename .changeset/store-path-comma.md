---
"@johnhenry/objectify": patch
---

A comma in the path of the store, or in a `read` or `write` path of `class.json`, is part of the path. It used to separate two paths, so a TypeScript class could not read the files next to it. Deno 2.9.6 to 2.9.10 can't take a path with a comma (denoland/deno#37114); there such a path is left out of the permissions.

A TypeScript class also gets its schema when the path has a `*`, `?` or `[` in it.
