---
"@johnhenry/objectify": patch
---

Classes run when the path of the store has a `'`, `"`, `\`, `%` or `#` in it, which includes every Windows path. The path went into the generated script as it was, so the call failed and no schema was stored. Deno and Python are also found on a Windows machine without `which`.
