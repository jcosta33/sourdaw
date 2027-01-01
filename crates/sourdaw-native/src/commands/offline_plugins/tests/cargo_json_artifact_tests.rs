//! The Cargo JSON artifact discovery the fixture plugin is built through.

use super::support::*;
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

    let failed_stdout = format!("{artifact}\n{{\"reason\":\"build-finished\",\"success\":false}}");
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
