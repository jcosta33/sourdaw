//! Module cache file-fingerprint tests.

use super::support::*;
use super::*;

struct FixtureDirectory(PathBuf);

impl FixtureDirectory {
    fn new(test_name: &str) -> Self {
        let unique = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock should be after unix epoch")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "sourdaw-clap-module-{test_name}-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("fixture directory is creatable");
        Self(path)
    }

    fn write(&self, relative: &Path, contents: &[u8]) -> PathBuf {
        let path = self.0.join(relative);
        let parent = path.parent().expect("fixture file has a parent");
        fs::create_dir_all(parent).expect("fixture parent is creatable");
        fs::write(&path, contents).expect("fixture file is writable");
        path
    }

    fn replace(&self, path: &Path, contents: &[u8]) {
        let staged = self.0.join("staged-update");
        fs::write(&staged, contents).expect("staged build is writable");
        fs::rename(&staged, path).expect("staged build replaces the old one");
    }
}

impl Drop for FixtureDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn an_unchanged_module_file_is_shared() {
    let fixture = FixtureDirectory::new("unchanged-file");
    let module_file = fixture.write(Path::new("Fx.clap"), b"build 1");
    let cache =
        SharedModuleCache::<FakeModule<ModuleFileFingerprint>, ModuleFileFingerprint>::new();
    let loads = Arc::new(AtomicUsize::new(0));
    let make_load = || {
        let loads = Arc::clone(&loads);
        move || {
            loads.fetch_add(1, Ordering::SeqCst);
            Ok(FakePayload::empty())
        }
    };

    let first = open_fake(
        &cache,
        module_file.clone(),
        || module_file_fingerprint(&module_file),
        make_load(),
    )
    .expect("first loads");
    let second = open_fake(
        &cache,
        module_file.clone(),
        || module_file_fingerprint(&module_file),
        make_load(),
    )
    .expect("unchanged file shares module");

    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert!(Arc::ptr_eq(&first, &second));
}

#[test]
fn a_module_file_replaced_while_its_old_image_is_held_is_refused() {
    let fixture = FixtureDirectory::new("replaced-held");
    let module_file = fixture.write(Path::new("Fx.clap"), b"build 1");
    let cache =
        SharedModuleCache::<FakeModule<ModuleFileFingerprint>, ModuleFileFingerprint>::new();
    let loads = Arc::new(AtomicUsize::new(0));
    let unloads = Arc::new(AtomicUsize::new(0));
    let make_load = || {
        let loads = Arc::clone(&loads);
        let unloads = Arc::clone(&unloads);
        move || {
            loads.fetch_add(1, Ordering::SeqCst);
            Ok(FakePayload::with_drop(move || {
                unloads.fetch_add(1, Ordering::SeqCst);
            }))
        }
    };

    let old_build = open_fake(
        &cache,
        module_file.clone(),
        || module_file_fingerprint(&module_file),
        make_load(),
    )
    .expect("old build loads");
    fixture.replace(&module_file, b"build 2, rebuilt");

    let refusal = open_fake(
        &cache,
        module_file.clone(),
        || module_file_fingerprint(&module_file),
        make_load(),
    )
    .err()
    .expect("a replaced file must not be answered with the resident old image");

    assert!(
        matches!(&refusal, ClapModuleError::SharedBuildOutdated { key } if *key == module_file),
        "{refusal:?}"
    );
    assert_eq!(
        refusal.to_string(),
        format!(
            "An older build of {} is still loaded by another instance; remove those \
             instances or restart Sourdaw to load the updated plugin",
            module_file.display()
        )
    );
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert_eq!(unloads.load(Ordering::SeqCst), 0);
    drop(old_build);
    assert_eq!(unloads.load(Ordering::SeqCst), 1);
}

#[cfg(unix)]
#[test]
fn a_same_size_same_age_replacement_is_told_apart_by_file_identity() {
    let fixture = FixtureDirectory::new("replaced-same-size");
    let module_file = fixture.write(Path::new("Fx.clap"), b"build 1");
    let cache =
        SharedModuleCache::<FakeModule<ModuleFileFingerprint>, ModuleFileFingerprint>::new();
    let loads = Arc::new(AtomicUsize::new(0));
    let make_load = || {
        let loads = Arc::clone(&loads);
        move || {
            loads.fetch_add(1, Ordering::SeqCst);
            Ok(FakePayload::empty())
        }
    };

    let old_build = open_fake(
        &cache,
        module_file.clone(),
        || module_file_fingerprint(&module_file),
        make_load(),
    )
    .expect("old build loads");
    let original_modified = fs::metadata(&module_file)
        .and_then(|metadata| metadata.modified())
        .expect("original age is readable");
    let staged = fixture.write(Path::new("staged-update"), b"build 2");
    fs::File::options()
        .write(true)
        .open(&staged)
        .and_then(|file| file.set_modified(original_modified))
        .expect("replacement takes original age");
    fs::rename(&staged, &module_file).expect("replacement replaces original");

    let reopened = open_fake(
        &cache,
        module_file.clone(),
        || module_file_fingerprint(&module_file),
        make_load(),
    );
    assert!(
        matches!(reopened, Err(ClapModuleError::SharedBuildOutdated { .. })),
        "same-size same-age replacement must be detected via Unix dev+ino"
    );
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    drop(old_build);
}

#[test]
fn a_replaced_module_file_loads_fresh_once_the_old_image_is_released() {
    let fixture = FixtureDirectory::new("replaced-released");
    let module_file = fixture.write(Path::new("Fx.clap"), b"build 1");
    let cache =
        SharedModuleCache::<FakeModule<ModuleFileFingerprint>, ModuleFileFingerprint>::new();
    let loads = Arc::new(AtomicUsize::new(0));
    let make_load = || {
        let loads = Arc::clone(&loads);
        move || {
            loads.fetch_add(1, Ordering::SeqCst);
            Ok(FakePayload::empty())
        }
    };

    let old_build = open_fake(
        &cache,
        module_file.clone(),
        || module_file_fingerprint(&module_file),
        make_load(),
    )
    .expect("old build loads");
    fixture.replace(&module_file, b"build 2, rebuilt");
    drop(old_build);

    let new_build = open_fake(
        &cache,
        module_file.clone(),
        || module_file_fingerprint(&module_file),
        make_load(),
    )
    .expect("new build loads after old build drops");
    let shared = open_fake(
        &cache,
        module_file.clone(),
        || module_file_fingerprint(&module_file),
        make_load(),
    )
    .expect("new build is now shared");

    assert_eq!(loads.load(Ordering::SeqCst), 2);
    assert!(Arc::ptr_eq(&new_build, &shared));
}
