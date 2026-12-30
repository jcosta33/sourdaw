//! Tests for pinned-directory identity, verification and refusal behavior.

use super::*;

fn unique_temp_root(test_name: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock should be after unix epoch")
        .as_nanos();
    let path = std::env::temp_dir().join(format!(
        "sourdaw-pinned-directory-{test_name}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&path).expect("temp root created");
    std::fs::canonicalize(&path).expect("temp root canonicalized")
}

#[test]
fn open_with_identity_succeeds_for_the_same_directory() {
    let temp = unique_temp_root("same-dir");
    let root = temp.join("root");
    std::fs::create_dir(&root).expect("root created");
    let dir = PinnedDirectory::open(&root).expect("root opens");
    let expected = dir.identity().expect("identity reads");
    drop(dir);

    let reopened = PinnedDirectory::open_with_identity(&root, expected);
    let is_same = reopened
        .as_ref()
        .is_ok_and(|opened| opened.identity().ok() == Some(expected));
    let _ = std::fs::remove_dir_all(&temp);

    assert!(is_same, "{reopened:?}");
}

#[test]
fn open_with_identity_refuses_a_different_real_directory_renamed_into_place() {
    let temp = unique_temp_root("replaced-dir");
    let root = temp.join("root");
    let replacement = temp.join("replacement");
    std::fs::create_dir(&root).expect("root created");
    std::fs::create_dir(&replacement).expect("replacement created");

    let dir = PinnedDirectory::open(&root).expect("root opens");
    let expected = dir.identity().expect("identity reads");
    drop(dir);

    std::fs::rename(&root, temp.join("moved")).expect("root moved aside");
    std::fs::rename(&replacement, &root).expect("replacement moved into place");

    let reopened = PinnedDirectory::open_with_identity(&root, expected);
    let _ = std::fs::remove_dir_all(&temp);

    assert!(matches!(reopened, Err(PinRefusal::Moved)), "{reopened:?}");
}

#[test]
fn inspect_and_verify_entry_distinguish_match_replacement_wrong_kind_missing_and_link() {
    let temp = unique_temp_root("verify-entry");
    let root = temp.join("root");
    let outside = temp.join("outside");
    std::fs::create_dir(&root).expect("root created");
    std::fs::create_dir(&outside).expect("outside created");
    std::fs::write(root.join("plugin.clap"), b"v1").expect("plugin written");
    std::fs::create_dir(root.join("bundle.clap")).expect("bundle dir created");
    std::fs::write(outside.join("replacement.clap"), b"v2").expect("replacement written");

    let dir = PinnedDirectory::open(&root).expect("root opens");
    let (file_kind, file_id) = dir
        .inspect_entry(std::ffi::OsStr::new("plugin.clap"))
        .expect("file inspects");
    assert_eq!(file_kind, EntryKind::Other);
    let (dir_kind, dir_id) = dir
        .inspect_entry(std::ffi::OsStr::new("bundle.clap"))
        .expect("bundle inspects");
    assert_eq!(dir_kind, EntryKind::Directory);

    assert!(dir
        .verify_entry(std::ffi::OsStr::new("plugin.clap"), file_kind, file_id)
        .is_ok());
    assert!(matches!(
        dir.verify_entry(
            std::ffi::OsStr::new("plugin.clap"),
            EntryKind::Directory,
            file_id
        ),
        Err(PinRefusal::NotADirectory)
    ));
    assert!(matches!(
        dir.verify_entry(
            std::ffi::OsStr::new("bundle.clap"),
            EntryKind::Other,
            dir_id
        ),
        Err(PinRefusal::Moved)
    ));
    assert!(matches!(
        dir.verify_entry(
            std::ffi::OsStr::new("missing.clap"),
            EntryKind::Other,
            file_id
        ),
        Err(PinRefusal::NotFound)
    ));

    std::fs::rename(outside.join("replacement.clap"), root.join("plugin.clap"))
        .expect("replacement renamed");
    assert!(matches!(
        dir.verify_entry(std::ffi::OsStr::new("plugin.clap"), file_kind, file_id),
        Err(PinRefusal::Moved)
    ));

    #[cfg(unix)]
    {
        std::fs::remove_file(root.join("plugin.clap")).expect("file removed");
        std::os::unix::fs::symlink(outside.join("target"), root.join("plugin.clap"))
            .expect("symlink created");
        let (link_kind, _) = dir
            .inspect_entry(std::ffi::OsStr::new("plugin.clap"))
            .expect("symlink inspects");
        assert_eq!(link_kind, EntryKind::Link);
        assert!(matches!(
            dir.verify_entry(std::ffi::OsStr::new("plugin.clap"), file_kind, file_id),
            Err(PinRefusal::Link)
        ));
    }

    let _ = std::fs::remove_dir_all(&temp);
}

#[test]
fn verify_relative_non_link_path_accepts_plain_nested_file_and_refuses_links_and_non_canonical()
{
    let temp = unique_temp_root("verify-rel-path");
    let root = temp.join("root");
    let nested = root.join("Contents").join("MacOS");
    let outside = temp.join("outside");
    std::fs::create_dir_all(&nested).expect("nested created");
    std::fs::create_dir_all(&outside).expect("outside created");
    std::fs::write(nested.join("Plugin"), b"module").expect("module written");
    std::fs::write(outside.join("Planted"), b"planted").expect("planted written");

    let dir = PinnedDirectory::open(&root).expect("root opens");
    assert!(dir
        .verify_relative_non_link_path(Path::new("Contents/MacOS/Plugin"))
        .is_ok());
    assert!(matches!(
        dir.verify_relative_non_link_path(Path::new("")),
        Err(PinRefusal::NotCanonical)
    ));
    assert!(matches!(
        dir.verify_relative_non_link_path(Path::new("Contents/../Contents/MacOS/Plugin")),
        Err(PinRefusal::NotCanonical)
    ));
    assert!(matches!(
        dir.verify_relative_non_link_path(Path::new("/abs/Plugin")),
        Err(PinRefusal::NotCanonical)
    ));

    #[cfg(unix)]
    {
        std::fs::remove_file(nested.join("Plugin")).expect("module removed");
        std::os::unix::fs::symlink(outside.join("Planted"), nested.join("Plugin"))
            .expect("module symlinked");
        assert!(matches!(
            dir.verify_relative_non_link_path(Path::new("Contents/MacOS/Plugin")),
            Err(PinRefusal::Link)
        ));

        std::fs::remove_dir_all(root.join("Contents")).expect("Contents removed");
        std::os::unix::fs::symlink(&outside, root.join("Contents"))
            .expect("Contents symlinked");
        assert!(matches!(
            dir.verify_relative_non_link_path(Path::new("Contents/MacOS/Plugin")),
            Err(PinRefusal::Link)
        ));
    }

    let _ = std::fs::remove_dir_all(&temp);
}

#[test]
fn open_child_named_and_inspect_entry_refuse_non_single_component_names() {
    let temp = unique_temp_root("single-component");
    let root = temp.join("root");
    std::fs::create_dir_all(root.join("sub").join("child")).expect("tree created");
    let dir = PinnedDirectory::open(&root).expect("root opens");

    for bad in ["", ".", "..", "sub/child", r"sub\child"] {
        let name = std::ffi::OsStr::new(bad);
        assert!(
            matches!(dir.open_child_named(name), Err(PinRefusal::NotCanonical)),
            "open_child_named should refuse {bad:?}"
        );
        assert!(
            matches!(dir.inspect_entry(name), Err(PinRefusal::NotCanonical)),
            "inspect_entry should refuse {bad:?}"
        );
    }

    let _ = std::fs::remove_dir_all(&temp);
}

#[test]
fn verify_optional_relative_non_link_path_allows_missing_and_non_links_and_refuses_links_and_dangling_links(
) {
    let temp = unique_temp_root("verify-optional-rel-path");
    let root = temp.join("root");
    let nested = root.join("Contents").join("MacOS");
    let outside = temp.join("outside");
    std::fs::create_dir_all(&nested).expect("nested created");
    std::fs::create_dir_all(&outside).expect("outside created");
    std::fs::write(nested.join("Plugin"), b"module").expect("module written");
    std::fs::write(outside.join("Planted"), b"planted").expect("planted written");

    let dir = PinnedDirectory::open(&root).expect("root opens");
    assert!(dir
        .verify_optional_relative_non_link_path(Path::new("Absent/MacOS/Plugin"))
        .is_ok());
    assert!(dir
        .verify_optional_relative_non_link_path(Path::new("Contents/MacOS/Missing"))
        .is_ok());
    assert!(dir
        .verify_optional_relative_non_link_path(Path::new("Contents/MacOS/Plugin"))
        .is_ok());
    assert!(matches!(
        dir.verify_optional_relative_non_link_path(Path::new("")),
        Err(PinRefusal::NotCanonical)
    ));
    assert!(matches!(
        dir.verify_optional_relative_non_link_path(Path::new(
            "Contents/../Contents/MacOS/Plugin"
        )),
        Err(PinRefusal::NotCanonical)
    ));
    assert!(matches!(
        dir.verify_optional_relative_non_link_path(Path::new("/abs/Plugin")),
        Err(PinRefusal::NotCanonical)
    ));

    #[cfg(unix)]
    {
        std::fs::remove_file(nested.join("Plugin")).expect("module removed");
        std::os::unix::fs::symlink(outside.join("Planted"), nested.join("Plugin"))
            .expect("module symlinked");
        assert!(matches!(
            dir.verify_optional_relative_non_link_path(Path::new("Contents/MacOS/Plugin")),
            Err(PinRefusal::Link)
        ));

        std::fs::remove_file(nested.join("Plugin")).expect("symlink removed");
        std::os::unix::fs::symlink(outside.join("DoesNotExist"), nested.join("Plugin"))
            .expect("dangling symlink created");
        assert!(matches!(
            dir.verify_optional_relative_non_link_path(Path::new("Contents/MacOS/Plugin")),
            Err(PinRefusal::Link)
        ));

        std::fs::remove_dir_all(root.join("Contents")).expect("Contents removed");
        std::os::unix::fs::symlink(&outside, root.join("Contents"))
            .expect("Contents symlinked");
        assert!(matches!(
            dir.verify_optional_relative_non_link_path(Path::new("Contents/MacOS/Plugin")),
            Err(PinRefusal::Link)
        ));
    }

    let _ = std::fs::remove_dir_all(&temp);
}
