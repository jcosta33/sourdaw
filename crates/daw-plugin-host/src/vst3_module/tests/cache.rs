use crate::vst3_module::cache::{module_file_fingerprint, shared_module};
use crate::vst3_module::tests::support::{
    fake_cache, fingerprint_cache, resident_cache, unchanged, FakeModule, FixtureDirectory,
    ResidentFakeModule,
};
use crate::vst3_module::ModuleError;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::Arc;

/// The whole point: a VST3 bundle's module is one shared library, and loading it a second
/// time runs its entry point again in the same address space.
#[test]
fn a_second_instance_of_one_bundle_shares_the_module_the_first_loaded() {
    let cache = fake_cache();
    let unloads = Arc::new(AtomicUsize::new(0));
    let loads = AtomicUsize::new(0);
    let load = || {
        loads.fetch_add(1, AtomicOrdering::SeqCst);
        Ok(Arc::new(FakeModule {
            unloads: Arc::clone(&unloads),
        }))
    };

    let first = shared_module(
        &cache,
        PathBuf::from("/plugins/Reverb.vst3"),
        unchanged,
        load,
    )
    .expect("the fake loads");
    let second = shared_module(
        &cache,
        PathBuf::from("/plugins/Reverb.vst3"),
        unchanged,
        load,
    )
    .expect("the fake loads");

    assert_eq!(loads.load(AtomicOrdering::SeqCst), 1);
    assert!(Arc::ptr_eq(&first, &second));
}

/// The other half of the same rule: dropping one instance must not unload
/// the image the other is still running from.
#[test]
fn releasing_one_holder_leaves_the_module_loaded_for_the_rest() {
    let cache = fake_cache();
    let unloads = Arc::new(AtomicUsize::new(0));
    let load = || {
        Ok(Arc::new(FakeModule {
            unloads: Arc::clone(&unloads),
        }))
    };

    let first = shared_module(
        &cache,
        PathBuf::from("/plugins/Reverb.vst3"),
        unchanged,
        load,
    )
    .expect("loads");
    let second = shared_module(
        &cache,
        PathBuf::from("/plugins/Reverb.vst3"),
        unchanged,
        load,
    )
    .expect("loads");

    drop(first);
    assert_eq!(
        unloads.load(AtomicOrdering::SeqCst),
        0,
        "the module was unloaded while another instance was still using it"
    );

    drop(second);
    assert_eq!(
        unloads.load(AtomicOrdering::SeqCst),
        1,
        "the last holder released and the image stayed resident"
    );
}

/// A released bundle loads again rather than resurrecting a dead entry.
#[test]
fn a_bundle_reopened_after_its_last_release_is_loaded_again() {
    let cache = fake_cache();
    let unloads = Arc::new(AtomicUsize::new(0));
    let loads = AtomicUsize::new(0);
    let load = || {
        loads.fetch_add(1, AtomicOrdering::SeqCst);
        Ok(Arc::new(FakeModule {
            unloads: Arc::clone(&unloads),
        }))
    };

    drop(
        shared_module(
            &cache,
            PathBuf::from("/plugins/Reverb.vst3"),
            unchanged,
            load,
        )
        .expect("the fake loads"),
    );
    let reopened = shared_module(
        &cache,
        PathBuf::from("/plugins/Reverb.vst3"),
        unchanged,
        load,
    )
    .expect("the fake loads");

    assert_eq!(loads.load(AtomicOrdering::SeqCst), 2);
    assert_eq!(Arc::strong_count(&reopened), 1);
}

#[test]
fn two_different_bundles_are_two_modules() {
    let cache = fake_cache();
    let unloads = Arc::new(AtomicUsize::new(0));
    let load = || {
        Ok(Arc::new(FakeModule {
            unloads: Arc::clone(&unloads),
        }))
    };

    let reverb = shared_module(
        &cache,
        PathBuf::from("/plugins/Reverb.vst3"),
        unchanged,
        load,
    )
    .expect("loads");
    let delay = shared_module(
        &cache,
        PathBuf::from("/plugins/Delay.vst3"),
        unchanged,
        load,
    )
    .expect("loads");

    assert!(!Arc::ptr_eq(&reverb, &delay));
}

/// A refused load leaves nothing behind, so the next attempt is a real
/// attempt rather than a replayed failure.
#[test]
fn a_bundle_that_failed_to_load_is_not_remembered_as_open() {
    let cache = fake_cache();

    let refused: Result<Arc<FakeModule>, ModuleError> = shared_module(
        &cache,
        PathBuf::from("/plugins/Broken.vst3"),
        unchanged,
        || {
            Err(ModuleError::ModuleRefusedInitialization {
                module: PathBuf::from("/plugins/Broken.vst3"),
            })
        },
    );

    assert!(matches!(
        refused,
        Err(ModuleError::ModuleRefusedInitialization { .. })
    ));
    assert!(cache
        .lock()
        .expect("uncontended")
        .get(Path::new("/plugins/Broken.vst3"))
        .is_none());
}

#[test]
fn an_unchanged_module_file_is_shared() {
    let fixture = FixtureDirectory::new("unchanged-file");
    let module_file = fixture.write(Path::new("Reverb.vst3/module"), b"build 1");
    let cache = fingerprint_cache();
    let unloads = Arc::new(AtomicUsize::new(0));
    let loads = AtomicUsize::new(0);
    let fingerprint = || module_file_fingerprint(&module_file);
    let load = || {
        loads.fetch_add(1, AtomicOrdering::SeqCst);
        Ok(Arc::new(FakeModule {
            unloads: Arc::clone(&unloads),
        }))
    };

    let first = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load)
        .expect("the fake loads");
    let second = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load)
        .expect("an unchanged file shares the resident module");

    assert_eq!(loads.load(AtomicOrdering::SeqCst), 1);
    assert!(Arc::ptr_eq(&first, &second));
}

/// The platform loader would hand back the resident image for this path,
/// so the only truthful answer while it is held is a refusal.
#[test]
fn a_module_file_replaced_while_its_old_image_is_held_is_refused() {
    let fixture = FixtureDirectory::new("replaced-held");
    let module_file = fixture.write(Path::new("Reverb.vst3/module"), b"build 1");
    let cache = fingerprint_cache();
    let unloads = Arc::new(AtomicUsize::new(0));
    let loads = AtomicUsize::new(0);
    let fingerprint = || module_file_fingerprint(&module_file);
    let load = || {
        loads.fetch_add(1, AtomicOrdering::SeqCst);
        Ok(Arc::new(FakeModule {
            unloads: Arc::clone(&unloads),
        }))
    };

    let old_build = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load)
        .expect("the fake loads");
    fixture.replace(&module_file, b"build 2, rebuilt");
    let reopened = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load);

    let refusal = reopened
        .err()
        .expect("a replaced file must not be answered with the resident old image");
    assert!(
        matches!(&refusal, ModuleError::SharedBuildOutdated { key } if *key == fixture.0.join("Reverb.vst3")),
        "{refusal:?}"
    );
    assert_eq!(
        refusal.to_string(),
        format!(
            "An older build of {} is still loaded by another instance; remove those \
             instances or restart Sourdaw to load the updated plugin",
            fixture.0.join("Reverb.vst3").display()
        ),
        "the refusal must say why and what to do"
    );
    assert_eq!(loads.load(AtomicOrdering::SeqCst), 1);
    assert_eq!(unloads.load(AtomicOrdering::SeqCst), 0);
    drop(old_build);
}

/// Size and age alone would read this replacement as the same file: only
/// the file's identity tells the new build from the resident one.
#[cfg(unix)]
#[test]
fn a_same_size_same_age_replacement_is_told_apart_by_file_identity() {
    use std::fs;

    let fixture = FixtureDirectory::new("replaced-same-size");
    let module_file = fixture.write(Path::new("Reverb.vst3/module"), b"build 1");
    let cache = fingerprint_cache();
    let unloads = Arc::new(AtomicUsize::new(0));
    let loads = AtomicUsize::new(0);
    let fingerprint = || module_file_fingerprint(&module_file);
    let load = || {
        loads.fetch_add(1, AtomicOrdering::SeqCst);
        Ok(Arc::new(FakeModule {
            unloads: Arc::clone(&unloads),
        }))
    };

    let old_build = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load)
        .expect("the fake loads");
    let original_modified = fs::metadata(&module_file)
        .and_then(|metadata| metadata.modified())
        .expect("the original's age is readable");
    let staged = fixture.write(Path::new("staged-update"), b"build 2");
    fs::File::options()
        .write(true)
        .open(&staged)
        .and_then(|file| file.set_modified(original_modified))
        .expect("the replacement takes the original's age");
    fs::rename(&staged, &module_file).expect("the replacement is renamed over the original");
    let replaced = fs::metadata(&module_file).expect("the replacement is readable");
    assert_eq!(replaced.len(), b"build 1".len() as u64);
    assert_eq!(
        replaced
            .modified()
            .expect("the replacement's age is readable"),
        original_modified
    );

    let reopened = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load);

    assert!(
        reopened.is_err(),
        "a new file with the old size and age must not share the resident image"
    );
    assert_eq!(loads.load(AtomicOrdering::SeqCst), 1);
    drop(old_build);
}

#[test]
fn a_replaced_module_file_loads_fresh_once_the_old_image_is_released() {
    let fixture = FixtureDirectory::new("replaced-released");
    let module_file = fixture.write(Path::new("Reverb.vst3/module"), b"build 1");
    let cache = fingerprint_cache();
    let unloads = Arc::new(AtomicUsize::new(0));
    let loads = AtomicUsize::new(0);
    let fingerprint = || module_file_fingerprint(&module_file);
    let load = || {
        loads.fetch_add(1, AtomicOrdering::SeqCst);
        Ok(Arc::new(FakeModule {
            unloads: Arc::clone(&unloads),
        }))
    };

    let old_build = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load)
        .expect("the fake loads");
    fixture.replace(&module_file, b"build 2, rebuilt");
    drop(old_build);
    let new_build = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load)
        .expect("with the old image released, the new build loads");
    let shared = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load)
        .expect("the new build is now the resident one");

    assert_eq!(loads.load(AtomicOrdering::SeqCst), 2);
    assert!(Arc::ptr_eq(&new_build, &shared));
}

/// Dropping the last holder does not unmap a non-discardable image, so the
/// platform loader would still answer this path with the old build: only a
/// restart can load the new one.
#[test]
fn a_resident_module_whose_file_is_replaced_after_its_last_release_is_refused() {
    let fixture = FixtureDirectory::new("resident-replaced");
    let module_file = fixture.write(Path::new("Reverb.vst3/module"), b"build 1");
    let cache = resident_cache();
    let loads = AtomicUsize::new(0);
    let fingerprint = || module_file_fingerprint(&module_file);
    let load = || {
        loads.fetch_add(1, AtomicOrdering::SeqCst);
        Ok(Arc::new(ResidentFakeModule))
    };

    drop(
        shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load)
            .expect("the fake loads"),
    );
    fixture.replace(&module_file, b"build 2, rebuilt");
    let reopened = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load);

    let refusal = reopened
        .err()
        .expect("a resident old image must not be answered as the new build");
    assert!(
        matches!(refusal, ModuleError::ResidentBuildOutdated { .. }),
        "{refusal:?}"
    );
    assert_eq!(
        refusal.to_string(),
        format!(
            "An older build of {} stays loaded for the rest of this session (the plugin \
             asks never to be unloaded); restart Sourdaw to load the updated plugin",
            fixture.0.join("Reverb.vst3").display()
        ),
        "the refusal must say only a restart helps"
    );
    assert_eq!(loads.load(AtomicOrdering::SeqCst), 1);
}

/// Entering a non-discardable image a second time is what the reopen must
/// not do: the cache keeps the module the first open loaded.
#[test]
fn an_unchanged_resident_module_is_reused_after_its_last_release_not_loaded_again() {
    let fixture = FixtureDirectory::new("resident-unchanged");
    let module_file = fixture.write(Path::new("Reverb.vst3/module"), b"build 1");
    let cache = resident_cache();
    let loads = AtomicUsize::new(0);
    let fingerprint = || module_file_fingerprint(&module_file);
    let load = || {
        loads.fetch_add(1, AtomicOrdering::SeqCst);
        Ok(Arc::new(ResidentFakeModule))
    };

    let first = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load)
        .expect("the fake loads");
    let first_address = Arc::as_ptr(&first) as usize;
    drop(first);
    let reopened = shared_module(&cache, fixture.0.join("Reverb.vst3"), fingerprint, load)
        .expect("an unchanged resident module opens again");

    assert_eq!(loads.load(AtomicOrdering::SeqCst), 1);
    assert_eq!(Arc::as_ptr(&reopened) as usize, first_address);
}

/// Opening another bundle sweeps released entries; a resident one must
/// survive that, because its image is still the one this path loads.
#[test]
fn a_resident_module_record_survives_the_sweep_another_bundle_runs() {
    let fixture = FixtureDirectory::new("resident-swept");
    let reverb_file = fixture.write(Path::new("Reverb.vst3/module"), b"build 1");
    let delay_file = fixture.write(Path::new("Delay.vst3/module"), b"delay");
    let cache = resident_cache();
    let reverb_loads = AtomicUsize::new(0);
    let reverb_fingerprint = || module_file_fingerprint(&reverb_file);
    let load_reverb = || {
        reverb_loads.fetch_add(1, AtomicOrdering::SeqCst);
        Ok(Arc::new(ResidentFakeModule))
    };

    drop(
        shared_module(
            &cache,
            fixture.0.join("Reverb.vst3"),
            reverb_fingerprint,
            load_reverb,
        )
        .expect("the fake loads"),
    );
    let _delay = shared_module(
        &cache,
        fixture.0.join("Delay.vst3"),
        || module_file_fingerprint(&delay_file),
        || Ok(Arc::new(ResidentFakeModule)),
    )
    .expect("a second bundle loads, sweeping released entries");
    fixture.replace(&reverb_file, b"build 2, rebuilt");
    let reopened = shared_module(
        &cache,
        fixture.0.join("Reverb.vst3"),
        reverb_fingerprint,
        load_reverb,
    );

    assert!(
        reopened.is_err(),
        "the sweep must not forget that the old build stays resident"
    );
    assert_eq!(reverb_loads.load(AtomicOrdering::SeqCst), 1);
}
