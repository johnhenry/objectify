import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync, unlinkSync, readFileSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { ClassResult } from './types.js';

type ClassLang = 'ts' | 'py';

interface ClassFile {
  path: string;
  lang: ClassLang;
}

/**
 * Reject class names that could escape the classes directory (path traversal)
 * or otherwise aren't simple identifiers. Mirrors `validate_class_name` in the
 * Rust CLI: ASCII letters, digits, `_` and `-` only. Class names become
 * filenames joined onto `classesDir` and are interpolated into generated
 * runner source, so this is intentionally strict.
 */
export function validateClassName(className: string): void {
  if (className.length === 0) {
    throw new Error('class name cannot be empty');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(className)) {
    throw new Error(
      `invalid class name '${className}': class names may only contain letters, digits, '_', and '-' ` +
        `(no '/', '\\', '..', or other path characters)`,
    );
  }
}

export function findClassFile(
  classesDir: string,
  className: string,
): ClassFile {
  validateClassName(className);
  const ts = join(classesDir, `${className}.ts`);
  if (existsSync(ts)) return { path: ts, lang: 'ts' };

  const py = join(classesDir, `${className}.py`);
  if (existsSync(py)) return { path: py, lang: 'py' };

  throw new Error(
    `class '${className}' not found. Expected ${className}.ts or ${className}.py in ${classesDir}`,
  );
}

function tempFile(prefix: string, suffix: string): string {
  const name = `${prefix}${randomBytes(8).toString('hex')}${suffix}`;
  return join(tmpdir(), name);
}

// Paths go into the generated scripts as JSON strings, which are valid literals in
// TypeScript and Python. An import needs a URL: a path may hold "%", "#" or a drive letter.

function generateTsRunner(classPath: string): string {
  return `import UserClass from ${JSON.stringify(pathToFileURL(classPath).href)};

const input = JSON.parse(Deno.env.get('OBJECTIFY_INPUT') || 'null');
const currentState = JSON.parse(Deno.env.get('OBJECTIFY_STATE') || '{}');

let pendingState = currentState;
let stateChanged = false;

const instance = new UserClass();

(instance as any).get = async () => structuredClone(currentState);
(instance as any).set = async (next: unknown) => {
  pendingState = next;
  stateChanged = true;
};

const method = Deno.env.get('OBJECTIFY_METHOD')!;
const result = await (instance as any)[method](input);

const output = {
  result: result ?? null,
  stateChanged,
  state: stateChanged ? pendingState : null,
};

console.log(JSON.stringify(output));
`;
}

function generatePyRunner(classPath: string, className: string): string {
  return `import sys, asyncio, json, os, importlib.util, inspect, types, copy

try:
    import dataclasses as _dc
    _has_dc = True
except ImportError:
    _has_dc = False

# Inject fake 'objectify' module
class _DoBase:
    def __init__(self):
        self._get_fn = None
        self._set_fn = None

    async def get(self):
        return await self._get_fn()

    async def set(self, state):
        return await self._set_fn(state)

    def __class_getitem__(cls, _item):
        return cls

_objectify_mod = types.ModuleType('objectify')
_objectify_mod.DoBase = _DoBase
sys.modules['objectify'] = _objectify_mod

# Load user class
_spec = importlib.util.spec_from_file_location("_uc", ${JSON.stringify(classPath)})
_module = importlib.util.module_from_spec(_spec)
_module.__package__ = ""
sys.modules[_spec.name] = _module
_spec.loader.exec_module(_module)
UserClass = getattr(_module, "${className}", None)
if UserClass is None:
    for _name, _obj in inspect.getmembers(_module, inspect.isclass):
        if _name != '_DoBase' and issubclass(_obj, _DoBase) and _obj is not _DoBase:
            UserClass = _obj
            break
if UserClass is None:
    print(json.dumps({"error": "class '${className}' not found in file"}), file=sys.stderr)
    sys.exit(1)

_current_state = json.loads(os.environ.get('OBJECTIFY_STATE', '{}'))
_method_name = os.environ.get('OBJECTIFY_METHOD', '')
_input = json.loads(os.environ.get('OBJECTIFY_INPUT', 'null'))

_pending_state = copy.deepcopy(_current_state)
_state_changed = False

_instance = UserClass()

async def _get_fn():
    return copy.deepcopy(_current_state)

async def _set_fn(state):
    global _pending_state, _state_changed
    if hasattr(state, 'model_dump'):
        _pending_state = state.model_dump()
    elif _has_dc and _dc.is_dataclass(state) and not isinstance(state, type):
        _pending_state = _dc.asdict(state)
    elif isinstance(state, dict):
        _pending_state = state
    else:
        _pending_state = state
    _state_changed = True

_instance._get_fn = _get_fn
_instance._set_fn = _set_fn

_method = getattr(_instance, _method_name, None)
if _method is None:
    print(json.dumps({"error": f"method '{_method_name}' not found on {UserClass.__name__}"}), file=sys.stderr)
    sys.exit(1)

def _serialize_result(val):
    if val is None:
        return None
    if hasattr(val, 'model_dump'):
        return val.model_dump()
    if _has_dc and _dc.is_dataclass(val) and not isinstance(val, type):
        return _dc.asdict(val)
    if isinstance(val, (list, tuple)):
        return [_serialize_result(v) for v in val]
    return val

if isinstance(_input, dict):
    if inspect.iscoroutinefunction(_method):
        _result = asyncio.run(_method(**_input))
    else:
        _result = _method(**_input)
elif _input is not None:
    if inspect.iscoroutinefunction(_method):
        _result = asyncio.run(_method(_input))
    else:
        _result = _method(_input)
else:
    if inspect.iscoroutinefunction(_method):
        _result = asyncio.run(_method())
    else:
        _result = _method()

print(json.dumps({
    'result':       _serialize_result(_result),
    'stateChanged': _state_changed,
    'state':        _pending_state if _state_changed else None,
}))
`;
}

/** The path of a program on PATH, or null. Windows has `where`, which lists every match. */
function findOnPath(name: string): string | null {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  try {
    const found = execFileSync(finder, [name], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
    return found.split('\n')[0].trim() || null;
  } catch {
    return null;
  }
}

function findDeno(): string {
  const deno = findOnPath('deno');
  if (!deno) throw new Error('class execution requires Deno. Install from https://deno.land');
  return deno;
}

function findPython(): string {
  const python = findOnPath('python3') ?? findOnPath('python');
  if (!python) throw new Error('class execution requires Python 3');
  return python;
}

// Flag, permission and schema logic below mirrors src/main.rs; keep them in step.

const BASE_ENV = 'OBJECTIFY_INPUT,OBJECTIFY_STATE,OBJECTIFY_METHOD';

/** The module a TypeScript class gets from `import { DoBase } from 'objectify'`. */
const DOBASE_TS = `export class DoBase<T = unknown> {
  get(): Promise<T> { return Promise.resolve({} as T); }
  set(_state: T): Promise<void> { return Promise.resolve(); }
}
`;

function importMapFlag(): string {
  const dataUrl = (mime: string, body: string) =>
    `data:${mime},${encodeURIComponent(body)}`;
  const map = { imports: { objectify: dataUrl('application/typescript', DOBASE_TS) } };
  return `--import-map=${dataUrl('application/json', JSON.stringify(map))}`;
}

/** The platform cache directory, plus `deno`. */
function denoCacheDir(): string {
  const home = homedir();
  if (process.platform === 'darwin') return join(home, 'Library', 'Caches', 'deno');
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'deno');
  }
  const xdg = process.env.XDG_CACHE_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, '.cache'), 'deno');
}

/** Asks Deno what `--allow-read=a,,b` allows. Exit code 0: the path `a,b`, and neither `a` nor the current folder. */
export const COMMA_PROBE = [
  'run',
  '--no-config',
  '--allow-read=a,,b',
  "data:text/javascript,const q=(path)=>Deno.permissions.querySync({name:'read',path}).state==='granted';" +
    "Deno.exit(q('a,b')&&!q('a')&&!q('.')?0:1)",
];

const commaSupport = new Map<string, boolean>();
const leftOut = new Set<string>();

/**
 * Whether this Deno reads `,,` in a permission flag as a comma. 2.9.6 to 2.9.10
 * refuse it (denoland/deno#37114). 1.x reads an empty path between the two
 * commas, which allows the current folder. Without support, a warning names `path`.
 */
export function escapesCommas(deno: string, path: string): boolean {
  let supported = commaSupport.get(deno);
  if (supported === undefined) {
    supported = spawnSync(deno, COMMA_PROBE, { stdio: 'ignore' }).status === 0;
    commaSupport.set(deno, supported);
  }
  const key = `${deno}\0${path}`;
  if (!supported && !leftOut.has(key)) {
    leftOut.add(key);
    const version = spawnSync(deno, ['--version'], { encoding: 'utf-8' }).stdout?.match(/^deno (\S+)/)?.[1];
    console.warn(
      `objectify: Deno ${version ?? '(unknown version)'} can't take a path with a comma in its permissions, ` +
        `so the class runs without access to ${path}`,
    );
  }
  return supported;
}

/**
 * `--allow-<name>=` for a list of paths, or nothing for an empty list. A comma
 * separates two paths there, so one in a path is doubled. If Deno does not
 * support that, the path is left out: split in two it would allow other paths.
 */
function pathFlag(name: string, paths: string[], canEscape: (path: string) => boolean): string[] {
  const allowed = paths.filter((path) => !path.includes(',') || canEscape(path));
  if (allowed.length === 0) return [];
  // A leading comma would run into the separator before it.
  return [`--allow-${name}=${allowed.map((path) => path.replace(/^,/, './,').replaceAll(',', ',,')).join(',')}`];
}

export function buildDenoFlags(
  classesDir: string,
  className: string,
  canEscape: (path: string) => boolean = () => true,
): string[] {
  const readBase = [classesDir, denoCacheDir()];
  let read = pathFlag('read', readBase, canEscape);
  let env = `--allow-env=${BASE_ENV}`;
  const extra: string[] = [];

  let perms: Record<string, unknown> = {};
  const sidecar = join(classesDir, `${className}.json`);
  if (existsSync(sidecar)) {
    try {
      perms = JSON.parse(readFileSync(sidecar, 'utf-8')) ?? {};
    } catch {
      // ignore invalid sidecar
    }
  }

  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  const expand = (value: unknown): string[] =>
    strings(value).map((path) =>
      path
        .replaceAll('$HOME', () => homedir())
        .replaceAll('$CWD', () => process.cwd())
        .replaceAll('$OBJECTIFY_DIR', () => dirname(classesDir))
        .replaceAll('$TMPDIR', () => tmpdir()),
    );
  const grant = (name: string, values: string[]) => {
    if (perms[name] === true) extra.push(`--allow-${name}`);
    else if (values.length > 0) extra.push(`--allow-${name}=${values.join(',')}`);
  };

  grant('net', strings(perms.net));
  if (perms.read === true) read = ['--allow-read'];
  else if (Array.isArray(perms.read)) read = pathFlag('read', [...readBase, ...expand(perms.read)], canEscape);
  if (perms.write === true) extra.push('--allow-write');
  else extra.push(...pathFlag('write', expand(perms.write), canEscape));
  if (perms.env === true) env = '--allow-env';
  else if (Array.isArray(perms.env)) env = `--allow-env=${[BASE_ENV, ...strings(perms.env)].join(',')}`;
  grant('run', strings(perms.run));
  if (strings(perms.sys).length > 0) extra.push(`--allow-sys=${strings(perms.sys).join(',')}`);

  return [...read, env, ...extra];
}

function tsSchemaExtractor(classPath: string): string {
  return `const path = ${JSON.stringify(classPath)};
try {
  const source = (await Deno.readTextFile(path)).replace(/\\/\\*[\\s\\S]*?\\*\\/|\\/\\/.*$/gm, "");
  const base = source.match(/\\bextends\\s+DoBase\\s*<\\s*/);
  const rest = base ? source.slice(base.index! + base[0].length) : "";
  const name = rest.match(/^([A-Za-z_$][\\w$]*)\\s*>/)?.[1];
  if (!base || name === "unknown" || name === "any") {
    console.log("null");
  } else if (!name) {
    throw new Error("the DoBase<T> state type must be a named interface or type alias");
  } else {
    const { createGenerator } = await import("npm:ts-json-schema-generator@2.4.0");
    const generator = createGenerator({
      // A glob pattern: brackets make its special characters literal.
      path: path.replace(/[*?[(]/g, "[$&]"),
      expose: "all",
      topRef: false,
      jsDoc: "extended",
      skipTypeCheck: true,
    });
    console.log(JSON.stringify(generator.createSchema(name)));
  }
} catch (e) {
  console.error(String((e as Error).message).split("\\n")[0]);
  Deno.exit(1);
}
`;
}

function pySchemaExtractor(classPath: string, className: string): string {
  return `import sys, json, types, typing, importlib.util

_T = typing.TypeVar('_T')

# Generic, so that the class's __orig_bases__ records the state type.
class _DoBase(typing.Generic[_T]):
    pass

_mod = types.ModuleType('objectify')
_mod.DoBase = _DoBase
sys.modules['objectify'] = _mod

_spec = importlib.util.spec_from_file_location("_uc", ${JSON.stringify(classPath)})
_module = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _module
_spec.loader.exec_module(_module)

UserClass = getattr(_module, "${className}", None)
_state_type = None
for base in getattr(UserClass, '__orig_bases__', []):
    args = getattr(base, '__args__', ())
    if args:
        _state_type = args[0]
        break

if _state_type is None:
    print("null"); sys.exit(0)

# by_alias=False: stored state uses field names, not aliases.
if hasattr(_state_type, 'model_json_schema'):   # pydantic v2
    print(json.dumps(_state_type.model_json_schema(by_alias=False)))
    sys.exit(0)

if hasattr(_state_type, 'schema'):              # pydantic v1
    print(json.dumps(_state_type.schema(by_alias=False)))
    sys.exit(0)

try:                                            # dataclass, via pydantic
    import dataclasses
    from pydantic import TypeAdapter
    if dataclasses.is_dataclass(_state_type):
        print(json.dumps(TypeAdapter(_state_type).json_schema()))
        sys.exit(0)
except Exception:
    pass

print("null")
`;
}

function lastLine(text: string | undefined): string {
  return (text ?? '').split('\n').map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
}

/**
 * Best-effort: the JSON Schema of the class's state type, or null when there is
 * no state type, the runtime is missing, or (with a warning) extraction fails.
 * A Python class is executed to read its type, so it needs the opt-in.
 */
export function extractSchema(
  classFile: ClassFile,
  className: string,
  allowUnsandboxedPython: boolean,
): string | null {
  const isTs = classFile.lang === 'ts';
  if (!isTs && !allowUnsandboxedPython) return null;

  let runtime: string;
  try {
    runtime = isTs ? findDeno() : findPython();
  } catch {
    return null;
  }

  const tmpPath = tempFile('objectify-extractor-', isTs ? '.ts' : '.py');
  writeFileSync(
    tmpPath,
    isTs ? tsSchemaExtractor(classFile.path) : pySchemaExtractor(classFile.path, className),
  );
  const args = isTs
    ? [
        'run',
        ...pathFlag('read', [dirname(classFile.path), tmpdir(), denoCacheDir()], (path) => escapesCommas(runtime, path)),
        '--allow-env',
        '--allow-net',
        tmpPath,
      ]
    : [tmpPath];

  try {
    const line = lastLine(
      execFileSync(runtime, args, {
        encoding: 'utf-8',
        env: { ...process.env, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    return line === '' || line === 'null' ? null : JSON.stringify(JSON.parse(line));
  } catch (error) {
    const { stderr, message } = error as { stderr?: string; message: string };
    console.warn(
      `no schema stored for class '${className}', so its state will not be validated: ` +
        (lastLine(stderr) || message),
    );
    return null;
  } finally {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

export function runClassMethod(opts: {
  classesDir: string;
  className: string;
  method: string;
  state: unknown;
  input?: unknown;
  allowUnsandboxedPython?: boolean;
}): ClassResult {
  const { classesDir, className, method, state, input } = opts;
  const classFile = findClassFile(classesDir, className);
  if (classFile.lang === 'py' && !opts.allowUnsandboxedPython) {
    throw new Error(
      `class '${className}' is a Python class. Python classes run as a plain subprocess with ` +
        `NO sandboxing (full filesystem/network/process access), unlike TypeScript classes, ` +
        `which run under Deno's permission model. Pass { allowUnsandboxedPython: true } to ` +
        `new Objectify() to acknowledge this and proceed.`,
    );
  }

  const stateJson = JSON.stringify(state ?? {});
  const inputJson = JSON.stringify(input ?? null);

  const env = {
    ...process.env,
    OBJECTIFY_STATE: stateJson,
    OBJECTIFY_METHOD: method,
    OBJECTIFY_INPUT: inputJson,
  };

  let tmpPath: string;
  let result: string;

  if (classFile.lang === 'ts') {
    const deno = findDeno();
    const script = generateTsRunner(classFile.path);
    tmpPath = tempFile('objectify-runner-', '.ts');
    writeFileSync(tmpPath, script);

    try {
      const flags = buildDenoFlags(classesDir, className, (path) => escapesCommas(deno, path));
      result = execFileSync(deno, ['run', ...flags, importMapFlag(), tmpPath], {
        encoding: 'utf-8',
        env,
      });
    } finally {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  } else {
    const python = findPython();
    const script = generatePyRunner(classFile.path, className);
    tmpPath = tempFile('objectify-runner-', '.py');
    writeFileSync(tmpPath, script);

    try {
      result = execFileSync(python, [tmpPath], {
        encoding: 'utf-8',
        env,
      });
    } finally {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }

  return JSON.parse(result.trim()) as ClassResult;
}
