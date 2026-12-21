use super::super::*;
use super::support::scan::*;
use crate::host::plugin_registry_store::plugin_file_fingerprint;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_window::NoWindowHost;
use crate::host::plugin_window::PluginEditorWindow;
use crate::host::plugin_window::PluginWindowHost;
use crate::host::ui_thread::UiThread;
use crate::host::ui_thread::UiThreadTask;
use crate::state::AppState;
use crate::state::PluginRegistryEntry;
use daw_plugin_host::scanner::ScannedPlugin;
use daw_plugin_host::ProcessMode;
use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;

/// The load's last authorization refuses a path that authorizes to
/// somewhere other than the spelling that was vetted.
///
/// Mutation this catches: deleting the `authorized != entry.path` block in
/// `construct_runtime_on_ui_thread`, which constructs from the
/// non-canonical spelling.
#[test]
fn a_vetted_path_that_authorizes_to_another_spelling_is_refused_before_it_is_opened() {
    let plugins = LoadFixtureRoot::create("vetting-pre-open-other-spelling");
    let canonical = plugins.plugin_file("/plugins/Reverb.clap");
    std::fs::create_dir_all(plugins.root.join("sub")).expect("the detour is created");
    // Joined onto the canonical root's verbatim spelling on Windows, the
    // `..` would be dropped and the detour would name the file itself.
    let spelled = crate::host::runtime_scope::RuntimeScope::comparable_path(&plugins.root)
        .join("sub")
        .join("..")
        .join("Reverb.clap")
        .display()
        .to_string();
    let fingerprint = plugin_file_fingerprint(Path::new(&canonical), "clap")
        .expect("the fixture file fingerprints");
    let entry = PluginRegistryEntry::from_scanned(
        &ScannedPlugin {
            path: spelled.clone(),
            ..scanned("aaaa1111", "com.vendor.reverb", "clap")
        },
        Some(fingerprint),
    );
    let log = vetting_log();

    let error = construct_runtime_on_ui_thread(
        &FileChangingUiWindowHost {
            change: Box::new(|| {}),
        },
        HostBackend::Clap,
        PreOpenChecks {
            scan_policy: plugins.scan_policy(),
            registry_store: Arc::new(PluginRegistryStore::in_memory_only()),
        },
        VettedRegistryEntry { entry, fingerprint },
        48_000.0,
        ProcessMode::Realtime,
        recording_construction(&log),
    )
    .err()
    .expect("a path that now resolves elsewhere must not be opened")
    .to_string();

    assert_eq!(
            error,
            format!(
                "Plugin 'Plugin aaaa1111' will not be loaded from {spelled}: it now resolves to {canonical}, not the location that was checked."
            )
        );
    assert!(
        log.lock().expect("vetting log").is_empty(),
        "nothing is constructed from a path that resolved elsewhere"
    );
}

/// A changed hit's rescan publishes the entry under the plugin's other key
/// too, replacing the stale row there, so a load by that key finds the
/// published entry rather than rescanning the same file again.
///
/// Mutation this catches: making `replaces` in `rescan_and_publish` always
/// false, which leaves the stale row under the descriptor id and sends the
/// second load through a second rescan.
#[test]
fn the_other_key_of_a_rescanned_changed_hit_loads_without_a_second_rescan() {
    let plugins = LoadFixtureRoot::create("vetting-second-key-reuse");
    let state = AppState::default();
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    std::fs::write(&published[0].path, "an update the first load rescans")
        .expect("the plugin should be updated in place");
    let log = vetting_log();

    load_vetted_by_key(
        &plugins,
        &state,
        "aaaa1111",
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect("the changed plugin must load by its registry id");
    load_vetted_by_key(
        &plugins,
        &state,
        "com.vendor.reverb",
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect("the same plugin must load by its descriptor id");

    assert_eq!(
        logged(&log, "rescan"),
        1,
        "the descriptor-id load takes the entry the first rescan published"
    );
    assert_eq!(logged(&log, "construct"), 2);
    assert_eq!(
        state
            .plugin_registry
            .lock()
            .expect("registry lock")
            .get("com.vendor.reverb")
            .map(|entry| entry.name.clone()),
        Some("Rescanned Reverb".to_string())
    );
}

/// Two copies of one plugin share a descriptor id. The in-memory registry
/// gives it to the first claimant, and a rescan of the second must not
/// persist it for the second: after a relaunch the same saved-project key
/// would load a different file.
///
/// Mutation this catches: pushing every own key onto the persisted row,
/// including one the registry kept on another plugin — hydration then
/// resolves the descriptor id to the rescanned copy.
#[test]
fn a_rescan_does_not_persist_a_descriptor_key_the_registry_keeps_on_another_plugin() {
    let plugins = LoadFixtureRoot::create("vetting-rescan-persists-held-keys");
    let state = AppState {
        plugin_registry_store: Arc::new(PluginRegistryStore::at(
            plugins.root.join("plugin-registry.json"),
        )),
        ..AppState::default()
    };
    let published = plugins.publish(
        &state,
        &[
            scanned("qqqq0001", "com.vendor.reverb", "clap"),
            scanned("pppp0002", "com.vendor.reverb", "clap"),
        ],
    );
    state.plugin_registry_store.persist(&key_scanned_plugins(
        &published,
        &fixture_fingerprints(&published),
    ));
    let (first_copy, second_copy) = (published[0].path.clone(), published[1].path.clone());
    std::fs::write(&second_copy, "an update to the second copy")
        .expect("the second copy should be updated in place");
    let log = vetting_log();

    load_vetted_by_key(
        &plugins,
        &state,
        "pppp0002",
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect("the second copy must load by its own key");

    let next_launch_registry = Mutex::new(HashMap::new());
    PluginRegistryStore::at(plugins.root.join("plugin-registry.json"))
        .hydrate_into(&next_launch_registry, &plugins.scan_policy());
    let next_launch = next_launch_registry
        .lock()
        .expect("registry lock should be available");
    assert_eq!(
        next_launch
            .get("com.vendor.reverb")
            .map(|entry| entry.path.clone()),
        Some(first_copy),
        "the descriptor id still names the copy that held it"
    );
    assert_eq!(
        next_launch.get("pppp0002").map(|entry| entry.path.clone()),
        Some(second_copy),
        "the rescanned copy keeps the key it was asked for"
    );
}

/// A shell whose UI thread changes the plugin file the moment the
/// construction hop lands — after every check resolution made, and before
/// the plugin's code is opened.
struct FileChangingUiWindowHost {
    change: Box<dyn Fn() + Send + Sync>,
}

impl UiThread for FileChangingUiWindowHost {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        (self.change)();
        task.run();
        Ok(())
    }
}

impl PluginWindowHost for FileChangingUiWindowHost {
    fn window_exists(&self, _label: &str) -> bool {
        false
    }

    fn create_editor_window(
        &self,
        _label: &str,
        _title: &str,
        _instance_id: &str,
    ) -> Result<Box<dyn PluginEditorWindow>, crate::host::plugin_window::PluginWindowError> {
        Err(crate::host::plugin_window::PluginWindowError::NoWindowServer)
    }

    fn destroy_window(&self, _label: &str) {}

    fn hide_window(&self, _label: &str) {}

    fn show_window(&self, _label: &str) {}
}

/// The last check before the open: a file changed after resolution vetted
/// it, while the load waited for the UI thread, is refused rather than
/// opened on the strength of its predecessor's check.
///
/// Mutation this catches: dropping the fingerprint comparison inside
/// `construct_runtime_on_ui_thread`'s hop, which constructs the rewritten
/// file.
#[test]
fn a_plugin_file_changed_after_vetting_is_refused_before_it_is_opened() {
    let plugins = LoadFixtureRoot::create("vetting-pre-open");
    let state = AppState::default();
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    let path = published[0].path.clone();
    let rewritten = path.clone();
    let windows = FileChangingUiWindowHost {
        change: Box::new(move || {
            std::fs::write(&rewritten, "a plugin rewritten while the load waited")
                .expect("the plugin should be rewritten");
        }),
    };
    let log = vetting_log();

    let error = load_vetted(
        &plugins,
        &state,
        &windows,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect_err("a file changed after vetting must not be opened");

    assert_eq!(
            error,
            format!(
                "Plugin 'Plugin aaaa1111' at {path} changed after it was checked and before it was opened. Load it again to check it afresh."
            )
        );
    assert!(
        log.lock().expect("vetting log").is_empty(),
        "the unchanged file vetted with no rescan, and the changed one is never constructed"
    );
}

/// The last quarantine check before the open: a scan that quarantines the
/// binary after resolution vetted it, while the load waited for the UI
/// thread, keeps it from being opened.
///
/// Mutation this catches: dropping the quarantine check from
/// `construct_runtime_on_ui_thread`'s hop, which constructs the binary.
#[test]
fn a_plugin_quarantined_after_vetting_is_refused_before_it_is_opened() {
    let plugins = LoadFixtureRoot::create("vetting-pre-open-quarantined");
    let registry_location = plugins.root.join("plugin-registry.json");
    let state = AppState {
        plugin_registry_store: Arc::new(PluginRegistryStore::at(registry_location.clone())),
        ..AppState::default()
    };
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    let path = PathBuf::from(&published[0].path);
    let quarantined = path.clone();
    let windows = FileChangingUiWindowHost {
        change: Box::new(move || {
            // The scan process, with its own store over the same file.
            let scan_process = PluginRegistryStore::at(registry_location.clone());
            scan_process.quarantine_failure(
                &quarantined,
                "Plugin scan helper timed out".to_string(),
                1,
            );
            scan_process.persist(&[]);
        }),
    };
    let log = vetting_log();

    let error = load_vetted(
        &plugins,
        &state,
        &windows,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect_err("a binary quarantined after vetting must not be opened");

    assert_eq!(
        error,
        quarantined_refusal("Plugin aaaa1111", &path, "Plugin scan helper timed out")
    );
    assert!(
        log.lock().expect("vetting log").is_empty(),
        "the unchanged file vetted with no rescan, and the quarantined one is never constructed"
    );
}

/// The last authorization before the open: a plugin moved outside the
/// policy's roots while the load waited for the UI thread, and symlinked
/// back at the path that was vetted, is refused. Its fingerprint cannot see
/// this — a rename keeps the file's identity, size and age, and the stat
/// follows the link to the very same file.
///
/// Mutation this catches: dropping the scan-policy authorization from
/// `construct_runtime_on_ui_thread`'s hop, which constructs the plugin
/// through the symlink from outside every root.
#[cfg(unix)]
#[test]
fn a_plugin_swapped_for_a_symlink_after_vetting_is_refused_before_it_is_opened() {
    let plugins = LoadFixtureRoot::create("vetting-pre-open-symlink");
    let outside = created_temp_scan_root("vetting-pre-open-symlink-outside");
    let state = AppState::default();
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    let path = published[0].path.clone();
    let vetted = PathBuf::from(&path);
    let moved = outside.join(vetted.file_name().expect("the plugin file has a name"));
    let windows = FileChangingUiWindowHost {
        change: Box::new(move || {
            std::fs::rename(&vetted, &moved).expect("the plugin should move outside the root");
            std::os::unix::fs::symlink(&moved, &vetted)
                .expect("the moved plugin should be linked back at its vetted path");
        }),
    };
    let log = vetting_log();

    let error = load_vetted(
        &plugins,
        &state,
        &windows,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect_err("a plugin reached through a symlink out of the roots must not be opened");

    assert!(
        std::fs::symlink_metadata(&path)
            .expect("the vetted path should still exist")
            .file_type()
            .is_symlink(),
        "the hop must have landed on the swapped-in symlink"
    );
    assert!(
        error.starts_with(&format!(
            "Plugin 'Plugin aaaa1111' will not be loaded from {path}: "
        )),
        "the refusal names the plugin and the path it was refused at: {error}"
    );
    assert!(
        log.lock().expect("vetting log").is_empty(),
        "the unchanged file vetted with no rescan, and the swapped one is never constructed"
    );
}

/// A bundle whose own path holds no symlink can still hold a module that
/// is one, and the module is the file a loader opens. Re-authorizing only
/// the bundle path would load code from outside the native-owned roots.
///
/// Mutation this catches: dropping the module's authorization from
/// `authorize_plugin_file`. The module's target then fingerprints as a
/// changed file and the rescan double is asked to read it.
#[cfg(unix)]
#[test]
fn a_bundle_whose_module_is_a_symlink_outside_the_policy_is_refused() {
    use crate::host::plugin_registry_store::plugin_file_path;
    use crate::host::plugin_registry_store::scanned_binary_location;
    use daw_engine::timeline::DeviceKind;

    let plugins = LoadFixtureRoot::create("vetting-bundle-module-symlink");
    let outside = LoadFixtureRoot::create("vetting-bundle-module-outside");
    let state = AppState::default();
    let bundle = plugins.root.join("Bundled.vst3");
    // The bundle is a directory before its module is asked for: a path
    // that is not one is its own module, and the symlink would then be
    // the bundle path itself — refused by the first check, never the
    // module's.
    std::fs::create_dir_all(bundle.join("Contents")).expect("the bundle directory is created");
    let module = scanned_binary_location(&vst3_bundle_row(&bundle))
        .expect("this platform names where a VST3 bundle's module belongs");
    std::fs::create_dir_all(module.parent().expect("the module sits inside the bundle"))
        .expect("the bundle's module directory is created");
    let target = outside.plugin_file("/plugins/Elsewhere.module");
    std::os::unix::fs::symlink(&target, &module).expect("the module symlink is created");
    assert!(
        module.starts_with(&bundle) && module != bundle && bundle.is_dir(),
        "the module must sit inside a real bundle directory, or this test never reaches the \
             module check: {}",
        module.display()
    );
    assert_eq!(
        plugin_file_path(&bundle, "vst3"),
        Some(module.clone()),
        "the bundle must resolve to its module, or this test never reaches the module check"
    );
    let bundle_path = bundle.display().to_string();
    state
        .plugin_registry
        .lock()
        .expect("plugin registry lock should be available")
        .insert(
            "aaaa1111".to_string(),
            PluginRegistryEntry {
                path: bundle_path.clone(),
                stable_id: "aaaa1111".to_string(),
                descriptor_id: "0123456789ABCDEF0123456789ABCDEF".to_string(),
                format: "vst3".to_string(),
                name: "Bundled".to_string(),
                num_inputs: 2,
                num_outputs: 2,
                has_custom_ui: false,
                capability_metadata_reason: None,
                chain_kind: DeviceKind::Effect,
                scanned_fingerprint: plugin_file_fingerprint(&bundle, "vst3"),
            },
        );
    let log = vetting_log();

    let error = load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect_err("a bundle whose module is symlinked outside the policy must not load");

    assert!(
        error.starts_with(&format!(
            "Plugin 'Bundled' will not be loaded from {bundle_path}:"
        )),
        "the refusal must name the plugin and the bundle, got: {error}"
    );
    assert!(
        log.lock().expect("vetting log").is_empty(),
        "nothing may be rescanned or constructed from a refused bundle"
    );
}

/// A file replaced while its targeted rescan read it: the descriptor the
/// rescan returned came from one file and the fingerprint would come from
/// another, and every later load would vet the second against the first's
/// answer. Refused, and recorded like any other rescan refusal.
///
/// Mutation this catches: accepting any pair of fingerprints around the
/// rescan in `rescan_holding_still`, which publishes the replacement's
/// fingerprint beside the read file's descriptor and constructs it.
#[test]
fn a_plugin_file_changed_during_its_rescan_is_refused_and_recorded() {
    let plugins = LoadFixtureRoot::create("vetting-changed-during-rescan");
    let state = AppState {
        plugin_registry_store: Arc::new(PluginRegistryStore::at(
            plugins.root.join("plugin-registry.json"),
        )),
        ..AppState::default()
    };
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    state.plugin_registry_store.persist(&key_scanned_plugins(
        &published,
        &fixture_fingerprints(&published),
    ));
    let path = PathBuf::from(&published[0].path);
    std::fs::write(&path, "an update the next load has to rescan")
        .expect("the plugin should be updated in place");
    let log = vetting_log();
    let replacing_rescan = |log: &VettingLog| {
        let read = recording_rescan(log, Ok(()));
        move |format: &str, rescanned: &Path, plugin_id: &str, descriptor_id: &str| {
            let row = read(format, rescanned, plugin_id, descriptor_id);
            let replacement = rescanned.with_extension("replacement");
            std::fs::write(&replacement, "a file the rescan never read")
                .expect("the replacement is written");
            std::fs::rename(&replacement, rescanned).expect("the replacement is renamed over");
            row
        }
    };

    let first = load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        replacing_rescan(&log),
    )
    .expect_err("a file replaced during its rescan must not load");
    let second = load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        replacing_rescan(&log),
    )
    .expect_err("the recorded refusal must still refuse");

    assert!(
        first.contains(&format!(
            "the file at {} changed while it was being checked",
            path.display()
        )),
        "the refusal must say the file changed during the check, got: {first}"
    );
    assert_eq!(
        logged(&log, "construct"),
        0,
        "nothing refused is constructed"
    );
    assert_eq!(logged(&log, "rescan"), 1, "the refusal is recorded once");
    assert_eq!(
        second, first,
        "the second load answers with the recorded refusal"
    );
}
