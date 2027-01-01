use super::super::*;
use super::support::*;

#[test]
fn export_transactions_missing_staging_never_commits_and_remains_cancellable() {
    for sealed in [false, true] {
        let dir = TempExportDir::create("missing-staging");
        let target = dir.path("picked.wav");
        std::fs::write(&target, b"original export").unwrap();
        let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 1)
            .unwrap();
        registry.append(&token, b"intended export", 1).unwrap();
        if sealed {
            registry.seal(&token, 1).unwrap();
        }
        std::fs::remove_file(&registry.transactions[&token].record.temp).unwrap();
        if !sealed {
            assert!(registry
                .seal(&token, 1)
                .unwrap_err()
                .to_string()
                .contains("missing"));
        }
        assert!(registry.commit(std::slice::from_ref(&token), 1).is_err());
        registry.abort(std::slice::from_ref(&token)).unwrap();
        assert!(registry.transactions.is_empty());
        assert_eq!(std::fs::read(target).unwrap(), b"original export");
        drop(registry);
        assert!(ExportFileRegistry::open(&dir.path("private")).is_ok());
    }
}

#[test]
fn export_transactions_live_identity_does_not_require_creation_metadata() {
    for commit in [false, true] {
        let dir = TempExportDir::create("optional-creation-time");
        let target = dir.path("picked.wav");
        std::fs::write(&target, b"original export").unwrap();
        let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 1)
            .unwrap();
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
        registry.append(&token, b"intended export", 1).unwrap();
        registry.seal(&token, 1).unwrap();
        if commit {
            registry.commit(std::slice::from_ref(&token), 1).unwrap();
        } else {
            registry.abort(std::slice::from_ref(&token)).unwrap();
        }
        assert_eq!(
            std::fs::read(target).unwrap(),
            if commit {
                b"intended export"
            } else {
                b"original export"
            }
        );
        assert!(temp_file_residue(&dir.root).is_empty());
    }
}

#[cfg(unix)]
#[test]
fn export_transactions_preserve_a_substituted_symlink_and_its_target() {
    let dir = TempExportDir::create("symlink-substitution");
    let target = dir.path("picked.wav");
    let unrelated = dir.path("unrelated.wav");
    std::fs::write(&target, b"original export").unwrap();
    std::fs::write(&unrelated, b"unrelated audio").unwrap();
    let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
    let token = registry
        .begin(target.to_string_lossy().into_owned(), 1)
        .unwrap();
    registry.append(&token, b"intended export", 1).unwrap();
    registry.seal(&token, 1).unwrap();
    let temp = registry.transactions[&token].record.temp.clone();
    std::fs::remove_file(&temp).unwrap();
    std::os::unix::fs::symlink(&unrelated, &temp).unwrap();
    assert!(registry
        .commit(std::slice::from_ref(&token), 1)
        .unwrap_err()
        .to_string()
        .contains("symlink"));
    assert!(registry
        .abort(std::slice::from_ref(&token))
        .unwrap_err()
        .to_string()
        .contains("symlink"));
    drop(registry);
    assert!(std::fs::symlink_metadata(temp)
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(std::fs::read(target).unwrap(), b"original export");
    assert_eq!(std::fs::read(unrelated).unwrap(), b"unrelated audio");
}

#[test]
fn export_transactions_migrate_only_authenticated_empty_legacy_manifests() {
    for empty in [false, true] {
        let dir = TempExportDir::create("legacy-identity");
        let private = dir.path("private");
        let registry = ExportFileRegistry::open(&private).unwrap();
        let key = registry.key;
        drop(registry);
        let target = dir.path("picked.wav");
        std::fs::write(&target, b"original export").unwrap();
        let token = uuid::Uuid::new_v4().to_string();
        let temp = dir.path(&format!(".picked.wav.sourdaw-export-{token}.tmp"));
        std::fs::write(&temp, b"unproved legacy entry").unwrap();
        let records = if empty {
            Vec::new()
        } else {
            vec![ExportTempRecord {
                token,
                target: target.clone(),
                temp: temp.clone(),
                identity: None,
            }]
        };
        let legacy = ExportManifest {
            version: 1,
            authentication: export_manifest_mac(&key, 1, &records).unwrap(),
            records,
        };
        let bytes = serde_json::to_vec(&legacy).unwrap();
        let path = private.join("export-files.json");
        std::fs::write(&path, &bytes).unwrap();
        let result = ExportFileRegistry::open(&private);
        if empty {
            drop(result.unwrap());
            let migrated: ExportManifest =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            assert_eq!(migrated.version, EXPORT_MANIFEST_VERSION);
            assert!(ExportFileRegistry::open(&private).is_ok());
        } else {
            assert!(result.err().unwrap().to_string().contains("Legacy"));
            assert_eq!(std::fs::read(path).unwrap(), bytes);
        }
        assert_eq!(std::fs::read(target).unwrap(), b"original export");
        assert_eq!(std::fs::read(temp).unwrap(), b"unproved legacy entry");
    }
}

#[test]
fn export_transactions_commit_report_before_audio_on_manifest_failure() {
    let dir = TempExportDir::create("report-before-audio");
    let audio = dir.path("stem.wav");
    let report = dir.path("stem.wav.loudness.json");
    std::fs::write(&audio, b"old audio").unwrap();
    let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
    let audio_token = registry
        .begin(audio.to_string_lossy().into_owned(), 7)
        .unwrap();
    registry.append(&audio_token, b"new audio", 7).unwrap();
    registry.seal(&audio_token, 7).unwrap();
    let report_token = registry
        .begin(report.to_string_lossy().into_owned(), 7)
        .unwrap();
    registry.append(&report_token, b"new report", 7).unwrap();
    registry.seal(&report_token, 7).unwrap();

    // The report's rename succeeds, then persisting the manifest after it fails.
    std::fs::remove_file(&registry.manifest_path).unwrap();
    std::fs::create_dir(&registry.manifest_path).unwrap();
    assert!(registry
        .commit(&[report_token, audio_token.clone()], 7)
        .is_err());

    // Renames are not one transaction: the report is already published, and the audio
    // it describes never replaced the old file, which keeps its old bytes.
    assert_eq!(std::fs::read(&report).unwrap(), b"new report");
    assert_eq!(std::fs::read(&audio).unwrap(), b"old audio");

    // The unpublished audio stays staged and aborts without touching the old file.
    std::fs::remove_dir(&registry.manifest_path).unwrap();
    registry.abort(&[audio_token]).unwrap();
    assert_eq!(std::fs::read(&audio).unwrap(), b"old audio");
    assert!(temp_file_residue(&dir.root).is_empty());
}

#[test]
fn export_transactions_abort_and_drop_preserve_existing_files() {
    let dir = TempExportDir::create("abort");
    let target = dir.path("stem.flac");
    std::fs::write(&target, b"old stem").unwrap();
    {
        let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 1)
            .unwrap();
        registry.append(&token, b"partial", 1).unwrap();
        registry.abort_all().unwrap(); // Trusted renderer-replacement and shutdown use this route.
        assert_eq!(std::fs::read(&target).unwrap(), b"old stem");
        assert!(temp_file_residue(&dir.root).is_empty());
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 2)
            .unwrap();
        registry.append(&token, b"drop me", 2).unwrap();
    }
    assert_eq!(std::fs::read(&target).unwrap(), b"old stem");
    assert!(temp_file_residue(&dir.root).is_empty());
}

#[test]
fn export_transactions_recheck_the_real_grant_before_commit() {
    let dir = TempExportDir::create("grant-state");
    let external = TempAuthorityDir::create_external_sibling();
    let target = external.path("picked.wav");
    std::fs::write(&target, b"old granted file").unwrap();
    let canonical = target.canonicalize().unwrap();
    let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
    let token = grant_registry::with_grants_for_test(
        vec![FileGrant {
            canonical,
            mode: GrantMode::ReadWrite,
            recursive: false,
        }],
        || {
            registry
                .begin(target.to_string_lossy().into_owned(), 3)
                .unwrap()
        },
    );
    registry.append(&token, b"staged file", 3).unwrap();
    registry.seal(&token, 3).unwrap();
    grant_registry::with_grants_for_test(Vec::new(), || {
        assert!(registry
            .commit(std::slice::from_ref(&token), 3)
            .unwrap_err()
            .to_string()
            .contains("outside allowed"));
        assert!(registry
            .begin(
                external.path("unpicked.wav").to_string_lossy().into_owned(),
                3
            )
            .is_err());
    });
    assert_eq!(std::fs::read(&target).unwrap(), b"old granted file");
    registry.abort_all().unwrap();
}

#[test]
fn export_transactions_second_live_instance_cannot_recover_the_first() {
    let dir = TempExportDir::create("instance-lock");
    let private = dir.path("private");
    let mut first = ExportFileRegistry::open(&private).unwrap();
    let token = first
        .begin(dir.path("mix.mp3").to_string_lossy().into_owned(), 1)
        .unwrap();
    first.append(&token, b"live instance", 1).unwrap();
    let temp = first.transactions[&token].record.temp.clone();
    let error = ExportFileRegistry::open(&private).err().unwrap();
    assert!(error.to_string().contains("another live native host"));
    assert_eq!(std::fs::read(temp).unwrap(), b"live instance");
    first.abort_all().unwrap();
}
