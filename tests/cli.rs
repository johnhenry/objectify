//! Black-box tests: drive the built `objectify` binary against a temp store.
//! Tests that need Deno or Python skip when the runtime is not installed.

use serde_json::{json, Value};
use std::path::Path;
use std::process::{Command, Output};
use tempfile::TempDir;

fn run(dir: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_objectify"))
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap()
}

fn ok(dir: &Path, args: &[&str]) -> Value {
    let out = run(dir, args);
    assert!(out.status.success(), "{:?}: {}", args, String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap()
}

/// Assert a clean failure (exit 1 with a JSON error, not a panic) and return the message.
fn err(dir: &Path, args: &[&str]) -> String {
    let out = run(dir, args);
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    assert_eq!(out.status.code(), Some(1), "{:?}: {}", args, stderr);
    let v: Value = serde_json::from_str(stderr.lines().last().unwrap()).unwrap();
    v["error"].as_str().unwrap().to_string()
}

fn store() -> TempDir {
    let dir = TempDir::new().unwrap();
    ok(dir.path(), &["init"]);
    dir
}

/// A store below a directory whose name has the characters that end or escape a string,
/// or mean something in a URL. Windows paths add backslashes, but can't have a `"` or `?`.
fn odd_store() -> (TempDir, std::path::PathBuf) {
    let root = TempDir::new().unwrap();
    let name = if cfg!(windows) { "it's [1] {x} %41 #1 é" } else { "it's [1] {x} *(a) \"a\" %41 #1 ?x é" };
    let dir = root.path().join(name);
    std::fs::create_dir(&dir).unwrap();
    ok(&dir, &["init"]);
    (root, dir)
}

fn class(dir: &Path, file: &str, source: &str) {
    std::fs::write(dir.join(".objectify/classes").join(file), source).unwrap();
}

fn create(dir: &Path, args: &[&str]) -> String {
    let mut all = vec!["create"];
    all.extend_from_slice(args);
    ok(dir, &all).as_str().unwrap().to_string()
}

fn has(bin: &str) -> bool {
    Command::new(bin).arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
}

#[test]
fn version_flag() {
    let dir = TempDir::new().unwrap();
    let out = run(dir.path(), &["--version"]);
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains(env!("CARGO_PKG_VERSION")));
}

#[test]
fn non_ascii_durations_are_errors_not_panics() {
    let dir = store();
    assert!(err(dir.path(), &["create", "--expire=é"]).contains("invalid expiry"));
    assert!(err(dir.path(), &["create", "--expire=5é"]).contains("invalid expiry"));
    assert!(err(dir.path(), &["list", "--since=é"]).contains("invalid date/duration"));
}

#[test]
fn get_at_accepts_both_forms_and_rejects_bad_versions() {
    let dir = store();
    let id = create(dir.path(), &[]);
    ok(dir.path(), &["use", &id, "set", "1"]);
    ok(dir.path(), &["use", &id, "set", "2"]);
    assert_eq!(ok(dir.path(), &["use", &id, "get", "--at=2"]), json!(1));
    assert_eq!(ok(dir.path(), &["use", &id, "get", "--at", "2"]), json!(1));
    assert!(err(dir.path(), &["use", &id, "get", "--at=abc"]).contains("invalid version"));
    assert!(err(dir.path(), &["use", &id, "get", "--at"]).contains("--at"));
}

#[test]
fn create_rejects_a_class_with_no_file() {
    let dir = store();
    assert!(err(dir.path(), &["create", "--class=Nope"]).contains("class 'Nope' not found"));
    assert_eq!(ok(dir.path(), &["list"]), json!([]));
}

#[test]
fn concurrent_writes_all_succeed() {
    let dir = store();
    let id = create(dir.path(), &[]);
    for _round in 0..4 {
        let children: Vec<_> = (0..30)
            .map(|_| {
                Command::new(env!("CARGO_BIN_EXE_objectify"))
                    .args(["use", &id, "set", "1"])
                    .current_dir(dir.path())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                    .unwrap()
            })
            .collect();
        for child in children {
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        }
    }
    assert_eq!(ok(dir.path(), &["inspect", &id])["versions"], json!(121));
}

// Python class execution on Windows is not covered here.
#[cfg(unix)]
mod python {
    use super::*;

    const FLAG: &str = "--allow-unsandboxed-python";

    #[test]
    fn state_type_schema_is_stored_and_enforced() {
        if !has("python3") {
            return;
        }
        let dir = store();
        // A stand-in for a Pydantic model, so the test needs no third-party package.
        class(
            dir.path(),
            "Typed.py",
            "from objectify import DoBase\n\
             class State:\n    @classmethod\n    def model_json_schema(cls, **_):\n        \
             return {'type': 'object', 'properties': {'n': {'type': 'integer'}}}\n\
             class Typed(DoBase[State]):\n    pass\n",
        );
        let id = create(dir.path(), &["--class=Typed", FLAG]);
        ok(dir.path(), &["use", &id, "set", r#"{"n":1}"#]);
        assert!(err(dir.path(), &["use", &id, "set", r#"{"n":"no"}"#]).contains("schema validation"));
    }

    #[test]
    fn a_class_runs_when_the_path_has_special_characters() {
        if !has("python3") {
            return;
        }
        let (_root, dir) = odd_store();
        class(
            &dir,
            "Typed.py",
            "from objectify import DoBase\n\
             class State:\n    @classmethod\n    def model_json_schema(cls, **_):\n        \
             return {'type': 'object', 'properties': {'n': {'type': 'integer'}}}\n\
             class Typed(DoBase[State]):\n    async def two(self):\n        return 2\n",
        );
        let id = create(&dir, &["--class=Typed", FLAG]);
        assert_eq!(ok(&dir, &["use", &id, FLAG, "two"]), json!(2));
        assert!(err(&dir, &["use", &id, "set", r#"{"n":"no"}"#]).contains("schema validation"));
        assert_eq!(ok(&dir, &["classes", "Typed"])["methods"][0]["name"], json!("two"));
    }

    #[test]
    fn dataclass_with_postponed_annotations_runs() {
        if !has("python3") {
            return;
        }
        let dir = store();
        class(
            dir.path(),
            "Counter.py",
            "from __future__ import annotations\n\
             from dataclasses import dataclass\n\
             from objectify import DoBase\n\
             @dataclass\nclass State:\n    value: int = 0\n\
             class Counter(DoBase[State]):\n    async def increment(self):\n        \
             await self.set(State(value=1))\n        return 1\n",
        );
        let id = create(dir.path(), &["--class=Counter", FLAG]);
        assert_eq!(ok(dir.path(), &["use", &id, FLAG, "increment"]), json!(1));
        ok(dir.path(), &["classes", "Counter"]);
    }
}

mod typescript {
    use super::*;

    const CLASS: &str = "import { DoBase } from 'objectify';\n\
        interface State { n: number }\n\
        export default class Num extends DoBase<State> {\n  \
          put = async ({ n }: { n: unknown }) => { await this.set({ n } as State); };\n}\n";

    #[test]
    fn objectify_import_resolves_and_schema_is_enforced() {
        if !has("deno") {
            return;
        }
        let dir = store();
        class(dir.path(), "Num.ts", CLASS);
        let id = create(dir.path(), &["--class=Num"]);
        ok(dir.path(), &["use", &id, "put", "-p:n", "1"]);
        assert_eq!(ok(dir.path(), &["use", &id, "get"]), json!({ "n": 1 }));
        assert_eq!(ok(dir.path(), &["classes", "Num"])["methods"][0]["name"], json!("put"));
        assert!(err(dir.path(), &["use", &id, "put", "-p:n", "no"]).contains("schema validation"));
        assert!(err(dir.path(), &["use", &id, "set", r#"{"n":"no"}"#]).contains("schema validation"));
    }

    #[test]
    fn a_class_runs_when_the_path_has_special_characters() {
        if !has("deno") {
            return;
        }
        let (_root, dir) = odd_store();
        class(&dir, "Num.ts", CLASS);
        let id = create(&dir, &["--class=Num"]);
        ok(&dir, &["use", &id, "put", "-p:n", "1"]);
        assert_eq!(ok(&dir, &["use", &id, "get"]), json!({ "n": 1 }));
        assert!(err(&dir, &["use", &id, "set", r#"{"n":"no"}"#]).contains("schema validation"));
        assert_eq!(ok(&dir, &["classes", "Num"])["methods"][0]["name"], json!("put"));
    }

    #[test]
    fn a_path_with_a_comma_is_not_read_as_two() {
        if !has("deno") {
            return;
        }
        let root = TempDir::new().unwrap();
        let dir = root.path().join("a,b");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(root.path().join("a"), "other").unwrap();
        ok(&dir, &["init"]);
        class(&dir, "data.txt", "data");
        class(
            &dir,
            "Comma.ts",
            "const text = (path: string) => { try { return Deno.readTextFileSync(path); } catch { return 'no access'; } };\n\
             export default class Comma {\n  check = async () => \n    \
             [text(import.meta.dirname + '/data.txt'), text(import.meta.dirname + '/../../../a')];\n}\n",
        );
        let id = create(&dir, &["--class=Comma"]);
        // Deno 1.x and 2.9.6 to 2.9.10 can't take such a path; then the class runs without access to it.
        let supported = Command::new("deno")
            .args([
                "run",
                "--no-config",
                "--allow-read=a,,b",
                "data:text/javascript,const q=(path)=>Deno.permissions.querySync({name:'read',path}).state==='granted';\
                 Deno.exit(q('a,b')&&!q('a')&&!q('.')?0:1)",
            ])
            .output()
            .unwrap()
            .status
            .success();
        let own = if supported { "data" } else { "no access" };
        assert_eq!(ok(&dir, &["use", &id, "check"]), json!([own, "no access"]));
        assert_eq!(ok(&dir, &["classes", "Comma"])["methods"][0]["name"], json!("check"));
    }

    /// Deno 1.x starts with `--allow-read=a,,b`, but allows the current folder then.
    #[cfg(unix)]
    #[test]
    fn a_deno_that_allows_other_paths_gets_no_path_with_a_comma() {
        use std::os::unix::fs::PermissionsExt;
        let root = TempDir::new().unwrap();
        let dir = root.path().join("a,b");
        std::fs::create_dir(&dir).unwrap();
        ok(&dir, &["init"]);
        class(&dir, "Comma.ts", "export default class Comma { check() { return 1; } }\n");
        class(&dir, "Comma.json", r#"{ "write": ["/x,y", "/z"] }"#);

        let bin = root.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let deno = bin.join("deno");
        // Fails a probe that asks for permissions, and nothing else.
        std::fs::write(
            &deno,
            "#!/bin/sh\n\
             [ \"$1\" = --version ] && echo 'deno 1.46.3 (release)' && exit 0\n\
             case \"$*\" in *querySync*) exit 1 ;; esac\n\
             echo \"$*\" >> \"$(dirname \"$0\")/log\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&deno, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        let objectify = |args: &[&str]| {
            Command::new(env!("CARGO_BIN_EXE_objectify"))
                .args(args)
                .current_dir(&dir)
                .env("PATH", &path)
                .output()
                .unwrap()
        };
        let id: String = serde_json::from_slice(&objectify(&["create", "--class=Comma"]).stdout).unwrap();
        let out = objectify(&["use", &id, "check"]);

        let log = std::fs::read_to_string(bin.join("log")).unwrap();
        assert!(log.contains("--allow-write=/z ") && !log.contains(",,"), "{}", log);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(stderr.contains("Deno 1.46.3") && stderr.contains("/x,y"), "{}", stderr);
    }

    #[test]
    fn declaring_env_keeps_other_permissions() {
        if !has("deno") {
            return;
        }
        let dir = store();
        class(
            dir.path(),
            "Perm.ts",
            "export default class Perm {\n  check = async () => ({\n    \
             net: (await Deno.permissions.query({ name: 'net' })).state,\n    \
             write: (await Deno.permissions.query({ name: 'write' })).state,\n  });\n}\n",
        );
        class(dir.path(), "Perm.json", r#"{"net": true, "write": true, "env": ["HOME"]}"#);
        let id = create(dir.path(), &["--class=Perm"]);
        assert_eq!(
            ok(dir.path(), &["use", &id, "check"]),
            json!({ "net": "granted", "write": "granted" })
        );
    }
}

#[test]
fn init_does_not_map_objectify_to_an_unrelated_package() {
    let dir = store();
    let config = std::fs::read_to_string(dir.path().join(".objectify/deno.json")).unwrap();
    assert!(!config.contains("npm:objectify"), "{}", config);
}
