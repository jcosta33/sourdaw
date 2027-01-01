//! Installing the dylib `cargo test` just built as a `.clap` file and a
//! `.vst3` bundle, shared by every test binary that loads it through the real
//! wrappers.

#![allow(
    dead_code,
    reason = "each test binary compiles this module and uses its own part of it"
)]
#![allow(clippy::expect_used, reason = "tests assert by unwrapping")]

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime};

use daw_plugin_host::clap_wrapper::ClapError;
use daw_plugin_host::vst3_wrapper::format_class_id;
use daw_plugin_host::{ClapWrapper, ProcessMode, Vst3Wrapper};
use sourdaw_harness_fx::VST3_CLASS_ID;
use vst3::Steinberg::TUID;

pub const SAMPLE_RATE: f64 = 48_000.0;

static CDYLIB_PATH: OnceLock<PathBuf> = OnceLock::new();

/// The private snapshot of the built cdylib this process tests against,
/// cached once per test process. Concurrent inner `cargo build` runs refresh
/// Cargo's top-level cdylib link non-atomically, so tests copy the resolved
/// artifact into their own immutable temp snapshot instead of reading or
/// loading Cargo's shared link after other processes may replace it.
fn built_cdylib_path() -> &'static Path {
    CDYLIB_PATH.get_or_init(discover_built_cdylib).as_path()
}

/// Resolves the built cdylib through Cargo's JSON artifact stream and copies
/// it once into a private per-process temp snapshot. Relocate Cargo's target
/// dir with the `CARGO_TARGET_DIR` environment variable (inherited by the inner
/// build); Cargo does not propagate an outer `--target-dir` CLI flag to test
/// processes.
fn discover_built_cdylib() -> PathBuf {
    let cargo = env::var_os("CARGO").unwrap_or_else(|| OsString::from(env!("CARGO")));
    let manifest_path = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml"))
        .expect("the harness-fx manifest path should resolve");

    let mut command = Command::new(cargo);
    command.args(["build", "--lib", "--manifest-path"]);
    command.arg(&manifest_path);
    command.args([
        "--locked",
        "--offline",
        "--message-format=json-render-diagnostics",
    ]);
    if !cfg!(debug_assertions) {
        command.arg("--release");
    }

    let output = command
        .output()
        .expect("cargo build should execute to locate the harness-fx cdylib");
    assert!(
        output.status.success(),
        "cargo build failed with status {}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );

    let stdout = String::from_utf8(output.stdout)
        .expect("cargo --message-format=json-render-diagnostics stdout should be valid UTF-8");
    let cargo_artifact_path =
        parse_cdylib_artifact_from_cargo_json(&stdout, &manifest_path, cdylib_file_name())
            .expect("could not resolve the built harness-fx cdylib from cargo JSON");
    snapshot_cdylib(&cargo_artifact_path)
}

fn snapshot_cdylib(cargo_artifact_path: &Path) -> PathBuf {
    let unique_nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .expect("the system clock should be after the unix epoch")
        .as_nanos();
    let dir = env::temp_dir().join(format!(
        "sourdaw-harness-fx-snapshot-{}-{unique_nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("the snapshot directory should be created");
    let snapshot_path = dir.join(cdylib_file_name());

    let start = Instant::now();
    let deadline = Duration::from_secs(10);
    let copy_result: Result<(), String> = loop {
        match fs::copy(cargo_artifact_path, &snapshot_path) {
            Ok(_) => break Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if start.elapsed() >= deadline {
                    break Err(format!(
                        "timed out after {deadline:?} copying cdylib snapshot from {cargo_artifact_path:?} to {snapshot_path:?}: {error}"
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                break Err(format!(
                    "failed to copy cdylib snapshot from {cargo_artifact_path:?} to {snapshot_path:?}: {error}"
                ));
            }
        }
    };
    copy_result.expect("the cdylib snapshot copy should succeed");

    let length = fs::metadata(&snapshot_path)
        .expect("the snapshot metadata should resolve")
        .len();
    assert!(
        length > 0,
        "the snapshot cdylib must not be empty: {snapshot_path:?}"
    );
    snapshot_path
}

fn parse_cdylib_artifact_from_cargo_json(
    stdout: &str,
    expected_manifest_path: &Path,
    expected_file_name: &str,
) -> Result<PathBuf, String> {
    let mut build_succeeded: Option<bool> = None;
    let mut matches: Vec<PathBuf> = Vec::new();

    for (index, line) in stdout.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let value: serde_json::Value = serde_json::from_str(trimmed)
            .map_err(|error| format!("line {} is not valid JSON: {error}", index + 1))?;
        let Some(fields) = value.as_object() else {
            return Err(format!("line {} is not a JSON object", index + 1));
        };

        let Some(reason) = fields.get("reason").and_then(serde_json::Value::as_str) else {
            continue;
        };

        if reason == "build-finished" {
            let Some(success) = fields.get("success").and_then(serde_json::Value::as_bool) else {
                return Err(format!(
                    "line {} build-finished message is missing boolean 'success'",
                    index + 1
                ));
            };
            build_succeeded = Some(success);
            continue;
        }

        if reason != "compiler-artifact" {
            continue;
        }

        let Some(manifest_path) = fields
            .get("manifest_path")
            .and_then(serde_json::Value::as_str)
        else {
            continue;
        };
        if !manifest_paths_match(Path::new(manifest_path), expected_manifest_path) {
            continue;
        }

        let Some(profile) = fields.get("profile").and_then(serde_json::Value::as_object) else {
            continue;
        };
        if profile.get("test").and_then(serde_json::Value::as_bool) != Some(false) {
            continue;
        }

        let Some(target) = fields.get("target").and_then(serde_json::Value::as_object) else {
            continue;
        };
        if !json_array_contains_str(target.get("crate_types"), "cdylib")
            || !json_array_contains_str(target.get("kind"), "cdylib")
        {
            continue;
        }

        let Some(filenames) = fields
            .get("filenames")
            .and_then(serde_json::Value::as_array)
        else {
            continue;
        };
        for filename in filenames {
            if let Some(path) = filename.as_str() {
                if file_name_any_separator(path) == Some(expected_file_name) {
                    matches.push(PathBuf::from(path));
                }
            }
        }
    }

    match build_succeeded {
        Some(true) => {}
        Some(false) => {
            return Err("cargo reported build-finished with success=false".to_owned());
        }
        None => {
            return Err("cargo JSON output did not include a build-finished message".to_owned());
        }
    }

    match matches.len() {
        1 => Ok(matches.remove(0)),
        0 => Err(format!(
            "expected one cdylib artifact named '{expected_file_name}' for {expected_manifest_path:?}, found none"
        )),
        count => Err(format!(
            "expected one cdylib artifact named '{expected_file_name}' for {expected_manifest_path:?}, found {count}: {matches:?}"
        )),
    }
}

fn manifest_paths_match(actual: &Path, expected: &Path) -> bool {
    match (
        std::fs::canonicalize(actual),
        std::fs::canonicalize(expected),
    ) {
        (Ok(actual_canonical), Ok(expected_canonical)) => actual_canonical == expected_canonical,
        _ => actual == expected,
    }
}

fn json_array_contains_str(value: Option<&serde_json::Value>, expected: &str) -> bool {
    value
        .and_then(serde_json::Value::as_array)
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(expected)))
}

fn file_name_any_separator(path: &str) -> Option<&str> {
    let file_name = path.rsplit(['/', '\\']).next()?;
    if file_name.is_empty() {
        None
    } else {
        Some(file_name)
    }
}
fn cdylib_file_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "libsourdaw_harness_fx.dylib"
    } else if cfg!(target_os = "windows") {
        "sourdaw_harness_fx.dll"
    } else {
        "libsourdaw_harness_fx.so"
    }
}

/// A fresh temp directory holding the dylib as a `.clap` file and as a `.vst3`
/// bundle, torn down on drop.
pub struct InstalledPlugin {
    root: PathBuf,
    pub clap_path: PathBuf,
    pub vst3_bundle: PathBuf,
}

impl InstalledPlugin {
    pub fn create(test_name: &str) -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("the system clock should be after the unix epoch")
            .as_nanos();
        let root = fs::canonicalize(env::temp_dir())
            .expect("the temp directory should resolve")
            .join(format!(
                "sourdaw-harness-fx-{test_name}-{}-{unique}",
                std::process::id()
            ));
        fs::create_dir_all(&root).expect("the temp root should be created");

        let source = built_cdylib_path();
        assert!(source.exists(), "the cdylib must be built: {source:?}");

        let clap_path = root.join("HarnessFx.clap");
        fs::copy(source, &clap_path).expect("the cdylib should copy into the .clap path");

        let vst3_bundle = root.join("HarnessFx.vst3");
        install_vst3_module(source, &vst3_bundle);

        Self {
            root,
            clap_path,
            vst3_bundle,
        }
    }

    pub fn clap(&self, plugin_id: &str, mode: ProcessMode) -> Result<ClapWrapper, ClapError> {
        let path = self.clap_path.to_str().expect("the path should be utf8");
        ClapWrapper::new_with_mode(path, plugin_id, SAMPLE_RATE, mode)
    }

    pub fn vst3(&self, mode: ProcessMode) -> Vst3Wrapper {
        self.vst3_class(&VST3_CLASS_ID, mode)
    }

    /// One class of the bundle, loaded and activated in `mode`.
    pub fn vst3_class(&self, class_id: &TUID, mode: ProcessMode) -> Vst3Wrapper {
        Vst3Wrapper::new_with_mode(
            &self.vst3_bundle,
            &format_class_id(class_id),
            SAMPLE_RATE,
            mode,
        )
        .expect("the VST3 class should load and activate")
    }
}

impl Drop for InstalledPlugin {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

/// Place the module where `Vst3Instance::open` looks for it on this platform:
/// a CFBundle executable on macOS, `Contents/<machine>-linux/<name>.so` on
/// Linux, `Contents/<arch>-win/<name>.vst3` on Windows. The VST3 cases run on
/// all three, the platforms that loader supports.
fn install_vst3_module(source: &Path, bundle: &Path) {
    let module = vst3_module_path(bundle);
    fs::create_dir_all(module.parent().expect("the module path has a parent"))
        .expect("the bundle directories should be created");
    fs::copy(source, &module).expect("the cdylib should copy into the bundle");
    if cfg!(target_os = "macos") {
        fs::write(bundle.join("Contents").join("Info.plist"), INFO_PLIST)
            .expect("the bundle's Info.plist should be written");
    }
}

#[cfg(target_os = "macos")]
fn vst3_module_path(bundle: &Path) -> PathBuf {
    daw_plugin_host::vst3_module::macos_executable_path(bundle).unwrap()
}

#[cfg(target_os = "windows")]
fn vst3_module_path(bundle: &Path) -> PathBuf {
    daw_plugin_host::vst3_module::windows_module_paths(bundle, env::consts::ARCH)
        .unwrap()
        .remove(0)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn vst3_module_path(bundle: &Path) -> PathBuf {
    daw_plugin_host::vst3_module::linux_module_path(bundle, env::consts::ARCH)
        .unwrap()
        .expect("the VST3 layout names this architecture")
}

/// The keys CoreFoundation needs to load the bundle's executable.
const INFO_PLIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>HarnessFx</string>
    <key>CFBundleIdentifier</key>
    <string>com.sourdaw.harness-fx</string>
    <key>CFBundlePackageType</key>
    <string>BNDL</string>
</dict>
</plist>
"#;

#[cfg(test)]
mod cargo_json_artifact_tests {
    use super::*;

    const MANIFEST: &str = "/workspace/crates/sourdaw-harness-fx/Cargo.toml";
    const OTHER_MANIFEST: &str = "/workspace/crates/other-crate/Cargo.toml";

    #[test]
    fn cdylib_path_is_a_private_existing_snapshot() {
        let first = built_cdylib_path();
        let second = built_cdylib_path();
        assert_eq!(first, second, "the snapshot path should be cached once");

        assert!(first.exists(), "the snapshot should exist: {first:?}");
        let length = first
            .metadata()
            .expect("the snapshot metadata should resolve")
            .len();
        assert!(length > 0, "the snapshot should not be empty: {first:?}");

        let parent_name = first
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .expect("the snapshot parent directory should have a utf8 name");
        assert!(
            parent_name.starts_with("sourdaw-harness-fx-snapshot-"),
            "the snapshot should live in its own private directory, found {first:?}"
        );
        std::fs::read(first).expect("the snapshot bytes should be readable");
    }

    #[test]
    fn resolves_cdylib_from_dependency_and_rlib_stream() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/other-crate/Cargo.toml","target":{"kind":["lib"],"crate_types":["lib"],"name":"other"},"profile":{"test":false},"filenames":["/workspace/target/debug/deps/libother.rlib"]}"#,
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["cdylib","rlib"],"crate_types":["cdylib","rlib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/deps/libsourdaw_harness_fx.rlib","/workspace/target/debug/deps/libsourdaw_harness_fx.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let resolved = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect("should resolve the cdylib artifact");
        assert_eq!(
            resolved,
            PathBuf::from("/workspace/target/debug/deps/libsourdaw_harness_fx.dylib")
        );
    }

    #[test]
    fn resolves_windows_cdylib_with_escaped_backslashes() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"C:\\workspace\\crates\\sourdaw-harness-fx\\Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["C:\\workspace\\target\\debug\\sourdaw_harness_fx.dll.lib","C:\\workspace\\target\\debug\\sourdaw_harness_fx.dll","C:\\workspace\\target\\debug\\libsourdaw_harness_fx.rlib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let resolved = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(r"C:\workspace\crates\sourdaw-harness-fx\Cargo.toml"),
            "sourdaw_harness_fx.dll",
        )
        .expect("should resolve the Windows DLL artifact");
        assert_eq!(
            resolved,
            PathBuf::from(r"C:\workspace\target\debug\sourdaw_harness_fx.dll")
        );
    }

    #[test]
    fn rejects_missing_cdylib_artifact() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["rlib"],"crate_types":["rlib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_fx.rlib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.so",
        )
        .expect_err("should reject missing cdylib");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_ambiguous_cdylib_artifacts() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/deps/libsourdaw_harness_fx.dylib"]}"#,
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_fx.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject ambiguous cdylib matches");
        assert!(error.contains("found 2"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_test_profile_artifacts() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":true},"filenames":["/workspace/target/debug/deps/libsourdaw_harness_fx.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject profile.test=true artifacts");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_cdylib_from_another_manifest() {
        let stdout = [
            format!(
                r#"{{"reason":"compiler-artifact","manifest_path":"{OTHER_MANIFEST}","target":{{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"}},"profile":{{"test":false}},"filenames":["/workspace/target/debug/libsourdaw_harness_fx.dylib"]}}"#
            ),
            r#"{"reason":"build-finished","success":true}"#.to_owned(),
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject artifact from another manifest");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_failed_or_missing_build_finished() {
        let artifact = r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_fx.dylib"]}"#;

        let failed_stdout =
            format!("{artifact}\n{{\"reason\":\"build-finished\",\"success\":false}}");
        let failed_error = parse_cdylib_artifact_from_cargo_json(
            &failed_stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject build-finished success=false");
        assert!(
            failed_error.contains("success=false"),
            "unexpected error: {failed_error}"
        );

        let missing_error = parse_cdylib_artifact_from_cargo_json(
            artifact,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject missing build-finished");
        assert!(
            missing_error.contains("build-finished"),
            "unexpected error: {missing_error}"
        );
    }

    #[test]
    fn rejects_malformed_json() {
        let error = parse_cdylib_artifact_from_cargo_json(
            "{not valid json",
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject malformed JSON");
        assert!(
            error.contains("not valid JSON"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn rejects_cdylib_crate_type_when_target_kind_is_rlib() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["rlib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_fx.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject target kind rlib even if crate_types includes cdylib");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_non_object_json_line() {
        let error = parse_cdylib_artifact_from_cargo_json(
            "[]",
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject non-object JSON line");
        assert!(
            error.contains("not a JSON object"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn rejects_trailing_garbage_after_json() {
        let error = parse_cdylib_artifact_from_cargo_json(
            r#"{"reason":"build-finished","success":true} trailing"#,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject trailing garbage after valid JSON");
        assert!(
            error.contains("not valid JSON"),
            "unexpected error: {error}"
        );
    }
}
