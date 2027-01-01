use super::super::*;
use super::support::scan::*;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_registry_store::RescanClaim;
use crate::host::plugin_scan_policy::PluginScanPolicy;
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

#[test]
fn a_stale_hit_adopts_the_moved_row_a_sibling_scan_wrote_and_loads_on_first_attempt() {
    let fixture = PersistedRegistryFixture::create("activation-stale-hit-adopts-moved");
    let old_path = fixture.write_plugin_file("OldReverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &old_path);
    let session_registry = Mutex::new(HashMap::new());
    let session = fixture.store();
    session.hydrate_into(&session_registry, &fixture.scan_policy());

    let new_path = fixture.root.join("plugins").join("NewReverb.clap");
    std::fs::rename(&old_path, &new_path).expect("bundle should move within scan root");
    fixture.persist("aaaa1111", &new_path);

    let rescans = std::cell::Cell::new(0);
    let vetted = resolve_registry_entry(
        &session_registry,
        &session,
        &fixture.scan_policy(),
        "aaaa1111",
        counting_rescan(&rescans),
    )
    .expect("a stale hit must adopt the moved row written by a sibling scan");

    assert_eq!(vetted.entry.path, new_path.display().to_string());
    assert_eq!(
        rescans.get(),
        0,
        "adopting a valid moved row must load on first attempt without rescanning"
    );
}

#[test]
fn a_stale_hit_adopts_a_moved_row_when_the_old_root_is_no_longer_authorized() {
    let fixture = PersistedRegistryFixture::create("activation-stale-hit-revoked-old-root");
    let old_root = fixture.root.join("plugins");
    let new_root = fixture.root.join("plugins-new");
    std::fs::create_dir_all(&new_root).expect("new plugin root should be created");

    let old_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &old_path);
    let both_roots = PluginScanPolicy::with_allowed_roots(vec![old_root, new_root.clone()]);
    let session_registry = Mutex::new(HashMap::new());
    let session = fixture.store();
    session.hydrate_into(&session_registry, &both_roots);

    let new_path = new_root.join("Reverb.clap");
    std::fs::rename(&old_path, &new_path).expect("bundle should move to new root");
    fixture.persist("aaaa1111", &new_path);

    let new_root_only = PluginScanPolicy::with_allowed_roots(vec![new_root]);
    let rescans = std::cell::Cell::new(0);
    let vetted = resolve_registry_entry(
        &session_registry,
        &session,
        &new_root_only,
        "aaaa1111",
        counting_rescan(&rescans),
    )
    .expect("a stale hit whose old root was revoked must adopt the authorized moved row");

    assert_eq!(vetted.entry.path, new_path.display().to_string());
    assert_eq!(
        rescans.get(),
        0,
        "adopting the authorized moved row must not rescan"
    );
}

#[test]
fn a_stale_hit_refuses_an_unauthorized_or_tampered_row_written_to_the_registry_file() {
    // (a) Unauthorized path outside the session's scan roots at a higher generation.
    let unauth_fixture = PersistedRegistryFixture::create("activation-stale-hit-unauth-row");
    let old_path = unauth_fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    unauth_fixture.persist("aaaa1111", &old_path);
    let session_registry = Mutex::new(HashMap::new());
    let session = unauth_fixture.store();
    session.hydrate_into(&session_registry, &unauth_fixture.scan_policy());
    std::fs::remove_file(&old_path).expect("old plugin should be removed");

    let outside_dir = unauth_fixture.root.join("outside");
    std::fs::create_dir_all(&outside_dir).expect("outside dir should be created");
    let outside_path = outside_dir.join("Reverb.clap");
    std::fs::write(&outside_path, b"clap-bytes").expect("outside plugin should be written");
    unauth_fixture.persist("aaaa1111", &outside_path);

    let rescans = std::cell::Cell::new(0);
    let unauth_err = resolve_registry_entry(
        &session_registry,
        &session,
        &unauth_fixture.scan_policy(),
        "aaaa1111",
        counting_rescan(&rescans),
    )
    .expect_err("an adopted row outside authorized scan roots must be refused");
    match unauth_err {
        PluginCommandError::NotAuthorized { path, .. } => {
            assert_eq!(path, outside_path.display().to_string());
        }
        other => panic!("expected NotAuthorized, got: {other}"),
    }
    assert_eq!(
        rescans.get(),
        0,
        "an unauthorized adopted row must not trigger a rescan"
    );

    // (b) Authorized moved path whose bytes on disk were tampered with after the sibling scan.
    let tamper_fixture = PersistedRegistryFixture::create("activation-stale-hit-tampered-row");
    let old_path = tamper_fixture.write_plugin_file("OldReverb.clap", b"clap-bytes");
    tamper_fixture.persist("aaaa1111", &old_path);
    let session_registry = Mutex::new(HashMap::new());
    let session = tamper_fixture.store();
    session.hydrate_into(&session_registry, &tamper_fixture.scan_policy());

    let new_path = tamper_fixture.root.join("plugins").join("NewReverb.clap");
    std::fs::rename(&old_path, &new_path).expect("bundle should move within scan root");
    tamper_fixture.persist("aaaa1111", &new_path);
    std::fs::write(&new_path, b"tampered-bytes-different-length")
        .expect("moved plugin should be tampered");

    let rescans = std::cell::Cell::new(0);
    let tamper_rescan = |_format: &str, _path: &Path, _plugin_id: &str, _descriptor_id: &str| {
        rescans.set(rescans.get() + 1);
        Err(RescanFailure::Verdict(
            "tampered binary refused".to_string(),
        ))
    };
    let tamper_err = resolve_registry_entry(
        &session_registry,
        &session,
        &tamper_fixture.scan_policy(),
        "aaaa1111",
        tamper_rescan,
    )
    .expect_err("a moved row tampered on disk must be refused")
    .to_string();
    assert!(
        tamper_err.contains(&new_path.display().to_string()),
        "refusal should reference the adopted tampered path Q, got: {tamper_err}"
    );
    assert_eq!(
        rescans.get(),
        1,
        "tampered moved row should trigger one bounded rescan"
    );
    assert!(
        !session_registry
            .lock()
            .expect("registry lock")
            .contains_key("aaaa1111"),
        "stale OldReverb.clap row must be removed on refusal"
    );
    let second_tamper_err = resolve_registry_entry(
        &session_registry,
        &session,
        &tamper_fixture.scan_policy(),
        "aaaa1111",
        tamper_rescan,
    )
    .expect_err("second load of refused tampered row must answer from recorded refusal")
    .to_string();
    assert_eq!(
        second_tamper_err, tamper_err,
        "second load must return the recorded refusal"
    );
    assert_eq!(
        rescans.get(),
        1,
        "second load must not trigger another rescan"
    );
}

#[test]
fn a_stale_hit_does_not_load_a_moved_row_that_the_sibling_scan_quarantined() {
    let fixture = PersistedRegistryFixture::create("activation-stale-hit-moved-quarantined");
    let old_path = fixture.write_plugin_file("OldReverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &old_path);
    let session_registry = Mutex::new(HashMap::new());
    let session = fixture.store();
    session.hydrate_into(&session_registry, &fixture.scan_policy());

    let new_path = fixture.root.join("plugins").join("NewReverb.clap");
    std::fs::rename(&old_path, &new_path).expect("bundle should move within scan root");
    fixture.persist("aaaa1111", &new_path);
    let scan_process = fixture.store();
    scan_process.quarantine_failure(&new_path, "Plugin scan helper timed out".to_string(), 1);
    scan_process.persist(&[]);

    let rescans = std::cell::Cell::new(0);
    let error = resolve_registry_entry(
        &session_registry,
        &session,
        &fixture.scan_policy(),
        "aaaa1111",
        counting_rescan(&rescans),
    )
    .expect_err("a moved row quarantined by the sibling scan must not load")
    .to_string();

    assert_eq!(
        error,
        quarantined_refusal("Vendor Reverb", &new_path, "Plugin scan helper timed out")
    );
    assert_eq!(rescans.get(), 0, "no helper runs for a quarantined binary");
}
