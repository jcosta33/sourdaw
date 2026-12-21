use super::super::*;
use super::support::scan::*;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_registry_store::RescanClaim;
use daw_plugin_host::scanner::ScannedPlugin;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

/// A store as the next launch reads it: the quarantine a full scan wrote to
/// the file, which hydration reads back and which keeps the row from being
/// a registry hit.
fn quarantined_in_a_previous_launch(
    fixture: &PersistedRegistryFixture,
    plugin_path: &Path,
) -> PluginRegistryStore {
    let scanning_launch = fixture.store();
    scanning_launch.hydrate_into(&Mutex::new(HashMap::new()), &fixture.scan_policy());
    scanning_launch.quarantine_failure(plugin_path, "Plugin scan helper timed out".to_string(), 1);
    scanning_launch.persist(&[]);
    let next_launch = fixture.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &fixture.scan_policy());
    next_launch
}

/// A rescan double that counts its calls and would publish the plugin it
/// was handed, so a load that reaches it resolves.
fn counting_rescan(
    rescans: &std::cell::Cell<usize>,
) -> impl FnOnce(&str, &Path, &str, &str) -> Result<ScannedPlugin, RescanFailure> + '_ {
    move |format, path, plugin_id, descriptor_id| {
        rescans.set(rescans.get() + 1);
        Ok(ScannedPlugin {
            format: format.to_string(),
            path: path.display().to_string(),
            descriptor_id: descriptor_id.to_string(),
            ..scanned(plugin_id, descriptor_id, format)
        })
    }
}

/// A row quarantined when this process hydrated is a miss, and the miss is
/// refused as quarantined before any rescan: the crash can come from the
/// instance pass the targeted rescan never runs, so a descriptor read that
/// succeeds disproves nothing.
///
/// Mutation this catches: dropping the quarantine check before
/// `resolve_registry_entry_once`'s rescan claim, which rescans and loads.
#[test]
fn a_miss_on_a_row_quarantined_at_hydration_is_refused_without_a_rescan() {
    let fixture = PersistedRegistryFixture::create("activation-miss-quarantined");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    let store = quarantined_in_a_previous_launch(&fixture, &plugin_path);
    assert!(
        store.last_known_entry("aaaa1111").is_some(),
        "the row must be the last-known location, or the miss never reaches a rescan"
    );
    let rescans = std::cell::Cell::new(0);

    let error = resolve_registry_entry(
        &Mutex::new(HashMap::new()),
        &store,
        &fixture.scan_policy(),
        "aaaa1111",
        counting_rescan(&rescans),
    )
    .expect_err("a quarantined plugin must not load")
    .to_string();

    assert_eq!(
        error,
        quarantined_refusal(
            "Vendor Reverb",
            &plugin_path,
            "Plugin scan helper timed out"
        )
    );
    assert_eq!(rescans.get(), 0, "no helper runs for a quarantined binary");
    assert!(
        store.is_quarantined(&plugin_path).is_some(),
        "a refused load leaves the quarantine in force"
    );
}

/// A stale row the file quarantines after this process hydrated is
/// refused the same way: the quarantine is read from the file, not only
/// from what hydration saw.
///
/// Mutation this catches: answering the miss's quarantine check from this
/// process's hydrated view alone (`is_quarantined`), which rescans.
#[test]
fn a_miss_on_a_row_the_file_quarantines_after_hydration_is_refused_without_a_rescan() {
    let fixture = PersistedRegistryFixture::create("activation-miss-quarantined-elsewhere");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    std::fs::write(&plugin_path, b"clap-bytes-version-2")
        .expect("the plugin should be updated in place");
    let session_registry = Mutex::new(HashMap::new());
    let session = fixture.store();
    session.hydrate_into(&session_registry, &fixture.scan_policy());
    assert!(
        session_registry.lock().expect("registry lock").is_empty(),
        "the stale row must be a miss"
    );
    let scan_process = fixture.store();
    scan_process.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    scan_process.persist(&[]);
    let rescans = std::cell::Cell::new(0);

    let error = resolve_registry_entry(
        &session_registry,
        &session,
        &fixture.scan_policy(),
        "aaaa1111",
        counting_rescan(&rescans),
    )
    .expect_err("a plugin the file quarantines must not load")
    .to_string();

    assert_eq!(
        error,
        quarantined_refusal(
            "Vendor Reverb",
            &plugin_path,
            "Plugin scan helper timed out"
        )
    );
    assert_eq!(rescans.get(), 0, "no helper runs for a quarantined binary");
}

/// A row the scan process wrote after this one hydrated, for a binary it
/// also quarantined, is adopted as the last-known location only, and the
/// miss that follows is refused as quarantined.
///
/// Mutation this catches: dropping the file's quarantine from
/// `adopt_entry_written_elsewhere`'s check, which makes the row a hit;
/// or dropping the miss's quarantine check, which rescans and loads.
#[test]
fn a_row_adopted_from_the_file_with_its_quarantine_is_refused_without_a_rescan() {
    let fixture = PersistedRegistryFixture::create("activation-adopted-quarantined");
    let session_registry = Mutex::new(HashMap::new());
    let session = fixture.store();
    session.hydrate_into(&session_registry, &fixture.scan_policy());
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    let scan_process = fixture.store();
    scan_process.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    scan_process.persist(&[]);
    let rescans = std::cell::Cell::new(0);

    let error = resolve_registry_entry(
        &session_registry,
        &session,
        &fixture.scan_policy(),
        "aaaa1111",
        counting_rescan(&rescans),
    )
    .expect_err("a plugin the file quarantines must not load")
    .to_string();

    assert_eq!(
        error,
        quarantined_refusal(
            "Vendor Reverb",
            &plugin_path,
            "Plugin scan helper timed out"
        )
    );
    assert_eq!(rescans.get(), 0, "no helper runs for a quarantined binary");
    assert!(
        !session_registry
            .lock()
            .expect("registry lock")
            .contains_key("aaaa1111"),
        "a quarantined row is never adopted as a hit"
    );
    assert!(
        session.last_known_entry("aaaa1111").is_some(),
        "it is adopted as the last-known location"
    );
}

/// The issue's reproduction: a healthy row this session hydrated, then
/// quarantined by the scan process on the unchanged binary, is refused —
/// the matching fingerprint does not settle the hit.
///
/// Mutation this catches: dropping the quarantine check from
/// `vet_registry_hit`, which loads the binary that hung the helper.
#[test]
fn a_hit_the_scan_process_quarantines_after_hydration_is_refused() {
    let fixture = PersistedRegistryFixture::create("activation-hit-quarantined-elsewhere");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    let session_registry = Mutex::new(HashMap::new());
    let session = fixture.store();
    session.hydrate_into(&session_registry, &fixture.scan_policy());
    assert!(
        session_registry
            .lock()
            .expect("registry lock")
            .contains_key("aaaa1111"),
        "the healthy row must be a hit"
    );
    let scan_process = fixture.store();
    scan_process.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    scan_process.persist(&[]);
    let rescans = std::cell::Cell::new(0);

    let error = resolve_registry_entry(
        &session_registry,
        &session,
        &fixture.scan_policy(),
        "aaaa1111",
        counting_rescan(&rescans),
    )
    .expect_err("a hit the file quarantines must not load")
    .to_string();

    assert_eq!(
        error,
        quarantined_refusal(
            "Vendor Reverb",
            &plugin_path,
            "Plugin scan helper timed out"
        )
    );
    assert_eq!(rescans.get(), 0, "an unchanged file is never rescanned");
}

/// A hit whose file changed would take the targeted rescan; quarantined,
/// it is refused before the rescan is claimed, so no helper runs and no
/// verdict is recorded against the key.
///
/// Mutation this catches: dropping the quarantine check from
/// `vet_registry_hit`, which claims the rescan and publishes.
#[test]
fn a_changed_hit_the_scan_process_quarantines_is_refused_without_a_rescan() {
    let fixture = PersistedRegistryFixture::create("activation-changed-hit-quarantined");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    let session_registry = Mutex::new(HashMap::new());
    let session = fixture.store();
    session.hydrate_into(&session_registry, &fixture.scan_policy());
    std::fs::write(&plugin_path, b"clap-bytes-version-2")
        .expect("the plugin should be updated in place");
    let scan_process = fixture.store();
    scan_process.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    scan_process.persist(&[]);
    let rescans = std::cell::Cell::new(0);

    let error = resolve_registry_entry(
        &session_registry,
        &session,
        &fixture.scan_policy(),
        "aaaa1111",
        counting_rescan(&rescans),
    )
    .expect_err("a changed hit the file quarantines must not load")
    .to_string();

    assert_eq!(
        error,
        quarantined_refusal(
            "Vendor Reverb",
            &plugin_path,
            "Plugin scan helper timed out"
        )
    );
    assert_eq!(rescans.get(), 0, "no helper runs for a quarantined binary");
    assert!(
        matches!(session.claim_rescan("aaaa1111"), RescanClaim::Granted(_)),
        "the refusal claimed no rescan and recorded no verdict"
    );
}

/// The only route back: once a retry of quarantined plugins clears the
/// record in the file, the same session loads the plugin.
#[test]
fn a_hit_loads_again_once_the_file_clears_its_quarantine() {
    let fixture = PersistedRegistryFixture::create("activation-hit-quarantine-cleared");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    let session_registry = Mutex::new(HashMap::new());
    let session = fixture.store();
    session.hydrate_into(&session_registry, &fixture.scan_policy());
    let scan_process = fixture.store();
    scan_process.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    scan_process.persist(&[]);
    scan_process.clear_quarantine(&plugin_path);
    scan_process.persist(&[]);

    resolve_registry_entry(
        &session_registry,
        &session,
        &fixture.scan_policy(),
        "aaaa1111",
        |_format, path, _plugin_id, _descriptor_id| {
            panic!("an unchanged hit must load without rescanning {path:?}")
        },
    )
    .expect("a plugin whose quarantine was cleared loads");
}
