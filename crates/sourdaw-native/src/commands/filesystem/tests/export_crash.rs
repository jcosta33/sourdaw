use super::super::refusals::ExportFileError;
use super::super::*;
use super::support::*;
use std::path::PathBuf;

#[test]
fn export_transactions_retained_lock_carrier_does_not_outlive_normal_disposal() {
    let dir = TempExportDir::create("retained-lock-disposal");
    let private = dir.path("private");
    let target = dir.path("picked.wav");
    std::fs::write(&target, b"original export").unwrap();
    let mut registry = ExportFileRegistry::open(&private).unwrap();
    let token = registry
        .begin(target.to_string_lossy().into_owned(), 1)
        .unwrap();
    registry.append(&token, b"intended export", 1).unwrap();
    let temp = registry.transactions[&token].record.temp.clone();
    let path = private.join("export-files.json");
    let bytes = std::fs::read(&path).unwrap();
    let key = registry.key;
    let carrier = registry._lock.file.try_clone().unwrap();

    let error = ExportFileRegistry::open(&private).err().unwrap();
    assert_eq!(std::fs::read(&temp).unwrap(), b"intended export");
    assert_eq!(std::fs::read(&target).unwrap(), b"original export");
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    assert_eq!(
        error.to_string(),
        "Streaming export is owned by another live native host"
    );

    drop(registry);
    assert_eq!(std::fs::read(&target).unwrap(), b"original export");
    assert!(
        !temp.exists(),
        "normal disposal must remove its staged file"
    );
    let disposed_bytes = std::fs::read(&path).unwrap();
    let manifest: ExportManifest = serde_json::from_slice(&disposed_bytes).unwrap();
    assert_eq!(manifest.version, EXPORT_MANIFEST_VERSION);
    assert!(manifest.records.is_empty());
    assert_eq!(
        manifest.authentication,
        export_manifest_mac(&key, manifest.version, &manifest.records).unwrap()
    );
    let successor = ExportFileRegistry::open(&private)
        .unwrap_or_else(|error| panic!("passive carrier retained disposed ownership: {error}"));
    assert!(successor.transactions.is_empty());
    drop(carrier);
    let error = ExportFileRegistry::open(&private).err().unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"original export");
    assert!(!temp.exists());
    assert_eq!(std::fs::read(&path).unwrap(), disposed_bytes);
    assert_eq!(
        error.to_string(),
        "Streaming export is owned by another live native host"
    );
    drop(successor);
    let next = ExportFileRegistry::open(&private).unwrap();
    assert!(next.transactions.is_empty());
}

#[test]
fn export_transactions_retained_lock_carrier_does_not_hide_stale_creation_recovery() {
    let dir = TempExportDir::create("retained-lock-creation");
    let private = dir.path("private");
    let target = dir.path("picked.wav");
    std::fs::write(&target, b"original export").unwrap();
    let mut registry = ExportFileRegistry::open(&private).unwrap();
    let token = registry
        .begin(target.to_string_lossy().into_owned(), 1)
        .unwrap();
    registry.append(&token, b"intended export", 1).unwrap();
    let mut record = registry.transactions[&token].record.clone();
    let temp = record.temp.clone();
    let path = private.join("export-files.json");
    let original_bytes = std::fs::read(&path).unwrap();
    let carrier = registry._lock.file.try_clone().unwrap();

    let error = ExportFileRegistry::open(&private).err().unwrap();
    assert_eq!(std::fs::read(&temp).unwrap(), b"intended export");
    assert_eq!(std::fs::read(&target).unwrap(), b"original export");
    assert_eq!(std::fs::read(&path).unwrap(), original_bytes);
    assert_eq!(
        error.to_string(),
        "Streaming export is owned by another live native host"
    );

    record.identity.as_mut().unwrap().created = Some(ExportFileCreationTime {
        seconds: 1,
        nanos: 0,
    });
    let records = vec![record];
    let manifest = ExportManifest {
        version: EXPORT_MANIFEST_VERSION,
        authentication: export_manifest_mac(&registry.key, EXPORT_MANIFEST_VERSION, &records)
            .unwrap(),
        records,
    };
    let bytes = serde_json::to_vec(&manifest).unwrap();
    // Preserve the real crash record while handing off its original owner.
    registry.initializing = true;
    drop(registry);
    std::fs::write(&path, &bytes).unwrap();

    let error = ExportFileRegistry::open(&private).err().unwrap();
    assert_eq!(std::fs::read(&temp).unwrap(), b"intended export");
    assert_eq!(std::fs::read(&target).unwrap(), b"original export");
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    assert_eq!(
        error.to_string(),
        "Cannot prove export temporary file identity after restart"
    );
    drop(carrier);
}

#[test]
fn export_transactions_invalid_key_preserves_crash_state_until_key_restored() {
    let dir = TempExportDir::create("recovery-key-length");
    let private = dir.path("private");
    let target = dir.path("picked.wav");
    std::fs::write(&target, b"original export").unwrap();
    let mut registry = ExportFileRegistry::open(&private).unwrap();
    let token = registry
        .begin(target.to_string_lossy().into_owned(), 1)
        .unwrap();
    registry.append(&token, b"intended export", 1).unwrap();
    let temp = registry.transactions[&token].record.temp.clone();
    let path = private.join("export-files.json");
    let bytes = std::fs::read(&path).unwrap();
    let key_path = private.join("export-files.key");
    let key = std::fs::read(&key_path).unwrap();
    assert_eq!(key.len(), 32);
    registry.initializing = true;
    drop(registry);
    std::fs::write(&key_path, &key[..31]).unwrap();

    let error = ExportFileRegistry::open(&private).err().unwrap();
    assert_eq!(std::fs::read(&temp).unwrap(), b"intended export");
    assert_eq!(std::fs::read(&target).unwrap(), b"original export");
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    assert_eq!(std::fs::read(&key_path).unwrap(), key[..31]);
    assert!(matches!(error, ExportFileError::InvalidKey));
    assert_eq!(error.to_string(), "Invalid export authentication key");

    std::fs::write(&key_path, &key).unwrap();
    let recovered = ExportFileRegistry::open(&private).unwrap();
    assert!(recovered.transactions.is_empty());
    assert!(!temp.exists());
    assert_eq!(std::fs::read(&target).unwrap(), b"original export");
    assert_eq!(std::fs::read(&key_path).unwrap(), key);
    let manifest: ExportManifest = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(manifest.version, EXPORT_MANIFEST_VERSION);
    assert!(manifest.records.is_empty());
    assert_eq!(
        manifest.authentication,
        export_manifest_mac(&recovered.key, manifest.version, &manifest.records).unwrap()
    );
}

#[test]
fn export_transactions_forged_manifest_is_refused_without_deleting_or_overwriting_it() {
    let dir = TempExportDir::create("forged");
    let private = dir.path("private");
    create_private_state_directory(&private).unwrap();
    let key: Vec<u8> = (0..32).collect();
    std::fs::write(private.join("export-files.key"), key).unwrap();
    let victim = dir.path("user.wav");
    std::fs::write(&victim, b"user file").unwrap();
    let record = ExportTempRecord {
        token: uuid::Uuid::new_v4().to_string(),
        target: victim.clone(),
        temp: victim.clone(),
        identity: None,
    };
    let forged = serde_json::to_vec(&ExportManifest {
        version: 1,
        records: vec![record],
        authentication: "0".repeat(64),
    })
    .unwrap();
    let manifest = private.join("export-files.json");
    std::fs::write(&manifest, &forged).unwrap();
    let error = ExportFileRegistry::open(&private).err().unwrap();
    assert!(error.to_string().contains("Unauthenticated"), "{error}");
    assert_eq!(std::fs::read(&victim).unwrap(), b"user file");
    assert_eq!(std::fs::read(&manifest).unwrap(), forged);
}

#[test]
fn export_transactions_crash_child() {
    let Ok(root) = std::env::var("SOURDAW_EXPORT_TEST_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    let stage = std::env::var("SOURDAW_EXPORT_TEST_STAGE").unwrap();
    let mut registry = ExportFileRegistry::open(&root.join("private")).unwrap();
    let target = root.join("destination.wav").canonicalize().unwrap();
    if stage == "before-create" || stage == "unproven-created" {
        let token = uuid::Uuid::new_v4().to_string();
        let temp = target.with_file_name(format!(".destination.wav.sourdaw-export-{token}.tmp"));
        registry.transactions.insert(
            token.to_string(),
            ExportFileTransaction {
                record: ExportTempRecord {
                    token,
                    target,
                    temp,
                    identity: None,
                },
                generation: 1,
                file: None,
                sealed: false,
            },
        );
        registry.persist().unwrap();
        if stage == "unproven-created" {
            let record = registry.transactions.values().next().unwrap();
            std::fs::write(&record.record.temp, b"unproved created entry").unwrap();
        }
    } else {
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 1)
            .unwrap();
        registry.append(&token, b"new completed audio", 1).unwrap();
        if stage == "no-created-time" {
            registry
                .transactions
                .get_mut(&token)
                .unwrap()
                .record
                .identity
                .as_mut()
                .unwrap()
                .created = None;
            registry.persist().unwrap();
        }
        if stage == "sealed" || stage == "renamed" {
            registry.seal(&token, 1).unwrap();
        }
        if stage == "renamed" {
            // The crash boundary between rename and removal of the exact manifest entry.
            let record = &registry.transactions[&token].record;
            std::fs::rename(&record.temp, &record.target).unwrap();
        }
    }
    std::process::exit(0); // Deliberately skips Drop, like a terminated native process.
}

#[test]
fn export_transactions_recover_exact_crash_leftovers_at_every_commit_boundary() {
    for stage in ["before-create", "appending", "sealed", "renamed"] {
        let dir = TempExportDir::create(stage);
        let target = dir.path("destination.wav");
        std::fs::write(&target, b"old completed audio").unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::filesystem::tests::export_crash::export_transactions_crash_child",
                "--nocapture",
            ])
            .env("SOURDAW_EXPORT_TEST_ROOT", &dir.root)
            .env("SOURDAW_EXPORT_TEST_STAGE", stage)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
        let registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
        assert!(registry.transactions.is_empty());
        assert!(temp_file_residue(&dir.root).is_empty(), "{stage}");
        let expected: &[u8] = if stage == "renamed" {
            b"new completed audio"
        } else {
            b"old completed audio"
        };
        assert_eq!(std::fs::read(target).unwrap(), expected, "{stage}");
    }
}

#[test]
fn export_transactions_crash_recovery_preserves_substituted_and_unproved_entries() {
    for stage in ["appending", "sealed", "unproven-created", "no-created-time"] {
        let dir = TempExportDir::create("recovery-identity");
        let target = dir.path("destination.wav");
        std::fs::write(&target, b"original export").unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::filesystem::tests::export_crash::export_transactions_crash_child",
                "--nocapture",
            ])
            .env("SOURDAW_EXPORT_TEST_ROOT", &dir.root)
            .env("SOURDAW_EXPORT_TEST_STAGE", stage)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
        let path = dir.path("private/export-files.json");
        let bytes = std::fs::read(&path).unwrap();
        let manifest: ExportManifest = serde_json::from_slice(&bytes).unwrap();
        let temp = &manifest.records[0].temp;
        let mut retained = None;
        if stage == "appending" || stage == "sealed" {
            // Ensure a different regular object even on filesystems that immediately reuse freed IDs.
            retained = Some(std::fs::File::open(temp).unwrap());
            std::fs::remove_file(temp).unwrap();
            std::fs::write(temp, b"unrelated replacement").unwrap();
        }
        let staged = std::fs::read(temp).unwrap();
        let error = ExportFileRegistry::open(&dir.path("private"))
            .err()
            .unwrap();
        assert!(error.to_string().contains("identity"), "{stage}: {error}");
        assert_eq!(std::fs::read(&target).unwrap(), b"original export");
        assert_eq!(std::fs::read(temp).unwrap(), staged);
        assert_eq!(std::fs::read(path).unwrap(), bytes);
        drop(retained);
    }
}

#[test]
fn export_transactions_recovery_requires_matching_recorded_creation_time() {
    let dir = TempExportDir::create("reused-object-id");
    let private = dir.path("private");
    let target = dir.path("picked.wav");
    std::fs::write(&target, b"original export").unwrap();
    let mut registry = ExportFileRegistry::open(&private).unwrap();
    let token = registry
        .begin(target.to_string_lossy().into_owned(), 1)
        .unwrap();
    registry.append(&token, b"intended export", 1).unwrap();
    let mut record = registry.transactions[&token].record.clone();
    let temp = record.temp.clone();
    record.identity.as_mut().unwrap().created = Some(ExportFileCreationTime {
        seconds: 1,
        nanos: 0,
    });
    let records = vec![record];
    let manifest = ExportManifest {
        version: EXPORT_MANIFEST_VERSION,
        authentication: export_manifest_mac(&registry.key, EXPORT_MANIFEST_VERSION, &records)
            .unwrap(),
        records,
    };
    let bytes = serde_json::to_vec(&manifest).unwrap();
    // Transfer the exact recovery state without letting Drop clean it as a live export.
    registry.initializing = true;
    drop(registry);
    let path = private.join("export-files.json");
    std::fs::write(&path, &bytes).unwrap();
    let error = ExportFileRegistry::open(&private).err().unwrap();
    assert!(error.to_string().contains("after restart"), "{error}");
    assert_eq!(std::fs::read(temp).unwrap(), b"intended export");
    assert_eq!(std::fs::read(target).unwrap(), b"original export");
    assert_eq!(std::fs::read(path).unwrap(), bytes);
}

#[test]
fn export_transactions_bind_the_trusted_app_state_generation() {
    let dir = TempExportDir::create("trusted-generation");
    let state = crate::state::AppState::default();
    state.begin_renderer_session();
    let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
    let token = registry
        .begin(
            dir.path("mix.wav").to_string_lossy().into_owned(),
            state.session_generation(),
        )
        .unwrap();
    state.begin_renderer_session();
    assert!(registry
        .append(&token, b"old renderer", state.session_generation())
        .unwrap_err()
        .to_string()
        .contains("Stale"));
    registry.abort_all().unwrap();
    assert!(registry.transactions.is_empty());
}
