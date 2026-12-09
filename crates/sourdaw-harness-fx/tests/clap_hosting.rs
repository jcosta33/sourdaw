//! Real-DSO CLAP module lifecycle tests through `ClapWrapper` and the scanner.
//!
//! Drives the cdylib `cargo test` just built (`HarnessFx.clap`) to prove that
//! sibling instances, failed loads, reloads, and in-process metadata scans share
//! one `ClapModule` and obey the CLAP `clap_entry.init` / `deinit` contract.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests assert by unwrapping"
)]

mod support;

use std::fs;
use std::path::{Path, PathBuf};

use daw_plugin_host::clap_wrapper::ClapError;
use daw_plugin_host::scanner::{extract_clap_instance_metadata, extract_clap_metadata};
use daw_plugin_host::{HostedPluginRuntime, ProcessMode};
use sourdaw_harness_fx::{
    CLAP_HARD_REALTIME_PLUGIN_ID, CLAP_PLUGIN_ID, ECHO_FRAMES, GAIN_DEFAULT, LATENCY_FRAMES,
};
use support::InstalledPlugin;

const BLOCK_FRAMES: usize = 128;
const BLOCKS: usize = (LATENCY_FRAMES + ECHO_FRAMES) / BLOCK_FRAMES + 2;

fn lifecycle_log_path(plugin: &InstalledPlugin) -> PathBuf {
    PathBuf::from(format!("{}.lifecycle", plugin.clap_path.display()))
}

fn enable_lifecycle_log(plugin: &InstalledPlugin) -> PathBuf {
    let path = lifecycle_log_path(plugin);
    fs::write(&path, "").expect("lifecycle log file should be creatable");
    path
}

fn read_lifecycle_events(log_path: &Path) -> Vec<String> {
    fs::read_to_string(log_path)
        .expect("lifecycle log should be readable")
        .lines()
        .map(str::to_string)
        .collect()
}

fn render_impulse(plugin: &mut impl HostedPluginRuntime) -> Vec<f32> {
    let mut left_out = Vec::new();
    for block in 0..BLOCKS {
        let mut input = [0.0f32; BLOCK_FRAMES];
        if block == 0 {
            input[0] = 1.0;
        }
        let inputs: [&[f32]; 2] = [&input, &input];
        let (mut left, mut right) = ([0.0f32; BLOCK_FRAMES], [0.0f32; BLOCK_FRAMES]);
        {
            let mut outputs: [&mut [f32]; 2] = [&mut left, &mut right];
            plugin.process_with_parameter_updates(&inputs, &mut outputs, BLOCK_FRAMES, &[]);
        }
        left_out.extend_from_slice(&left);
    }
    left_out
}

fn assert_impulse_response(channel: &[f32], gain: f32) {
    for (frame, sample) in channel.iter().enumerate() {
        let expected = if frame == LATENCY_FRAMES {
            gain
        } else if frame == LATENCY_FRAMES + ECHO_FRAMES {
            0.5 * gain
        } else {
            0.0
        };
        assert_eq!(*sample, expected, "frame {frame}");
    }
}

#[test]
fn sibling_clap_instances_share_one_init_and_defer_deinit_until_the_last_drops() {
    let plugin = InstalledPlugin::create("clap-shared-siblings");
    let log = enable_lifecycle_log(&plugin);

    let first = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .expect("first sibling loads");
    let mut second = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Offline)
        .expect("second sibling loads");

    assert_eq!(
        read_lifecycle_events(&log),
        ["entry_init", "plugin_create", "plugin_create"],
        "opening a second instance from the same CLAP bundle must reuse the initialized module"
    );

    drop(first);

    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_create",
            "plugin_destroy",
        ],
        "dropping one sibling must destroy only its instance and never call clap_entry.deinit"
    );

    // Sibling 2 must still render cleanly with the entry active.
    let rendered = render_impulse(&mut second);
    assert_impulse_response(&rendered, GAIN_DEFAULT as f32);

    drop(second);

    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_create",
            "plugin_destroy",
            "plugin_destroy",
            "entry_deinit",
        ],
        "dropping the last sibling destroys it first, then runs clap_entry.deinit once, with no process-while-deinited"
    );
}

#[test]
fn reloading_a_clap_bundle_after_all_instances_drop_runs_init_again() {
    let plugin = InstalledPlugin::create("clap-reload-after-drop");
    let log = enable_lifecycle_log(&plugin);

    let first = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .expect("first load succeeds");
    drop(first);

    let mut second = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .expect("reload after drop succeeds");
    let rendered = render_impulse(&mut second);
    assert_impulse_response(&rendered, GAIN_DEFAULT as f32);
    drop(second);

    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_destroy",
            "entry_deinit",
            "entry_init",
            "plugin_create",
            "plugin_destroy",
            "entry_deinit",
        ]
    );
}

#[test]
fn failed_entry_init_does_not_call_deinit_or_poison_subsequent_loads() {
    let plugin = InstalledPlugin::create("clap-failed-init");
    let log = enable_lifecycle_log(&plugin);
    let fail_marker = PathBuf::from(format!("{}.fail-init", plugin.clap_path.display()));
    fs::write(&fail_marker, "").expect("fail marker should be creatable");

    let refused = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .err()
        .expect("refused entry_init must fail construction");
    assert!(matches!(refused, ClapError::EntryInitFailed), "{refused:?}");
    assert_eq!(
        read_lifecycle_events(&log),
        ["entry_init_refused"],
        "a refused entry_init must never call deinit"
    );

    fs::remove_file(&fail_marker).expect("fail marker should be removable");

    let recovered = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .expect("a subsequent load after init failure must not see a poisoned cache");
    drop(recovered);

    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init_refused",
            "entry_init",
            "plugin_create",
            "plugin_destroy",
            "entry_deinit",
        ]
    );
}

#[test]
fn a_failed_sibling_load_leaves_the_live_sibling_module_initialized() {
    let plugin = InstalledPlugin::create("clap-failed-sibling");
    let log = enable_lifecycle_log(&plugin);

    let mut live = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .expect("live sibling loads");
    let refused = plugin
        .clap(CLAP_HARD_REALTIME_PLUGIN_ID, ProcessMode::Offline)
        .err()
        .expect("hard-realtime class must refuse offline");
    assert!(
        matches!(refused, ClapError::RequiresRealtime { .. }),
        "{refused:?}"
    );

    // Live sibling must still be active and unaffected by the failed sibling load.
    let rendered = render_impulse(&mut live);
    assert_impulse_response(&rendered, GAIN_DEFAULT as f32);
    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_create",
            "plugin_destroy",
        ],
        "tearing down a failed sibling must not deinit the shared module"
    );

    drop(live);
    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_create",
            "plugin_destroy",
            "plugin_destroy",
            "entry_deinit",
        ]
    );
}

#[test]
fn in_process_metadata_scan_shares_the_live_clap_module_and_never_deinits_under_it() {
    let plugin = InstalledPlugin::create("clap-scan-while-live");
    let log = enable_lifecycle_log(&plugin);

    let mut live = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .expect("live instance loads");

    let descriptors = extract_clap_metadata(&plugin.clap_path).expect("descriptor scan succeeds");
    assert!(!descriptors.is_empty());

    let inspected = extract_clap_instance_metadata(&plugin.clap_path, CLAP_PLUGIN_ID)
        .expect("instance metadata scan succeeds");
    assert!(!inspected.parameters.is_empty());

    let rendered = render_impulse(&mut live);
    assert_impulse_response(&rendered, GAIN_DEFAULT as f32);

    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_create",
            "plugin_destroy",
        ],
        "metadata scans while an instance is live must neither re-init nor deinit the shared DSO"
    );

    drop(live);
    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_create",
            "plugin_destroy",
            "plugin_destroy",
            "entry_deinit",
        ]
    );
}

/// Unix atomic rename over a mapped DSO replaces the file in place with a new
/// `(dev, ino)` identity; Windows refuses `rename` over a mapped DLL with
/// `ERROR_ACCESS_DENIED`. Non-Unix size/mtime replacement semantics are covered
/// in `daw_plugin_host::clap_module::tests`.
#[cfg(unix)]
#[test]
fn replacing_a_clap_binary_while_an_instance_is_live_is_refused_until_all_instances_drop() {
    let plugin = InstalledPlugin::create("clap-replaced-while-live");
    let log = enable_lifecycle_log(&plugin);

    let live = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .expect("initial load succeeds");

    // Atomic replace-by-rename simulating a mid-session plugin upgrade.
    let staged = plugin
        .clap_path
        .parent()
        .expect("clap path has a parent")
        .join("HarnessFx-staged.clap");
    fs::copy(&plugin.clap_path, &staged).expect("staging copy succeeds");
    fs::rename(&staged, &plugin.clap_path).expect("atomic rename replaces binary");

    let refused = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .err()
        .expect(
            "opening a replaced CLAP binary while a live instance holds the old build must fail",
        );
    assert!(
        matches!(refused, ClapError::SharedBuildOutdated { .. }),
        "{refused:?}"
    );

    drop(live);

    let reloaded = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .expect("once the old instance drops, the replaced CLAP binary loads fresh");
    drop(reloaded);

    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_destroy",
            "entry_deinit",
            "entry_init",
            "plugin_create",
            "plugin_destroy",
            "entry_deinit",
        ]
    );
}

#[test]
fn concurrent_real_dso_loads_and_drops_serialize_entry_init_and_deinit() {
    let plugin = InstalledPlugin::create("clap-concurrent-dso");
    let log = enable_lifecycle_log(&plugin);
    let clap_path = plugin
        .clap_path
        .to_str()
        .expect("clap path is UTF-8")
        .to_string();

    let mut handles = Vec::new();
    for _ in 0..4 {
        let clap_path = clap_path.clone();
        handles.push(std::thread::spawn(move || {
            for _ in 0..12 {
                let mut wrapper = daw_plugin_host::ClapWrapper::new_with_mode(
                    &clap_path,
                    CLAP_PLUGIN_ID,
                    support::SAMPLE_RATE,
                    ProcessMode::Realtime,
                )
                .expect("concurrent CLAP load succeeds");
                let rendered = render_impulse(&mut wrapper);
                assert_impulse_response(&rendered, GAIN_DEFAULT as f32);
                drop(wrapper);
            }
        }));
    }

    for handle in handles {
        handle.join().expect("worker thread must not panic");
    }

    let events = read_lifecycle_events(&log);
    assert!(
        !events.iter().any(|e| e == "concurrent_entry_transition"),
        "entry_init and entry_deinit must never overlap across threads: {events:?}"
    );
    assert!(
        !events.iter().any(|e| e == "deinit_while_live"),
        "entry_deinit must never run while any sibling instance is live: {events:?}"
    );
    assert!(
        !events.iter().any(|e| e == "process_while_deinited"),
        "no instance may process audio while the DSO entry is deinited: {events:?}"
    );
    let inits = events.iter().filter(|e| e.as_str() == "entry_init").count();
    let deinits = events
        .iter()
        .filter(|e| e.as_str() == "entry_deinit")
        .count();
    assert!(inits > 0, "at least one entry_init must have run");
    assert_eq!(
        inits, deinits,
        "every entry_init must be paired with exactly one entry_deinit: {events:?}"
    );
}

/// Strip a Windows `\\?\` verbatim prefix before appending `sub/..`, because
/// Win32 disables `..` normalization on verbatim paths (causing `canonicalize`
/// and `metadata` to fail with `NotFound`). On non-Windows targets returns the
/// path unchanged.
#[cfg(windows)]
fn non_verbatim_parent(parent: &Path) -> PathBuf {
    let raw = parent.to_str().expect("temp parent path is UTF-8");
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        parent.to_path_buf()
    }
}

#[cfg(not(windows))]
fn non_verbatim_parent(parent: &Path) -> PathBuf {
    parent.to_path_buf()
}

#[test]
fn distinct_path_spellings_of_the_same_clap_binary_share_one_module() {
    let plugin = InstalledPlugin::create("clap-canonical-path");
    let log = enable_lifecycle_log(&plugin);

    let first = plugin
        .clap(CLAP_PLUGIN_ID, ProcessMode::Realtime)
        .expect("canonical path loads");

    // Non-canonical spelling using an existing subdirectory + `..` traversal,
    // which resolves to the same binary on every OS (macOS, Linux, Windows).
    let parent = plugin.clap_path.parent().expect("clap path has a parent");
    let sub_dir = non_verbatim_parent(parent).join("sub");
    fs::create_dir_all(&sub_dir).expect("subdir should be creatable");
    let file_name = plugin
        .clap_path
        .file_name()
        .expect("clap path has a file name");
    let dotdot_path = sub_dir.join("..").join(file_name);
    assert_ne!(
        dotdot_path, plugin.clap_path,
        "non-canonical spelling must differ lexically from canonical path"
    );

    let mut second = daw_plugin_host::ClapWrapper::new_with_mode(
        dotdot_path.to_str().expect("dotdot path is UTF-8"),
        CLAP_PLUGIN_ID,
        support::SAMPLE_RATE,
        ProcessMode::Offline,
    )
    .expect("non-canonical sibling loads");

    #[cfg(unix)]
    let third = {
        let alias = parent.join("HarnessFxAlias.clap");
        std::os::unix::fs::symlink(&plugin.clap_path, &alias).expect("symlink should be creatable");
        let alias_log = PathBuf::from(format!("{}.lifecycle", alias.display()));
        std::os::unix::fs::symlink(&log, &alias_log).expect("log symlink should be creatable");
        daw_plugin_host::ClapWrapper::new_with_mode(
            alias.to_str().expect("alias path is UTF-8"),
            CLAP_PLUGIN_ID,
            support::SAMPLE_RATE,
            ProcessMode::Realtime,
        )
        .expect("symlinked sibling loads")
    };

    #[cfg(unix)]
    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_create",
            "plugin_create",
        ],
        "canonical, dotdot, and symlink paths to the same DSO must share one entry_init"
    );
    #[cfg(not(unix))]
    assert_eq!(
        read_lifecycle_events(&log),
        ["entry_init", "plugin_create", "plugin_create"],
        "canonical and dotdot paths to the same DSO must share one entry_init"
    );

    drop(first);
    #[cfg(unix)]
    drop(third);

    // Remaining sibling opened through the non-canonical path must still render
    // cleanly with the shared entry active.
    let rendered = render_impulse(&mut second);
    assert_impulse_response(&rendered, GAIN_DEFAULT as f32);

    drop(second);

    #[cfg(unix)]
    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_create",
            "plugin_create",
            "plugin_destroy",
            "plugin_destroy",
            "plugin_destroy",
            "entry_deinit",
        ]
    );
    #[cfg(not(unix))]
    assert_eq!(
        read_lifecycle_events(&log),
        [
            "entry_init",
            "plugin_create",
            "plugin_create",
            "plugin_destroy",
            "plugin_destroy",
            "entry_deinit",
        ]
    );
}
