//! Fresh-file quarantine verification and its refusal reasons..

use super::support::*;
use super::*;

#[cfg(unix)]
#[test]
fn quarantine_in_force_refuses_when_registry_file_is_unreadable() {
    use std::os::unix::fs::PermissionsExt;

    let test_root = TestRegistryRoot::create("registry-quarantine-in-force-unreadable");
    let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let scan_process = test_root.store();
    scan_process.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    scan_process.persist(&[]);

    let location = test_root.root.join(REGISTRY_FILE_NAME);
    fs::set_permissions(&location, fs::Permissions::from_mode(0o000))
        .expect("the registry should become unreadable");
    assert!(
        File::open(&location).is_err(),
        "the registry must be unreadable for this test to observe anything"
    );
    let refusal = session.quarantine_in_force(&plugin_path);
    fs::set_permissions(&location, fs::Permissions::from_mode(0o644))
        .expect("the registry should become readable again");

    let refusal = refusal.expect("an existing unreadable registry file must refuse the load");
    assert!(
        refusal.reason.contains("Cannot verify plugin quarantine"),
        "refusal should carry a distinct verification failure reason, got: {}",
        refusal.reason
    );
    assert!(
        refusal.reason.contains("cannot read"),
        "expected unreadable reason, got: {}",
        refusal.reason
    );
}

#[test]
fn quarantine_in_force_refuses_when_registry_file_is_malformed_or_missing_column() {
    let test_root = TestRegistryRoot::create("registry-quarantine-in-force-malformed");
    let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    let location = test_root.root.join(REGISTRY_FILE_NAME);

    fs::write(&location, b"{not valid json").expect("malformed JSON should write");
    let malformed = session
        .quarantine_in_force(&plugin_path)
        .expect("a malformed registry file must refuse the load");
    assert!(
        malformed.reason.contains("Cannot verify plugin quarantine"),
        "unexpected malformed reason: {}",
        malformed.reason
    );
    assert!(
        malformed.reason.contains("is malformed"),
        "expected malformed reason, got: {}",
        malformed.reason
    );

    fs::write(
        &location,
        format!(r#"{{"schema_version":{SCAN_REGISTRY_SCHEMA_VERSION},"entries":{{}}}}"#),
    )
    .expect("missing-quarantine JSON should write");
    let missing_col = session
        .quarantine_in_force(&plugin_path)
        .expect("a file missing the quarantine column must refuse the load");
    assert!(
        missing_col
            .reason
            .contains("Cannot verify plugin quarantine"),
        "unexpected missing-column reason: {}",
        missing_col.reason
    );
    assert!(
        missing_col
            .reason
            .contains("is missing the quarantine column"),
        "expected missing-column reason, got: {}",
        missing_col.reason
    );

    fs::write(
        &location,
        br#"{"schema_version":999,"entries":{},"quarantine":{}}"#,
    )
    .expect("wrong-schema JSON should write");
    let wrong_schema = session
        .quarantine_in_force(&plugin_path)
        .expect("a file with an unsupported schema version must refuse the load");
    assert!(
        wrong_schema
            .reason
            .contains("Cannot verify plugin quarantine"),
        "unexpected wrong-schema reason: {}",
        wrong_schema.reason
    );
    assert!(
        wrong_schema
            .reason
            .contains("uses unsupported schema version 999"),
        "expected wrong-schema reason, got: {}",
        wrong_schema.reason
    );
}

#[test]
fn quarantine_in_force_refuses_when_registry_file_is_oversized() {
    let test_root = TestRegistryRoot::create("registry-quarantine-in-force-oversized");
    let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    fs::write(
        &location,
        br#"{"schema_version":6,"entries":{},"quarantine":{}}"#,
    )
    .expect("registry file should write");

    let refusal = session
        .quarantine_in_force_within_byte_bound(&plugin_path, 8)
        .expect("an oversized registry file must refuse the load");
    assert!(
        refusal.reason.contains("Cannot verify plugin quarantine"),
        "unexpected oversized reason: {}",
        refusal.reason
    );
    assert!(
        refusal.reason.contains("exceeds the maximum registry size"),
        "oversized refusal should distinguish PastByteBound from Malformed, got: {}",
        refusal.reason
    );
}

#[test]
fn quarantine_in_force_falls_back_to_memory_when_registry_file_is_missing() {
    let test_root = TestRegistryRoot::create("registry-quarantine-in-force-missing");
    let quarantined_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let healthy_path = test_root.write_plugin_file("Healthy.clap", b"clap-bytes-2");
    let store = test_root.store();
    store.quarantine_failure(
        &quarantined_path,
        "Plugin scan helper timed out".to_string(),
        1,
    );
    store.persist(&[]);
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    fs::remove_file(&location).expect("registry file should be removed");

    let in_memory = store
        .quarantine_in_force(&quarantined_path)
        .expect("missing file should fall back to in-memory quarantine");
    assert_eq!(in_memory.reason, "Plugin scan helper timed out");
    assert!(
        store.quarantine_in_force(&healthy_path).is_none(),
        "missing file with no in-memory quarantine should allow load"
    );
}
