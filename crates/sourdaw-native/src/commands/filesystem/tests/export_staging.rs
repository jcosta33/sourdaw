use super::super::*;
use super::support::*;
use hound::WavSpec;

#[test]
fn export_transactions_stage_seal_commit_and_reject_stale_or_oversized_writes() {
    let dir = TempExportDir::create("transactions");
    let target = dir.path("mix.wav");
    std::fs::write(&target, b"previous file").unwrap();
    let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
    let token = registry
        .begin(target.to_string_lossy().into_owned(), 7)
        .unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"previous file");
    assert!(registry
        .append(&token, b"bad generation", 8)
        .unwrap_err()
        .to_string()
        .contains("Stale"));
    assert!(registry
        .append("unknown", b"bytes", 7)
        .unwrap_err()
        .to_string()
        .contains("Unknown"));
    assert!(registry
        .append(&token, &vec![0; MAX_EXPORT_CHUNK_BYTES + 1], 7)
        .unwrap_err()
        .to_string()
        .contains("1 MiB"));
    registry.append(&token, b"new ", 7).unwrap();
    registry.append(&token, b"audio", 7).unwrap();
    assert!(registry
        .commit(std::slice::from_ref(&token), 7)
        .unwrap_err()
        .to_string()
        .contains("not sealed"));
    registry.seal(&token, 7).unwrap();
    assert!(registry.append(&token, b"late", 7).is_err());
    assert!(registry.commit(std::slice::from_ref(&token), 8).is_err());
    assert_eq!(std::fs::read(&target).unwrap(), b"previous file");
    registry.commit(std::slice::from_ref(&token), 7).unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"new audio");
    registry.abort(std::slice::from_ref(&token)).unwrap();
    assert!(temp_file_residue(&dir.root).is_empty());
}

#[test]
fn export_transactions_keep_staging_private_from_other_native_writers() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    for route in ["bytes", "audio", "atomic", "wav", "transaction"] {
        for sealed in [false, true] {
            let dir = TempExportDir::create("private-staging");
            let external = TempAuthorityDir::create_external_sibling();
            let target = external.path("picked.wav");
            std::fs::write(&target, b"old committed audio").unwrap();
            grant_registry::with_grants_for_test(
                vec![FileGrant {
                    canonical: external.root.canonicalize().unwrap(),
                    mode: GrantMode::ReadWrite,
                    recursive: true,
                }],
                || {
                    let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
                    let token = registry
                        .begin(target.to_string_lossy().into_owned(), 1)
                        .unwrap();
                    registry.append(&token, b"intended audio", 1).unwrap();
                    if sealed {
                        registry.seal(&token, 1).unwrap();
                    }
                    let temp = registry.transactions[&token].record.temp.clone();
                    let unrelated = b"unrelated concurrent file";
                    let result = match route {
                        "bytes" => runtime.block_on(write_file_bytes(
                            temp.to_string_lossy().into_owned(),
                            unrelated,
                        )),
                        "audio" => runtime.block_on(write_audio_file(
                            temp.to_string_lossy().into_owned(),
                            unrelated.to_vec(),
                        )),
                        "atomic" => {
                            write_bytes_atomically(&temp, unrelated).map_err(|e| e.to_string())
                        }
                        "wav" => write_wav_atomically(
                            &temp,
                            WavSpec {
                                channels: 1,
                                sample_rate: 44100,
                                bits_per_sample: 16,
                                sample_format: hound::SampleFormat::Int,
                            },
                            |writer| writer.write_sample(123_i16).map_err(|e| e.to_string()),
                        )
                        .map_err(|e| e.to_string()),
                        "transaction" => {
                            let mut other =
                                ExportFileRegistry::open(&dir.path("other-private")).unwrap();
                            other
                                .begin(temp.to_string_lossy().into_owned(), 1)
                                .and_then(|other_token| {
                                    other.append(&other_token, unrelated, 1)?;
                                    other.seal(&other_token, 1)?;
                                    other.commit(&[other_token], 1)
                                })
                                .map_err(|e| e.to_string())
                        }
                        _ => unreachable!(),
                    };
                    assert_eq!(std::fs::read(&target).unwrap(), b"old committed audio");
                    if !sealed {
                        registry.seal(&token, 1).unwrap();
                    }
                    registry.commit(std::slice::from_ref(&token), 1).unwrap();
                    assert_eq!(
                        std::fs::read(&target).unwrap(),
                        b"intended audio",
                        "{route}, sealed={sealed}, write={result:?}"
                    );
                    assert!(
                        result.is_err(),
                        "{route} must refuse the native-only staging name"
                    );
                    assert!(temp_file_residue(&external.root).is_empty());
                },
            );
        }
    }
}

#[test]
fn export_transactions_reserve_staging_names_before_creation_and_through_aliases() {
    let dir = TempExportDir::create("staging-names");
    let token = uuid::Uuid::new_v4();
    let name = format!(".picked.wav.sourdaw-export-{token}.tmp");
    for spelling in [
        name.clone(),
        name.to_uppercase(),
        format!("{name}. "),
        name.replace("sourdaw", "ſourdaw"),
    ] {
        let path = dir.path(&spelling);
        assert!(
            resolve_writable_file_path(path.to_str().unwrap()).is_err(),
            "{spelling}"
        );
        assert!(
            write_bytes_atomically(&path, b"unowned").is_err(),
            "{spelling}"
        );
        assert!(resolve_writable_file_path(path.join("nested.wav").to_str().unwrap()).is_err());
        assert!(!path.exists());
    }
    // Ordinary atomic destinations remain usable beside the reserved namespace.
    for name in [
        "picked.wav",
        ".picked.wav.tmp",
        "picked.sourdaw-export-user.tmp",
    ] {
        let path = resolve_writable_file_path(dir.path(name).to_str().unwrap()).unwrap();
        write_bytes_atomically(&path, b"ordinary file").unwrap();
        assert_eq!(std::fs::read(path).unwrap(), b"ordinary file");
    }
    #[cfg(unix)]
    {
        let staging = dir.path(&name);
        std::fs::write(&staging, b"owned staging bytes").unwrap();
        let alias = dir.path("ordinary-alias.wav");
        std::os::unix::fs::symlink(&staging, &alias).unwrap();
        assert!(resolve_writable_file_path(alias.to_str().unwrap()).is_err());
        assert_eq!(std::fs::read(staging).unwrap(), b"owned staging bytes");
    }
}

#[test]
fn export_transactions_refuse_substituted_regular_file_at_commit() {
    let dir = TempExportDir::create("substituted-stage");
    let target = dir.path("picked.wav");
    std::fs::write(&target, b"old committed audio").unwrap();
    let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
    let token = registry
        .begin(target.to_string_lossy().into_owned(), 1)
        .unwrap();
    registry
        .append(&token, b"intended staged audio", 1)
        .unwrap();
    registry.seal(&token, 1).unwrap();
    let temp = registry.transactions[&token].record.temp.clone();
    std::fs::remove_file(&temp).unwrap();
    std::fs::write(&temp, b"unrelated replacement").unwrap();

    let result = registry.commit(std::slice::from_ref(&token), 1);
    assert!(
        result.is_err(),
        "Substitution must refuse commit; destination={:?}",
        std::fs::read(&target).unwrap()
    );
    assert_eq!(std::fs::read(&target).unwrap(), b"old committed audio");
    assert_eq!(std::fs::read(&temp).unwrap(), b"unrelated replacement");
    drop(registry);
    assert_eq!(std::fs::read(temp).unwrap(), b"unrelated replacement");
}

#[test]
fn export_transactions_preserve_substitutions_during_seal_abort_and_drop() {
    for sealed in [false, true] {
        let dir = TempExportDir::create("substitution-cleanup");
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
        let temp = registry.transactions[&token].record.temp.clone();
        std::fs::remove_file(&temp).unwrap();
        std::fs::write(&temp, b"unrelated replacement").unwrap();
        if !sealed {
            // Appending remains bound to the retained created object, never the replacement.
            registry.append(&token, b"more intended audio", 1).unwrap();
            assert!(registry
                .seal(&token, 1)
                .unwrap_err()
                .to_string()
                .contains("identity changed"));
        }
        assert!(registry.commit(std::slice::from_ref(&token), 1).is_err());
        assert!(registry
            .abort(std::slice::from_ref(&token))
            .unwrap_err()
            .to_string()
            .contains("identity changed"));
        assert_eq!(std::fs::read(&target).unwrap(), b"original export");
        assert_eq!(std::fs::read(&temp).unwrap(), b"unrelated replacement");
        drop(registry);
        assert_eq!(std::fs::read(&temp).unwrap(), b"unrelated replacement");
        let manifest = std::fs::read(dir.path("private/export-files.json")).unwrap();
        assert!(ExportFileRegistry::open(&dir.path("private")).is_err());
        assert_eq!(
            std::fs::read(dir.path("private/export-files.json")).unwrap(),
            manifest
        );
        assert_eq!(std::fs::read(temp).unwrap(), b"unrelated replacement");
    }
}
