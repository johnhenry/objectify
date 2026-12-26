---
"@johnhenry/objectify": patch
---

A comma in the path of the store, or in a `read` or `write` path of `class.json`, is part of the path. It used to separate two paths, so a TypeScript class could not read the files next to it.

**If your `class.json` has two paths in one string, split them.** `"read": ["/a,/b"]` allowed the two paths `/a` and `/b` until now. From now on it is one path with the name `/a,/b`; write `"read": ["/a", "/b"]` for two. The same goes for `write`.

Deno 1.x and Deno 2.9.6 to 2.9.10 (denoland/deno#37114) can't take a path with a comma. With these, objectify leaves the path out of the permissions, and a warning names the path and the Deno version.

A TypeScript class also gets its schema when the path has a `*`, `?` or `[` in it.
