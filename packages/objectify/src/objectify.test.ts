import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { Objectify } from './objectify.js';
import { openDb } from './db.js';
import { buildDenoFlags, COMMA_PROBE, escapesCommas, findClassFile } from './runner.js';
import { spawn, spawnSync } from 'node:child_process';

function writeClass(dir: string, file: string, source: string): void {
  mkdirSync(join(dir, 'classes'), { recursive: true });
  writeFileSync(join(dir, 'classes', file), source);
}

function installed(bin: string): boolean {
  return spawnSync(bin, ['--version']).status === 0;
}

function withStore(fn: (store: Objectify, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'objectify-test-'));
  const store = new Objectify({ dir });
  try {
    fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('create + use + get/set round-trips state', () => {
  withStore((store) => {
    const id = store.create({ description: 'test object' });
    const ref = store.use(id);

    ref.set({ theme: 'dark' });
    assert.deepEqual(ref.get(), { theme: 'dark' });

    ref.set({ theme: 'light' });
    assert.deepEqual(ref.get(), { theme: 'light' });
  });
});

test('log records one entry per write, in order', () => {
  withStore((store) => {
    const id = store.create();
    const ref = store.use(id);
    ref.set({ n: 1 });
    ref.set({ n: 2 });

    const log = ref.log();
    assert.equal(log.length, 3); // create + 2 sets
    assert.equal(log[0].method, 'create');
    assert.equal(log[1].method, 'set');
    assert.equal(log[2].method, 'set');
  });
});

test('rewind restores prior state as a new version, non-destructively', () => {
  withStore((store) => {
    const id = store.create();
    const ref = store.use(id);
    ref.set({ n: 1 });
    ref.set({ n: 2 });

    const { rewoundTo, newVersion } = ref.rewind(2);
    assert.equal(rewoundTo, 2);
    assert.equal(newVersion, 4);
    assert.deepEqual(ref.get(), { n: 1 });
    assert.equal(ref.log().length, 4);
  });
});

test('diff returns an RFC 6902 JSON Patch between two versions', () => {
  withStore((store) => {
    const id = store.create();
    const ref = store.use(id);
    ref.set({ n: 1 });
    ref.set({ n: 2 });

    const patch = ref.diff(2, 3) as { op: string; path: string; value: unknown }[];
    assert.ok(Array.isArray(patch));
    assert.ok(patch.some((op) => op.path === '/n' && op.value === 2));
  });
});

test('fork creates an independent copy with its own history', () => {
  withStore((store) => {
    const id = store.create({ description: 'original' });
    const ref = store.use(id);
    ref.set({ n: 1 });

    const forkId = ref.fork();
    assert.notEqual(forkId, ref.shortId);

    const forkRef = store.use(forkId);
    assert.deepEqual(forkRef.get(), { n: 1 });

    forkRef.set({ n: 99 });
    assert.deepEqual(ref.get(), { n: 1 }); // original untouched
  });
});

test('list filters by class and respects limit', () => {
  withStore((store, dir) => {
    writeClass(dir, 'Widget.ts', '');
    store.create({ description: 'a' });
    store.create({ description: 'b', class: 'Widget' });

    const all = store.list();
    assert.equal(all.length, 2);

    const widgets = store.list({ class: 'Widget' });
    assert.equal(widgets.length, 1);
    assert.equal(widgets[0].class, 'Widget');
  });
});

test('gc deletes only expired objects', () => {
  withStore((store) => {
    const keep = store.create({ description: 'keep' });
    // A negative duration parses to an already-past expiry timestamp.
    const expired = store.create({ description: 'expired', expire: '-1s' });

    const removed = store.gc();
    assert.equal(removed, 1);
    assert.doesNotThrow(() => store.use(keep));
    assert.throws(() => store.use(expired), /object not found/);
  });
});

test('destroy removes an object permanently', () => {
  withStore((store) => {
    const id = store.create();
    store.destroy(id);
    assert.throws(() => store.use(id), /object not found/);
  });
});

// ── schema compatibility ───────────────────────────────────────────────────

function withTmpDb(fn: (dbPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'objectify-schema-test-'));
  const dbPath = join(dir, 'objectify.db');
  try {
    fn(dbPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('openDb accepts a fresh (nonexistent) database file', () => {
  withTmpDb((dbPath) => {
    const db = openDb(dbPath);
    assert.doesNotThrow(() => db.prepare('SELECT COUNT(*) FROM objects').get());
    db.close();
  });
});

test('openDb accepts a pre-existing, correctly-shaped database (e.g. from the Rust CLI, which never sets user_version)', () => {
  withTmpDb((dbPath) => {
    // Simulate a store created by the Rust CLI: correct tables/columns, but
    // user_version left at its SQLite default of 0.
    const seed = new Database(dbPath);
    seed.exec(`
      CREATE TABLE objects (
        id TEXT PRIMARY KEY, class TEXT, description TEXT, schema TEXT,
        created_at TEXT NOT NULL, expires_at TEXT
      );
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, method TEXT NOT NULL, state TEXT NOT NULL,
        created_at TEXT NOT NULL, UNIQUE(object_id, version)
      );
    `);
    seed.close();

    assert.doesNotThrow(() => {
      const db = openDb(dbPath);
      db.close();
    });
  });
});

test('openDb rejects a SQLite file with an unrelated schema (same table name, different shape)', () => {
  withTmpDb((dbPath) => {
    const seed = new Database(dbPath);
    // A table named "objects" that has nothing to do with objectify's schema.
    seed.exec('CREATE TABLE objects (name TEXT, price REAL);');
    seed.close();

    assert.throws(() => openDb(dbPath), /incompatible objectify database/);
  });
});

test('openDb rejects a database with a mismatched schema version', () => {
  withTmpDb((dbPath) => {
    const seed = new Database(dbPath);
    seed.exec(`
      CREATE TABLE objects (
        id TEXT PRIMARY KEY, class TEXT, description TEXT, schema TEXT,
        created_at TEXT NOT NULL, expires_at TEXT
      );
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, method TEXT NOT NULL, state TEXT NOT NULL,
        created_at TEXT NOT NULL, UNIQUE(object_id, version)
      );
    `);
    // A future/foreign schema version this code doesn't know how to handle.
    seed.pragma('user_version = 99');
    seed.close();

    assert.throws(() => openDb(dbPath), /incompatible objectify database/);
  });
});

// ── class-name validation / path traversal (issue #7) ─────────────────────

const BAD_CLASS_NAMES = [
  '../evil',
  '../../etc/passwd',
  'a/b',
  'a\\b',
  '..',
  '.',
  '/tmp/evil',
  'C:\\evil',
  '%2e%2e%2fevil',
  '..%2fevil',
  '%2Fetc%2Fpasswd',
  'evil\0',
  'evil\0.py',
  'a b',
  '',
];

test('create rejects class names that could escape the classes directory', () => {
  withStore((store) => {
    for (const bad of BAD_CLASS_NAMES) {
      assert.throws(
        () => store.create({ class: bad }),
        /invalid class name|cannot be empty/,
        `expected rejection for ${JSON.stringify(bad)}`,
      );
    }
    assert.equal(store.list().length, 0);
  });
});

test('create accepts simple identifier class names', () => {
  withStore((store, dir) => {
    writeClass(dir, 'TaskList.ts', '');
    writeClass(dir, 'task_list-2.ts', '');
    store.create({ class: 'TaskList' });
    store.create({ class: 'task_list-2' });
  });
});

test('findClassFile never resolves outside the classes directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'objectify-test-'));
  try {
    const classes = join(dir, 'classes');
    mkdirSync(classes);
    writeFileSync(join(dir, 'evil.py'), '');
    writeFileSync(join(dir, 'evil.ts'), '');
    for (const bad of [...BAD_CLASS_NAMES, `../${'evil'}`]) {
      assert.throws(
        () => findClassFile(classes, bad),
        /invalid class name|cannot be empty/,
        `expected rejection for ${JSON.stringify(bad)}`,
      );
    }
    writeFileSync(join(classes, 'Good.py'), '');
    assert.equal(findClassFile(classes, 'Good').lang, 'py');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── list filters, input validation ─────────────────────────────────────────

test('list leaves out expired objects', () => {
  withStore((store) => {
    const keep = store.create({ expire: '1d' });
    store.create({ expire: '-1s' });
    assert.deepEqual(store.list().map((o) => o.shortId), [keep]);
    assert.equal(store.list({ expired: true }).length, 2);
  });
});

test('list since accepts relative durations and ISO dates', () => {
  withStore((store) => {
    store.create();
    assert.equal(store.list({ since: '1d' }).length, 1);
    assert.equal(store.list({ since: '3d' }).length, 1);
    assert.equal(store.list({ since: '2000-01-01' }).length, 1);
    assert.equal(store.list({ since: '2999-01-01T00:00:00Z' }).length, 0);
    assert.throws(() => store.list({ since: 'yesterday' }), /invalid date\/duration/);
  });
});

test('create rejects malformed expiry durations', () => {
  withStore((store) => {
    for (const bad of ['1.9d', '5abcs', 'd', ' 1d']) {
      assert.throws(() => store.create({ expire: bad }), /invalid expiry/, bad);
    }
  });
});

test('set(undefined) fails with a readable error', () => {
  withStore((store) => {
    const ref = store.use(store.create());
    assert.throws(() => ref.set(undefined), /state must be a JSON value/);
  });
});

test('create rejects a class with no file', () => {
  withStore((store) => {
    assert.throws(() => store.create({ class: 'Nope' }), /class 'Nope' not found/);
    assert.equal(store.list().length, 0);
  });
});

test('concurrent writers from separate processes all succeed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'objectify-test-'));
  const store = new Objectify({ dir });
  try {
    const id = store.create();
    const script = `
      import { Objectify } from ${JSON.stringify(new URL('./objectify.js', import.meta.url).href)};
      const ref = new Objectify({ dir: ${JSON.stringify(dir)} }).use(${JSON.stringify(id)});
      for (let i = 0; i < 100; i++) ref.set(i);
    `;
    const codes = await Promise.all(
      Array.from({ length: 8 }, () => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          stdio: ['ignore', 'ignore', 'inherit'],
        });
        return new Promise((resolve) => child.on('close', resolve));
      }),
    );
    assert.deepEqual(codes, Array(8).fill(0));
    assert.equal(store.use(id).log().length, 801);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── class execution and schema ─────────────────────────────────────────────

// A stand-in for a Pydantic model, so the tests need no third-party package.
const PY_CLASS = `from __future__ import annotations
from dataclasses import dataclass
from objectify import DoBase

@dataclass
class Unused:
    n: int = 0

class State:
    @classmethod
    def model_json_schema(cls, **_):
        return {'type': 'object', 'properties': {'n': {'type': 'integer'}}}

class Typed(DoBase[State]):
    async def put(self):
        await self.set({'n': 1})
        return 1
`;

const noPython = process.platform === 'win32' || !installed('python3');

test('Python classes do not run without allowUnsandboxedPython', { skip: noPython }, () => {
  withStore((store, dir) => {
    writeClass(dir, 'Typed.py', PY_CLASS);
    const ref = store.use(store.create({ class: 'Typed' }));
    assert.throws(() => ref.call('put'), /allowUnsandboxedPython/);
    assert.equal(ref.log().length, 1);
  });
});

test('with the opt-in, a Python class runs and its schema is enforced', { skip: noPython }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'objectify-test-'));
  const store = new Objectify({ dir, allowUnsandboxedPython: true });
  try {
    writeClass(dir, 'Typed.py', PY_CLASS);
    const ref = store.use(store.create({ class: 'Typed' }));
    assert.equal(ref.call('put'), 1);
    assert.deepEqual(ref.get(), { n: 1 });
    assert.throws(() => ref.set({ n: 'no' }), /schema validation failed/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a TypeScript class can import from 'objectify' and gets a schema", { skip: !installed('deno') }, () => {
  withStore((store, dir) => {
    writeClass(
      dir,
      'Num.ts',
      `import { DoBase } from 'objectify';
       interface State { n: number }
       export default class Num extends DoBase<State> {
         put = async ({ n }: State) => { await this.set({ n }); };
       }`,
    );
    const ref = store.use(store.create({ class: 'Num' }));
    ref.call('put', { n: 1 });
    assert.deepEqual(ref.get(), { n: 1 });
    assert.throws(() => ref.call('put', { n: 'no' }), /schema validation failed/);
    assert.throws(() => ref.set({ n: 'no' }), /schema validation failed/);
  });
});

test('Deno flags follow the sidecar the same way the CLI does', () => {
  const dir = mkdtempSync(join(tmpdir(), 'objectify-test-'));
  try {
    writeClass(
      dir,
      'P.json',
      JSON.stringify({ read: true, write: ['$OBJECTIFY_DIR/out'], sys: ['osRelease'], net: [] }),
    );
    const flags = buildDenoFlags(join(dir, 'classes'), 'P');
    assert.equal(flags[0], '--allow-read');
    assert.ok(flags.includes(`--allow-write=${dir}/out`), flags.join(' '));
    assert.ok(flags.includes('--allow-sys=osRelease'), flags.join(' '));
    assert.ok(!flags.some((f) => f.startsWith('--allow-net')), flags.join(' '));
    const cache = buildDenoFlags(join(dir, 'classes'), 'None')[0];
    assert.ok(process.platform === 'darwin' || !cache.includes('Library/Caches'), cache);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a path with a comma stays one path in the Deno flags', () => {
  const dir = mkdtempSync(join(tmpdir(), 'objectify-test,a,'));
  try {
    writeClass(dir, 'P.json', JSON.stringify({ read: ['/x,y', ',z'], write: ['/w,1'] }));
    writeClass(dir, 'Empty.json', JSON.stringify({ read: [] }));
    const classes = join(dir, 'classes');
    const flags = buildDenoFlags(classes, 'P');
    assert.ok(flags[0].startsWith(`--allow-read=${classes.replaceAll(',', ',,')},`), flags[0]);
    assert.ok(flags[0].endsWith(',/x,,y,./,,z'), flags[0]);
    assert.ok(flags.includes('--allow-write=/w,,1'), flags.join(' '));
    assert.ok(!buildDenoFlags(classes, 'Empty')[0].endsWith(','));
    // A Deno without support: the paths with a comma are left out, and nothing is allowed instead.
    const without = buildDenoFlags(classes, 'P', () => false).filter((f) => /read|write/.test(f));
    assert.ok(without.every((f) => f.startsWith('--allow-read=') && !f.includes(',')), without.join(' '));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a TypeScript class in a store with a comma in its path reads its own files only', { skip: !installed('deno') }, () => {
  const root = mkdtempSync(join(tmpdir(), 'objectify-test-'));
  const dir = join(root, 'a,b');
  writeClass(dir, 'data.txt', 'data');
  writeFileSync(join(root, 'a'), 'other');
  writeClass(
    dir,
    'Comma.ts',
    "const text = (p: string) => { try { return Deno.readTextFileSync(p); } catch { return 'no access'; } };\n" +
      "export default class Comma { check() { return [text(import.meta.dirname + '/data.txt'), text(import.meta.dirname + '/../../a')]; } }\n",
  );
  const store = new Objectify({ dir });
  try {
    // Deno 1.x and 2.9.6 to 2.9.10 can't take such a path; then the class runs without access to it.
    const own = spawnSync('deno', COMMA_PROBE).status === 0 ? 'data' : 'no access';
    assert.deepEqual(store.use(store.create({ class: 'Comma' })).call('check'), [own, 'no access']);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a Deno that starts with a doubled comma but allows other paths does not get one', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'objectify-test-'));
  const warn = t.mock.method(console, 'warn', () => {});
  // Runs the probe with these paths granted. Without a query in the probe it exits with 0, like Deno 1.x.
  const deno = (name: string, version: string, granted: string[]) => {
    const path = join(dir, name);
    writeFileSync(
      path,
      `#!${process.execPath}\nconst args = process.argv.slice(2);\n` +
        `if (args[0] === '--version') { console.log('deno ${version} (stable)'); process.exit(0); }\n` +
        `globalThis.Deno = { exit: process.exit, permissions: { querySync: ({ path }) => ` +
        `({ state: ${JSON.stringify(granted)}.includes(path) ? 'granted' : 'prompt' }) } };\n` +
        `(0, eval)(args.at(-1).slice('data:text/javascript,'.length));\n`,
      { mode: 0o755 },
    );
    return path;
  };
  try {
    assert.equal(escapesCommas(deno('good', '2.9.5', ['a,b']), '/x,y'), true);
    assert.equal(warn.mock.callCount(), 0);
    const old = deno('old', '1.46.3', ['a', 'b', '.']);
    assert.equal(escapesCommas(old, '/x,y'), false);
    assert.equal(escapesCommas(old, '/x,y'), false);
    assert.equal(escapesCommas(deno('folder', '9.0.0', ['a,b', '.']), '/x,y'), false);
    assert.equal(warn.mock.callCount(), 2, 'one warning for each Deno and path');
    assert.match(String(warn.mock.calls[0].arguments[0]), /Deno 1\.46\.3 .* \/x,y$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a TypeScript class runs from a store with a relative dir', { skip: !installed('deno') }, () => {
  withStore((_store, dir) => {
    writeClass(
      dir,
      'Rel.ts',
      "import { DoBase } from 'objectify';\nexport interface S { n: number }\nexport default class Rel extends DoBase<S> { two() { return 2; } }\n",
    );
    const cwd = process.cwd();
    process.chdir(dirname(dir));
    const store = new Objectify({ dir: basename(dir) });
    try {
      assert.equal(store.use(store.create({ class: 'Rel' })).call('two'), 2);
    } finally {
      store.close();
      process.chdir(cwd);
    }
  });
});

/** The characters that end or escape a string, or mean something in a URL. Windows paths add backslashes, but can't have a `"` or `?`. */
const ODD_NAME = process.platform === 'win32' ? "it's [1] {x} %41 #1 é" : 'it\'s [1] {x} *(a) "a" %41 #1 ?x é';

function withOddStore(fn: (store: Objectify, dir: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'objectify-test-'));
  const dir = join(root, ODD_NAME);
  mkdirSync(dir);
  const store = new Objectify({ dir, allowUnsandboxedPython: true });
  try {
    fn(store, dir);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('a TypeScript class runs and gets a schema when the path has quotes and other special characters', { skip: !installed('deno') }, () => {
  withOddStore((store, dir) => {
    writeClass(
      dir,
      'Odd.ts',
      "import { DoBase } from 'objectify';\nexport interface S { n: number }\nexport default class Odd extends DoBase<S> { two() { return 2; } }\n",
    );
    const ref = store.use(store.create({ class: 'Odd' }));
    assert.equal(ref.call('two'), 2);
    assert.throws(() => ref.set({ n: 'no' }), /schema validation failed/);
  });
});

test('a Python class runs and gets a schema when the path has quotes and other special characters', { skip: noPython }, () => {
  withOddStore((store, dir) => {
    writeClass(dir, 'Typed.py', PY_CLASS);
    const ref = store.use(store.create({ class: 'Typed' }));
    assert.equal(ref.call('put'), 1);
    assert.throws(() => ref.set({ n: 'no' }), /schema validation failed/);
  });
});
