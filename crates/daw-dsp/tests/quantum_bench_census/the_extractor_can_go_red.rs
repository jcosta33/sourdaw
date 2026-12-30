use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use super::{
    device_is_covered, device_type_in_module_directory, device_type_in_module_source,
    devices_in_crate,
};

const WASM_DEVICE: &str = r#"
        use wasm_bindgen::prelude::*;
        #[wasm_bindgen]
        pub struct SourdoughInstance {
            engine: u8,
        }
        #[wasm_bindgen]
        impl SourdoughInstance {
            pub fn process(&mut self, block_size: u32) -> *const f32 {
                std::ptr::null()
            }
        }
    "#;

const OWNER_ROOT: &str = r#"
        mod instance;
        pub use instance::SourdoughInstance;
    "#;

const NESTED_OWNER_ROOT: &str = r#"
        mod owners;
        pub use owners::SourdoughInstance;
    "#;

const BINDING_WITHOUT_PROCESS: &str = r#"
        mod render;
        use wasm_bindgen::prelude::*;
        #[wasm_bindgen]
        pub struct SourdoughInstance {}
    "#;

const UNRELATED_PROCESS: &str = r#"
        pub fn process(frames: &mut [f32]) {
            frames.fill(0.0);
        }
    "#;

fn fixture_root(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("fixture path requires a system clock after the Unix epoch")
        .as_nanos();
    std::env::temp_dir().join(format!(
        "sourdaw-quantum-census-{label}-{}-{nanos}",
        std::process::id()
    ))
}

fn write_fixture(path: &Path, contents: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .unwrap_or_else(|error| panic!("{} must be creatable: {error}", parent.display()));
    }
    fs::write(path, contents)
        .unwrap_or_else(|error| panic!("{} must be writable: {error}", path.display()));
}

fn remove_fixture(root: &Path) {
    fs::remove_dir_all(root)
        .unwrap_or_else(|error| panic!("{} must be removable: {error}", root.display()));
}

#[test]
fn a_wasm_device_is_recognised() {
    assert_eq!(
        device_type_in_module_source(WASM_DEVICE).as_deref(),
        Some("SourdoughInstance"),
        "the extractor must find a device that has both a wasm binding and a render export"
    );
}

#[test]
fn an_owner_submodule_device_is_found_by_the_module_directory_scan() {
    let root = fixture_root("module-directory");
    let module_dir = root.join("sourdough");
    write_fixture(&module_dir.join("mod.rs"), OWNER_ROOT);
    write_fixture(&module_dir.join("instance.rs"), WASM_DEVICE);

    let found = device_type_in_module_directory(&module_dir);
    remove_fixture(&root);

    assert_eq!(
        device_type_in_module_source(OWNER_ROOT),
        None,
        "the module root only declares and re-exports its owner, so it is not a device"
    );
    assert_eq!(
        found.as_deref(),
        Some("SourdoughInstance"),
        "a complete device in an owner submodule must be found by the module directory scan"
    );
}

#[test]
fn devices_in_crate_finds_nested_owner_device_and_skips_root_only_module() {
    let root = fixture_root("crate-scan");
    let src = root.join("src");

    let root_only = src.join("root_only");
    write_fixture(&root_only.join("mod.rs"), OWNER_ROOT);

    let nested_owner = src.join("nested_owner");
    write_fixture(&nested_owner.join("mod.rs"), NESTED_OWNER_ROOT);
    write_fixture(&nested_owner.join("owners/mod.rs"), OWNER_ROOT);
    write_fixture(&nested_owner.join("owners/instance.rs"), WASM_DEVICE);

    let test_only = src.join("test_only");
    write_fixture(&test_only.join("mod.rs"), OWNER_ROOT);
    write_fixture(&test_only.join("tests.rs"), WASM_DEVICE);

    let found = devices_in_crate(&src);
    remove_fixture(&root);

    assert_eq!(
        found.len(),
        1,
        "the census must find only the module whose nested production file holds a complete \
         device: {found:?}"
    );
    assert_eq!(
        found[0].module, "nested_owner",
        "the census must name the module directory that owns the nested device"
    );
    assert_eq!(
        found[0].type_name, "SourdoughInstance",
        "the census must report the device type from its nested owner file"
    );
}

#[test]
fn unrelated_markers_across_owner_files_do_not_form_a_device() {
    let root = fixture_root("cross-file-markers");
    let module_dir = root.join("sourdough");
    write_fixture(&module_dir.join("mod.rs"), OWNER_ROOT);
    write_fixture(&module_dir.join("instance/mod.rs"), BINDING_WITHOUT_PROCESS);
    write_fixture(&module_dir.join("instance/render.rs"), UNRELATED_PROCESS);

    let found = device_type_in_module_directory(&module_dir);
    remove_fixture(&root);

    assert_eq!(
        found, None,
        "a wasm binding in one owner file and an unrelated process export in another must not \
         form a device"
    );
}

#[test]
fn a_module_without_a_wasm_binding_is_not_a_device() {
    let source = WASM_DEVICE.replace("#[wasm_bindgen]", "");
    assert_eq!(
        device_type_in_module_source(&source),
        None,
        "a module with no wasm binding never reaches a worklet and is not on the audio thread"
    );
}

#[test]
fn a_module_without_a_render_export_is_not_a_device() {
    let source = WASM_DEVICE.replace("pub fn process(", "pub fn describe(");
    assert_eq!(
        device_type_in_module_source(&source),
        None,
        "a module with no render export costs nothing per quantum"
    );
}

/// The case that actually happened: a real device whose row is missing.
///
/// Drives `device_is_covered`, the same predicate the live census uses, in
/// both directions against one fixture pair. Both halves are needed — the
/// negative alone is satisfied by a predicate hardwired to `false`, and the
/// positive alone by one hardwired to `true`.
#[test]
fn coverage_is_decided_by_constructing_the_device() {
    let device = device_type_in_module_source(WASM_DEVICE).expect("fixture is a device");

    // Crust's exact shape: the bench names other devices and not this one.
    let bench_without_it =
        "fn row() { let mut i = daw_dsp::gluten::GlutenInstance::new(SAMPLE_RATE); }";
    assert!(
        !device_is_covered(bench_without_it, &device),
        "a bench that never constructs the device must not count as covering it"
    );

    let bench_with_it =
        format!("fn row() {{ let mut i = daw_dsp::sourdough::{device}::new(SAMPLE_RATE); }}");
    assert!(
        device_is_covered(&bench_with_it, &device),
        "a bench that does construct the device must count as covering it, or the census \
         reports every device missing and is useless in the other direction"
    );
}

/// A row that merely *mentions* the device is not a measurement of it.
///
/// The obvious cheaper predicate — does the bench source contain the device
/// name — passes on a label, a comment, or a stale doc reference. Crust was
/// named in the bench the whole time it had no row.
#[test]
fn naming_the_device_without_constructing_it_is_not_coverage() {
    let device = device_type_in_module_source(WASM_DEVICE).expect("fixture is a device");
    let only_mentioned = format!("//! {device} is absent because it has no Rust engine.");
    assert!(
        !device_is_covered(&only_mentioned, &device),
        "prose naming the device must not satisfy the census — that is the exact way the \
         Crust gap survived"
    );
}

#[test]
fn comment_only_constructor_markers_are_not_coverage() {
    assert!(!device_is_covered(
        "// SourdoughInstance::new(SAMPLE_RATE)\n/* SourdoughInstance::new(SAMPLE_RATE) */",
        "SourdoughInstance"
    ));
}

#[test]
fn string_and_unreachable_constructor_markers_are_not_coverage() {
    assert!(!device_is_covered(
        r#"fn decoy() { let marker = "SourdoughInstance::new(SAMPLE_RATE)"; return; SourdoughInstance::new(SAMPLE_RATE); }"#,
        "SourdoughInstance"
    ));
}

#[test]
fn cfg_test_module_files_are_not_production_device_sources() {
    let root = fixture_root("cfg-test-modules");
    let module_dir = root.join("sourdough");
    write_fixture(
        &module_dir.join("mod.rs"),
        r#"
            mod engine;
            #[cfg(test)]
            // A comment may sit between the attribute and the declaration.
            pub(crate) mod alias_probe;
        "#,
    );
    write_fixture(
        &module_dir.join("engine.rs"),
        r#"
            #[cfg(test)]
            mod test_support;
        "#,
    );
    write_fixture(&module_dir.join("alias_probe.rs"), WASM_DEVICE);
    write_fixture(&module_dir.join("engine/test_support.rs"), WASM_DEVICE);

    let found = device_type_in_module_directory(&module_dir);
    remove_fixture(&root);

    assert_eq!(
        found, None,
        "files declared by #[cfg(test)] modules under any name must not be production device sources"
    );
}
