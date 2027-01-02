use super::super::*;
use super::support::scan::*;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_scan_worker::ScanFailure;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use std::path::PathBuf;
use std::sync::Arc;

#[test]
fn scan_plugins_rejects_arbitrary_renderer_raw_path_without_grant() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let state = AppState::default();
    let scan_root = unique_temp_scan_root("raw-plugin-scan-path");
    std::fs::create_dir_all(&scan_root).expect("temp scan root should be created");

    let result = crate::block_on_test(scan_plugins(
        vec![scan_root.display().to_string()],
        false,
        None,
        &state,
    ))
    .expect("scan command should return policy errors in-band");
    let _ = std::fs::remove_dir_all(&scan_root);

    assert!(result.plugins.is_empty());
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains("Unauthorized plugin scan path")),
        "errors should reject the raw renderer path: {:?}",
        result.errors
    );

    let registry = state
        .plugin_registry
        .lock()
        .expect("plugin registry lock should be available");
    assert!(registry.is_empty());
}

/// The baseline the vetting must not tax: an unchanged file loads straight
/// from its registry entry, with no helper process.
///
/// Mutation this catches: treating every hit as changed — comparing
/// against a fingerprint taken from a different file than the scan's, or
/// adding a field to the fingerprint that moves without the plugin
/// changing — which spawns a scan worker on every load.
#[test]
fn an_unchanged_plugin_file_loads_without_a_rescan() {
    let plugins = LoadFixtureRoot::create("vetting-unchanged");
    let state = AppState::default();
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    let log = vetting_log();

    load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect("an unchanged plugin file must load");

    assert_eq!(
        *log.lock().expect("vetting log"),
        [("construct", published[0].path.clone())],
        "an unchanged file is constructed once, from its own path, with no rescan"
    );
}

/// The defect behind #6570: an in-memory registry hit went straight to the
/// loader with no look at the file, so a plugin rewritten since its scan was
/// opened in this process on the strength of the old file's descriptor.
///
/// Mutation this catches: returning the registry hit unvetted from
/// `resolve_registry_entry` — the construction then runs with no rescan
/// before it.
#[test]
fn a_plugin_file_changed_since_its_scan_is_rescanned_before_it_is_opened() {
    let plugins = LoadFixtureRoot::create("vetting-changed-length");
    let state = AppState::default();
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    let path = published[0].path.clone();
    std::fs::write(
        &path,
        "a longer plugin binary than the one that was scanned",
    )
    .expect("the plugin should be updated in place");
    let log = vetting_log();

    load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect("a changed plugin that rescans cleanly must load");

    assert_eq!(
        *log.lock().expect("vetting log"),
        [("rescan", path.clone()), ("construct", path.clone())],
        "the changed file is rescanned once, and only then constructed"
    );
    assert_eq!(
        state
            .plugin_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .expect("the rescanned row must be published")
            .name,
        "Rescanned Reverb",
        "the load proceeds with the rescanned entry, which replaced the stale one"
    );
}

/// A replacement made to look unchanged: same length, same modification
/// time, a different file renamed over the scanned one. Size and age alone
/// cannot see it; the file's identity does.
///
/// Mutation this catches: dropping `identity` from the fingerprint
/// comparison, which loads the replacement without a rescan.
#[test]
fn a_different_file_with_the_same_size_and_age_is_rescanned() {
    let plugins = LoadFixtureRoot::create("vetting-same-size-and-age");
    let state = AppState::default();
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    let path = PathBuf::from(&published[0].path);
    let original = std::fs::metadata(&path).expect("the scanned file is there");
    let original_modified = original.modified().expect("its mtime is readable");

    let replacement = path.with_extension("replacement");
    let same_length = vec![b'x'; original.len() as usize];
    std::fs::write(&replacement, same_length).expect("the replacement is written");
    std::fs::File::options()
        .write(true)
        .open(&replacement)
        .and_then(|file| file.set_modified(original_modified))
        .expect("the replacement's mtime is set to the original's");
    std::fs::rename(&replacement, &path).expect("the replacement is renamed over");

    let replaced = std::fs::metadata(&path).expect("the replacement is there");
    assert_eq!(
        (replaced.len(), replaced.modified().expect("mtime")),
        (original.len(), original_modified),
        "the replacement must match on size and age, or this test proves nothing"
    );

    let log = vetting_log();
    load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect("a replacement that rescans cleanly must load");

    assert_eq!(
        logged(&log, "rescan"),
        1,
        "a different file under the scanned name must be rescanned"
    );
}

/// A scanned plugin replaced by a symlink to a file the policy does not
/// cover is a load from outside the native-owned roots, and is refused
/// before anything is opened or scanned.
///
/// Mutation this catches: dropping the policy re-authorization from
/// `vet_registry_hit`. The symlink's target then fingerprints as a changed
/// file, and the rescan double is asked to read it.
#[cfg(unix)]
#[test]
fn a_plugin_replaced_by_a_symlink_outside_the_policy_is_refused() {
    let plugins = LoadFixtureRoot::create("vetting-symlink");
    let outside = LoadFixtureRoot::create("vetting-symlink-outside");
    let state = AppState::default();
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    let path = published[0].path.clone();
    let target = outside.plugin_file("/plugins/Elsewhere.clap");
    std::fs::remove_file(&path).expect("the scanned file is removed");
    std::os::unix::fs::symlink(&target, &path).expect("the symlink is created");
    let log = vetting_log();

    let error = load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect_err("a plugin symlinked outside the policy must not load");

    assert!(
        error.starts_with(&format!(
            "Plugin 'Plugin aaaa1111' will not be loaded from {path}:"
        )),
        "the refusal must name the plugin and the path, got: {error}"
    );
    assert!(
        log.lock().expect("vetting log").is_empty(),
        "nothing may be rescanned or constructed from a refused path"
    );
}

/// A changed hit whose rescan refuses records that refusal, exactly as a
/// miss does: the frontend re-asks on every transport start, and each ask
/// would otherwise be one more scan-worker child process.
///
/// Mutation this catches: rescanning a changed hit outside the per-key
/// claim, or leaving the stale rows in the registry and never recording
/// the refusal — either way the second load rescans again.
#[test]
fn a_changed_hit_whose_rescan_refuses_is_not_rescanned_again() {
    let plugins = LoadFixtureRoot::create("vetting-refusal-recorded");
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
    std::fs::write(
        &published[0].path,
        "a plugin that no longer declares itself",
    )
    .expect("the plugin should be updated in place");
    let log = vetting_log();

    let first = load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Err("no plugin declared".to_string())),
    )
    .expect_err("a changed plugin whose rescan refuses must not load");
    let second = load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Err("no plugin declared".to_string())),
    )
    .expect_err("a recorded refusal must still refuse");

    assert_eq!(logged(&log, "rescan"), 1, "the refusal is recorded once");
    assert_eq!(
        logged(&log, "construct"),
        0,
        "nothing refused is constructed"
    );
    assert_eq!(
        second, first,
        "the second load answers with the recorded refusal"
    );
}

/// Only the helper running out of time is inconclusive; every other
/// failure of the helper is something it found out about the file.
///
/// Mutation this catches: mapping every `ScanFailure` to a verdict, which
/// records a timeout against the plugin.
#[test]
fn only_a_helper_timeout_is_an_inconclusive_rescan() {
    assert!(matches!(
        RescanFailure::from(ScanFailure::TimedOut),
        RescanFailure::Inconclusive(_)
    ));
    for failure in [
        ScanFailure::ExitedUnsuccessfully {
            path: PathBuf::from("/plugins/Crashing.clap"),
        },
        ScanFailure::ResponseTampered {
            path: PathBuf::from("/plugins/Tampering.clap"),
        },
        ScanFailure::Refused("no descriptor".to_string()),
    ] {
        assert!(
            matches!(RescanFailure::from(failure), RescanFailure::Verdict(_)),
            "a failure other than a timeout is a verdict"
        );
    }
}

/// The defect behind #6685: a helper that ran out of time refused the
/// load and recorded the refusal, so every later load of that id answered
/// from it and the updated plugin stayed unloadable for the session.
///
/// Mutation this catches: settling an inconclusive rescan with
/// `attempt.refuse` — the second load then answers from the record and
/// never rescans — or dropping the changed hit's stale row, which the
/// registry assertion between the loads observes.
#[test]
fn a_changed_hit_whose_rescan_times_out_is_rescanned_on_the_next_load() {
    let plugins = LoadFixtureRoot::create("vetting-timeout-not-recorded");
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
    std::fs::write(&published[0].path, "a freshly updated plugin binary")
        .expect("the plugin should be updated in place");
    let log = vetting_log();

    let first = load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan_failing(&log, Err(a_helper_timeout())),
    )
    .expect_err("a check that did not finish must refuse this load");
    assert_eq!(
        state
            .plugin_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .map(|entry| entry.path.clone()),
        Some(published[0].path.clone()),
        "the changed hit's row stays, so the next load vets it as a hit again"
    );
    load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect("the next load must rescan again and load the plugin");

    assert!(
        first.contains("try loading it again") && !first.contains("moved, removed or replaced"),
        "the refusal must say the check did not finish, got: {first}"
    );
    assert_eq!(
        logged(&log, "rescan"),
        2,
        "a timeout records nothing, so the next load rescans"
    );
    assert_eq!(logged(&log, "construct"), 1);
}

/// Activation reruns on every transport start, so a helper that keeps
/// timing out must not cost a ten-second child process each time: one
/// retry, then the refusal is recorded like any other.
///
/// Mutation this catches: `inconclusive` recording nothing on the retry
/// too, or `claim_rescan` granting past the mark — the third load then
/// rescans.
#[test]
fn a_rescan_that_times_out_twice_is_recorded_and_not_tried_a_third_time() {
    let plugins = LoadFixtureRoot::create("vetting-timeout-bounded");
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
    std::fs::write(&published[0].path, "a freshly updated plugin binary")
        .expect("the plugin should be updated in place");
    let log = vetting_log();

    let loads: Vec<String> = (0..3)
        .map(|_| {
            load_vetted(
                &plugins,
                &state,
                &NoWindowHost,
                &log,
                recording_rescan_failing(&log, Err(a_helper_timeout())),
            )
            .expect_err("a check that never finishes must refuse every load")
        })
        .collect();

    assert_eq!(
        logged(&log, "rescan"),
        2,
        "one rescan and one retry; the third load answers from the record"
    );
    assert!(
        loads[0].contains("try loading it again"),
        "the first timeout invites a retry, got: {}",
        loads[0]
    );
    assert!(
        loads[1].contains("two attempts")
            && loads[1].contains("Rescan the folder")
            && !loads[1].contains("moved, removed or replaced"),
        "the second timeout says it timed out twice, got: {}",
        loads[1]
    );
    assert_eq!(
        loads[2], loads[1],
        "the third load gets the recorded refusal"
    );
}

/// A rescan that finishes clears what an earlier timeout earned, so the
/// next change to the file is a fresh case with its own retry.
///
/// Mutation this catches: `resolved` leaving the timeout mark in place,
/// which makes the later timeout the key's second and records it.
#[test]
fn a_rescan_that_finishes_clears_the_timeout_it_followed() {
    let plugins = LoadFixtureRoot::create("vetting-timeout-then-success");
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
    let path = published[0].path.clone();
    std::fs::write(&path, "the first update").expect("the plugin should be updated");
    let log = vetting_log();

    load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan_failing(&log, Err(a_helper_timeout())),
    )
    .expect_err("the first check does not finish");
    load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect("the retry finishes and loads");
    std::fs::write(&path, "a second, longer update to the plugin")
        .expect("the plugin should be updated again");
    let later = load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan_failing(&log, Err(a_helper_timeout())),
    )
    .expect_err("the new change's check does not finish either");
    load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect("the new change gets its own retry");

    assert!(
        later.contains("try loading it again"),
        "a timeout after a success is a first timeout, got: {later}"
    );
    assert_eq!(logged(&log, "rescan"), 4);
}

/// The same plugin's stale row must also still fail vetting after a
/// timeout, so the next load cannot be served the old descriptor.
///
/// Mutation this catches: refreshing the stale row's fingerprint on a
/// timeout, which lets the changed file load unchecked.
#[test]
fn a_timed_out_rescan_leaves_the_changed_file_unvetted() {
    let plugins = LoadFixtureRoot::create("vetting-timeout-stays-changed");
    let state = AppState::default();
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    std::fs::write(&published[0].path, "a freshly updated plugin binary")
        .expect("the plugin should be updated in place");
    let log = vetting_log();

    load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan_failing(&log, Err(a_helper_timeout())),
    )
    .expect_err("a check that did not finish must refuse this load");

    assert_eq!(
        logged(&log, "construct"),
        0,
        "a file whose check did not finish is never constructed"
    );
    assert!(
        state
            .plugin_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .is_some_and(|entry| entry.name != "Rescanned Reverb"),
        "nothing was published for a check that did not finish"
    );
}
