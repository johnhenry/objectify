---
"@johnhenry/objectify": patch
---

A database file that `new Objectify()` refuses, because its tables or schema version don't match, is closed again. On Windows it could not be deleted or moved until the process ended.
