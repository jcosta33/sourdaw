//! Test-only fixtures; crate-visible only inside the tests module tree.

use super::*;

pub(crate) const LIVE_RATE: f64 = 48_000.0;
pub(crate) const EXPORT_RATE: f64 = 44_100.0;
pub(crate) const CLAP_RENDER_OFFLINE: i32 = 1;
pub(crate) const VST3_REALTIME: i32 = 0;
pub(crate) const VST3_OFFLINE: i32 = 2;
/// Late enough that nothing ahead of it in the graph is still settling.
pub(crate) const IMPULSE_FRAME: usize = 16_384;
pub(crate) const DRY_IMPULSE_FRAME: usize = 12_000;
pub(crate) const FRAMES: usize = IMPULSE_FRAME + LATENCY_FRAMES + ECHO_FRAMES + 2_048;
pub(crate) const LIVE_GAIN: f64 = 0.25;
/// A minute at the export rate: long enough that a cancel lands mid-render.
pub(crate) const LONG_RENDER_FRAMES: u32 = 44_100 * 60;
pub(crate) const INSTANCE: &str = "fx-live";
pub(crate) const ENGINE_PLUGIN_ID: usize = 1_042;

#[derive(Clone, Copy, Debug)]
pub(crate) enum Format {
    Clap,
    Vst3,
}

// ── The fixture plugin on disk ──────────────────────────────────────────

pub(crate) static CDYLIB_PATH: OnceLock<PathBuf> = OnceLock::new();

/// The private snapshot of the built cdylib this process tests against,
/// cached once per test process. Concurrent inner `cargo build` runs refresh
/// Cargo's top-level cdylib link non-atomically, so tests copy the resolved
/// artifact into their own immutable temp snapshot instead of reading or
/// loading Cargo's shared link after other processes may replace it.
pub(crate) fn built_cdylib_path() -> &'static Path {
    CDYLIB_PATH.get_or_init(discover_built_cdylib).as_path()
}

/// Resolves the built cdylib through Cargo's JSON artifact stream and copies
/// it once into a private per-process temp snapshot. Relocate Cargo's target
/// dir with the `CARGO_TARGET_DIR` environment variable (inherited by the inner
/// build); Cargo does not propagate an outer `--target-dir` CLI flag to test
/// processes.
pub(crate) fn discover_built_cdylib() -> PathBuf {
    let cargo = env::var_os("CARGO").unwrap_or_else(|| OsString::from(env!("CARGO")));
    let manifest_path = std::fs::canonicalize(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../sourdaw-harness-fx/Cargo.toml"),
    )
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

pub(crate) fn snapshot_cdylib(cargo_artifact_path: &Path) -> PathBuf {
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

pub(crate) fn parse_cdylib_artifact_from_cargo_json(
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

pub(crate) fn manifest_paths_match(actual: &Path, expected: &Path) -> bool {
    match (
        std::fs::canonicalize(actual),
        std::fs::canonicalize(expected),
    ) {
        (Ok(actual_canonical), Ok(expected_canonical)) => actual_canonical == expected_canonical,
        _ => actual == expected,
    }
}

pub(crate) fn json_array_contains_str(value: Option<&serde_json::Value>, expected: &str) -> bool {
    value
        .and_then(serde_json::Value::as_array)
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(expected)))
}

pub(crate) fn file_name_any_separator(path: &str) -> Option<&str> {
    let file_name = path.rsplit(['/', '\\']).next()?;
    if file_name.is_empty() {
        None
    } else {
        Some(file_name)
    }
}
pub(crate) fn cdylib_file_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "libsourdaw_harness_fx.dylib"
    } else if cfg!(target_os = "windows") {
        "sourdaw_harness_fx.dll"
    } else {
        "libsourdaw_harness_fx.so"
    }
}

/// A fresh temp directory holding the dylib as a `.clap` file and a `.vst3`
/// bundle, torn down on drop.
pub(crate) struct InstalledFx {
    pub(crate) root: PathBuf,
    pub(crate) clap_path: PathBuf,
    pub(crate) vst3_bundle: PathBuf,
}

impl InstalledFx {
    pub(crate) fn create(test_name: &str) -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("the clock is after the epoch")
            .as_nanos();
        let root = std::fs::canonicalize(std::env::temp_dir())
            .expect("the temp directory resolves")
            .join(format!(
                "sourdaw-offline-fx-{test_name}-{}-{unique}",
                std::process::id()
            ));
        std::fs::create_dir_all(&root).expect("the temp root is created");
        let source = built_cdylib_path();
        assert!(
            source.exists(),
            "the fixture cdylib must be built: {source:?}"
        );
        let clap_path = root.join("HarnessFx.clap");
        std::fs::copy(source, &clap_path).expect("the cdylib copies into the .clap path");
        let vst3_bundle = root.join("HarnessFx.vst3");
        install_vst3_module(source, &vst3_bundle);
        Self {
            root,
            clap_path,
            vst3_bundle,
        }
    }

    pub(crate) fn path(&self, format: Format) -> &Path {
        match format {
            Format::Clap => &self.clap_path,
            Format::Vst3 => &self.vst3_bundle,
        }
    }

    /// What a load records about the file it opened.
    pub(crate) fn load_resolution(
        &self,
        format: Format,
        descriptor_id: &str,
    ) -> VettedRegistryEntry {
        let path = self.path(format);
        let format_name = match format {
            Format::Clap => "clap",
            Format::Vst3 => "vst3",
        };
        VettedRegistryEntry {
            entry: PluginRegistryEntry {
                path: path.to_str().expect("utf8 path").to_string(),
                stable_id: format!("harness-fx-{format_name}"),
                descriptor_id: descriptor_id.to_string(),
                format: format_name.to_string(),
                name: "Sourdaw Harness Fx".to_string(),
                num_inputs: 2,
                num_outputs: 2,
                has_custom_ui: false,
                capability_metadata_reason: None,
                chain_kind: DeviceKind::Effect,
                scanned_fingerprint: None,
            },
            fingerprint: plugin_file_fingerprint(path, format_name)
                .expect("the installed plugin fingerprints"),
        }
    }

    /// What a load records about an instrument class: the same file, scanned
    /// as a generator.
    pub(crate) fn instrument_resolution(
        &self,
        format: Format,
        descriptor_id: &str,
    ) -> VettedRegistryEntry {
        let mut resolution = self.load_resolution(format, descriptor_id);
        resolution.entry.chain_kind = DeviceKind::Generator;
        resolution
    }

    pub(crate) fn seams(&self) -> OfflinePluginSeams {
        OfflinePluginSeams {
            scan_policy: PluginScanPolicy::with_allowed_roots(vec![self.root.clone()]),
            capture_state: read_live_state,
            construct: create_hosted_runtime,
            after_build: None,
            after_admission: None,
            after_mapping: None,
            before_restore: None,
            before_re_read: None,
            before_runtime_gate: None,
            after_settle: None,
        }
    }
}

impl Drop for InstalledFx {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

pub(crate) fn install_vst3_module(source: &Path, bundle: &Path) {
    let module = vst3_module_path(bundle);
    std::fs::create_dir_all(module.parent().expect("the module path has a parent"))
        .expect("the bundle directories are created");
    std::fs::copy(source, &module).expect("the cdylib copies into the bundle");
    if cfg!(target_os = "macos") {
        std::fs::write(bundle.join("Contents").join("Info.plist"), INFO_PLIST)
            .expect("the bundle's Info.plist is written");
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn vst3_module_path(bundle: &Path) -> PathBuf {
    daw_plugin_host::vst3_module::macos_executable_path(bundle).expect("a macOS bundle layout")
}

#[cfg(target_os = "windows")]
pub(crate) fn vst3_module_path(bundle: &Path) -> PathBuf {
    daw_plugin_host::vst3_module::windows_module_paths(bundle, std::env::consts::ARCH)
        .expect("a Windows bundle layout")
        .remove(0)
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(crate) fn vst3_module_path(bundle: &Path) -> PathBuf {
    daw_plugin_host::vst3_module::linux_module_path(bundle, std::env::consts::ARCH)
        .expect("a Linux bundle layout")
        .expect("the VST3 layout names this architecture")
}

pub(crate) const INFO_PLIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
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
