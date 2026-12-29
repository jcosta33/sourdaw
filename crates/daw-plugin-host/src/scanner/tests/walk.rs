use super::support::fs_fixture::{
    canonical, kept_and_planted_tree, link_directory, unique_temp_scan_root, walk,
};
#[cfg(windows)]
use crate::pinned_directory::EntryKind;
use crate::pinned_directory::{PinRefusal, PinnedDirectory};
use crate::scanner::format::detect_format_on;
use crate::scanner::limits::MAX_WALK_DEPTH;
use crate::scanner::walk::{scan_directory, scan_directory_bounded};
use crate::scanner::{BoundedScanErrors, PluginFormat};
use std::fs;
use std::path::Path;
use std::time::Instant;

#[test]
fn bounded_scan_errors_caps_stored_rows_and_skips_formatting_past_limit() {
    let mut errors = BoundedScanErrors::new(2);
    let mut formatted = 0usize;

    for index in 0..5 {
        errors.push(|| {
            formatted += 1;
            format!("row-{index}")
        });
    }

    assert_eq!(errors.reported(), &["row-0", "row-1"]);
    assert_eq!(errors.omitted(), 3);
    assert!(!errors.is_empty());
    assert_eq!(formatted, 2);

    let (reported, omitted) = errors.into_parts();
    assert_eq!(reported, vec!["row-0".to_string(), "row-1".to_string()]);
    assert_eq!(omitted, 3);
}

#[test]
fn scan_directory_bounded_caps_walk_errors_at_production_while_collecting_valid_candidates() {
    let temp_root = canonical(&{
        let root = unique_temp_scan_root("bounded-walk-errors");
        fs::create_dir_all(root.join("root1")).expect("root1 created");
        fs::create_dir_all(root.join("root2")).expect("root2 created");
        fs::create_dir_all(root.join("outside")).expect("outside created");
        root
    });
    let root1 = temp_root.join("root1");
    let root2 = temp_root.join("root2");
    let outside = temp_root.join("outside");
    fs::write(root1.join("Kept.clap"), b"kept").expect("kept fixture written");
    for index in 0..10 {
        link_directory(&outside, &root1.join(format!("Link{index:02}")));
    }
    for index in 0..4 {
        link_directory(&outside, &root2.join(format!("Link{index:02}")));
    }

    let mut candidates = Vec::new();
    let mut errors = BoundedScanErrors::new(3);
    let mut notices = Vec::new();
    let deadline = Instant::now() + std::time::Duration::from_secs(5);
    assert!(scan_directory_bounded(
        &PinnedDirectory::open(&root1).expect("root1 opens"),
        &mut candidates,
        &mut errors,
        &mut notices,
        (usize::MAX, deadline),
    ));
    assert_eq!(errors.reported().len(), 3);
    assert_eq!(errors.omitted(), 7);
    assert!(
        candidates.iter().any(
            |candidate| candidate.path.file_name().and_then(|n| n.to_str()) == Some("Kept.clap")
        ),
        "{candidates:?}"
    );

    assert!(scan_directory_bounded(
        &PinnedDirectory::open(&root2).expect("root2 opens"),
        &mut candidates,
        &mut errors,
        &mut notices,
        (usize::MAX, deadline),
    ));
    let _ = fs::remove_dir_all(&temp_root);

    assert_eq!(errors.reported().len(), 3);
    assert_eq!(errors.omitted(), 11);
}

/// The window between authorizing a root and walking it: the root is
/// swapped for a link to somewhere else once it is open. The walk lists
/// the folder it opened, not the link's target.
#[test]
fn a_root_swapped_for_a_link_after_it_is_opened_is_walked_as_opened() {
    let temp_root = kept_and_planted_tree("scanner-root-swap");
    let root = temp_root.join("root");
    let pinned = PinnedDirectory::open(&root).expect("the root opens");

    fs::rename(&root, temp_root.join("moved")).expect("root moved aside");
    link_directory(&temp_root.join("outside"), &root);
    let (names, errors) = walk(&pinned);
    let _ = fs::remove_dir_all(&temp_root);

    assert_eq!(names, vec!["Kept.clap".to_string()], "{errors:?}");
}

/// The same window one level down: a folder the walk has opened is
/// swapped for a link before the walk lists it.
#[test]
fn a_folder_swapped_for_a_link_after_it_is_opened_is_walked_as_opened() {
    let temp_root = kept_and_planted_tree("scanner-folder-swap");
    let root = temp_root.join("root");
    let pinned_root = PinnedDirectory::open(&root).expect("the root opens");
    let vendor = pinned_root
        .entries()
        .expect("the root lists")
        .map(|entry| entry.expect("the entry reads"))
        .find(|entry| entry.name == "Vendor")
        .expect("Vendor is listed");
    let pinned_vendor = pinned_root.open_child(&vendor).expect("Vendor opens");

    fs::rename(root.join("Vendor"), root.join("Moved")).expect("Vendor moved aside");
    link_directory(&temp_root.join("outside"), &root.join("Vendor"));
    let (names, errors) = walk(&pinned_vendor);
    let _ = fs::remove_dir_all(&temp_root);

    assert_eq!(names, vec!["Kept.clap".to_string()], "{errors:?}");
}

/// A link inside the root, in the platform's own form, is reported and
/// never descended into.
#[test]
fn a_directory_link_inside_the_root_is_skipped() {
    let temp_root = kept_and_planted_tree("scanner-inner-link");
    let root = temp_root.join("root");
    link_directory(&temp_root.join("outside"), &root.join("Linked"));

    let (names, errors) = walk(&PinnedDirectory::open(&root).expect("the root opens"));
    let _ = fs::remove_dir_all(&temp_root);

    assert_eq!(names, vec!["Kept.clap".to_string()], "{errors:?}");
    assert!(
        errors.iter().any(
            |error| error.starts_with("Skipping symlinked plugin path: ")
                && error.ends_with("Linked")
        ),
        "{errors:?}"
    );
}

/// A root reached through a link is refused when it is opened, whether
/// the link is its last component or one above it.
#[test]
fn a_root_reached_through_a_link_does_not_open() {
    let temp_root = kept_and_planted_tree("scanner-linked-root");
    link_directory(&temp_root.join("root"), &temp_root.join("link"));

    let at_the_link = PinnedDirectory::open(&temp_root.join("link"));
    let below_the_link = PinnedDirectory::open(&temp_root.join("link").join("Vendor"));
    let _ = fs::remove_dir_all(&temp_root);

    assert!(
        matches!(at_the_link, Err(PinRefusal::Link)),
        "{at_the_link:?}"
    );
    assert!(
        matches!(below_the_link, Err(PinRefusal::Link | PinRefusal::Moved)),
        "{below_the_link:?}"
    );
}

/// The walk holds every folder it is inside open, and a relative open
/// has no path-length ceiling, so nesting is bounded by depth instead.
#[test]
fn a_folder_nested_deeper_than_the_walk_descends_is_reported_and_not_entered() {
    let temp_root = unique_temp_scan_root("scanner-depth");
    let mut deepest = temp_root.join("root");
    for _ in 0..MAX_WALK_DEPTH {
        deepest = deepest.join("d");
    }
    fs::create_dir_all(deepest.join("d")).expect("nested tree created");
    fs::write(deepest.join("Shallow.clap"), b"at the limit").expect("plugin written");
    fs::write(deepest.join("d").join("Deep.clap"), b"past it").expect("plugin written");
    let temp_root = fs::canonicalize(&temp_root).expect("temp tree resolves");

    let (names, errors) =
        walk(&PinnedDirectory::open(&temp_root.join("root")).expect("the root opens"));
    let _ = fs::remove_dir_all(&temp_root);

    assert_eq!(names, vec!["Shallow.clap".to_string()], "{errors:?}");
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert!(
        errors[0].starts_with("Skipping plugin folder nested deeper than ")
            && errors[0].ends_with("d"),
        "{errors:?}"
    );
}

#[cfg(windows)]
#[test]
fn scan_directory_accepts_a_canonicalized_windows_root() {
    let temp_root = unique_temp_scan_root("scanner-canonical-windows-root");
    fs::create_dir_all(temp_root.join("Vendor")).expect("scan directory should exist");
    let root = fs::canonicalize(&temp_root).expect("scan root should resolve to a verbatim path");
    let plugin = root.join("Vendor").join("Fixture.clap");
    fs::write(&plugin, b"enumeration fixture").expect("fixture should be written");

    let mut candidates = Vec::new();
    let mut errors = Vec::new();
    let mut notices = Vec::new();
    scan_directory(&root, &mut candidates, &mut errors, &mut notices);
    let _ = fs::remove_dir_all(&temp_root);

    assert!(
        errors.is_empty(),
        "canonicalized root should scan: {errors:?}"
    );
    assert!(notices.is_empty(), "CLAP should be supported: {notices:?}");
    assert_eq!(candidates.len(), 1, "{candidates:?}");
    assert_eq!(candidates[0].path, plugin);
    assert_eq!(candidates[0].format, PluginFormat::Clap);
    assert_eq!(candidates[0].entry_kind, EntryKind::Other);
}

#[cfg(unix)]
#[test]
fn scan_directory_skips_symlinked_plugin_paths() {
    let temp_root = unique_temp_scan_root("scanner-symlink-plugin");
    let scan_root = temp_root.join("scan-root");
    let outside_root = temp_root.join("outside");
    let outside_plugin = outside_root.join("escape.clap");
    let symlinked_plugin = scan_root.join("escape.clap");
    std::fs::create_dir_all(&scan_root).expect("scan root should be created");
    std::fs::create_dir_all(&outside_root).expect("outside root should be created");
    std::fs::write(&outside_plugin, b"not a real clap plugin")
        .expect("outside plugin placeholder should be written");
    std::os::unix::fs::symlink(&outside_plugin, &symlinked_plugin)
        .expect("symlink should be created");

    let mut plugins = Vec::new();
    let mut errors = Vec::new();
    let mut notices = Vec::new();
    scan_directory(
        &canonical(&scan_root),
        &mut plugins,
        &mut errors,
        &mut notices,
    );
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(
        plugins.is_empty(),
        "scanner must not register symlinked plugin paths: {plugins:?}"
    );
    assert!(
        errors
            .iter()
            .any(|error| error.contains("Skipping symlinked plugin path")),
        "expected symlink skip error, got {errors:?}"
    );
}

#[cfg(unix)]
#[test]
fn scan_directory_skips_scan_roots_with_symlink_ancestors() {
    let temp_root = unique_temp_scan_root("scanner-symlink-root");
    let symlinked_scan_root = temp_root.join("scan-root");
    let outside_root = temp_root.join("outside");
    let outside_child = outside_root.join("Vendor");
    let outside_plugin = outside_child.join("escape.clap");
    std::fs::create_dir_all(&outside_child).expect("outside child should be created");
    std::fs::write(&outside_plugin, b"not a real clap plugin")
        .expect("outside plugin placeholder should be written");
    std::os::unix::fs::symlink(&outside_root, &symlinked_scan_root)
        .expect("scan root symlink should be created");

    let mut plugins = Vec::new();
    let mut errors = Vec::new();
    let mut notices = Vec::new();
    scan_directory(
        &symlinked_scan_root.join("Vendor"),
        &mut plugins,
        &mut errors,
        &mut notices,
    );
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(
        plugins.is_empty(),
        "scanner must not register plugins below symlinked scan roots: {plugins:?}"
    );
    assert!(
        errors
            .iter()
            .any(|error| error.contains("Skipping symlinked plugin path")),
        "expected symlink skip error, got {errors:?}"
    );
}

/// The walk applies the platform's single-file rule, and a bundle is one
/// candidate however its module file is named: the Windows module inside
/// a bundle's architecture directory is itself a regular file named with the
/// bundle's name and the VST3 extension, and collecting it beside its bundle
/// would list one plugin twice.
#[test]
fn scan_directory_collects_a_single_file_vst3_only_where_the_platform_ships_one() {
    let temp_root = std::env::current_dir()
        .expect("current directory should resolve")
        .join("target")
        .join(
            unique_temp_scan_root("scanner-single-file-vst3")
                .file_name()
                .expect("temp path should have a final component"),
        );
    let single_file = temp_root.join("Legacy.vst3");
    let bundle = temp_root.join("Bundled.vst3");
    let bundled_module_folder = bundle.join("Contents").join("x86_64-win");
    std::fs::create_dir_all(&bundled_module_folder).expect("bundle should be created");
    std::fs::write(bundled_module_folder.join("Bundled.vst3"), b"")
        .expect("bundled module should be written");
    std::fs::write(&single_file, b"").expect("single-file module should be written");
    let root = canonical(&temp_root);

    let mut plugins = Vec::new();
    let mut errors = Vec::new();
    let mut notices = Vec::new();
    scan_directory(&root, &mut plugins, &mut errors, &mut notices);
    let _ = std::fs::remove_dir_all(&temp_root);

    let mut collected = plugins
        .iter()
        .map(|candidate| candidate.path.clone())
        .collect::<Vec<_>>();
    collected.sort();
    let expected = if cfg!(target_os = "windows") {
        vec![root.join("Bundled.vst3"), root.join("Legacy.vst3")]
    } else {
        vec![root.join("Bundled.vst3")]
    };
    assert_eq!(collected, expected);
    assert!(errors.is_empty(), "{errors:?}");
}

/// An uppercase VST3 extension is one bundle candidate and the walk never
/// descends into it, so the inner module is not collected as a second,
/// single-file plugin.
///
/// Mutation this catches: matching the extension case-sensitively leaves
/// neither bundle collected on macOS and Linux, and collects the inner
/// module instead of the bundle on Windows.
#[test]
fn an_uppercase_bundle_extension_is_one_candidate_the_walk_does_not_enter() {
    let temp_root = std::env::current_dir()
        .expect("current directory should resolve")
        .join("target")
        .join(
            unique_temp_scan_root("scanner-uppercase-extension")
                .file_name()
                .expect("temp path should have a final component"),
        );
    let vst3 = temp_root.join("Upper.VST3");
    let module_folder = vst3.join("Contents").join("x86_64-win");
    std::fs::create_dir_all(&module_folder).expect("bundle should be created");
    std::fs::write(module_folder.join("Upper.vst3"), b"").expect("module should be written");
    let clap = temp_root.join("Upper.CLAP");
    std::fs::create_dir_all(&clap).expect("CLAP bundle should be created");
    let root = canonical(&temp_root);

    let mut plugins = Vec::new();
    let mut errors = Vec::new();
    let mut notices = Vec::new();
    scan_directory(&root, &mut plugins, &mut errors, &mut notices);
    let _ = std::fs::remove_dir_all(&temp_root);

    let mut collected = plugins
        .iter()
        .map(|candidate| (candidate.path.clone(), candidate.format))
        .collect::<Vec<_>>();
    collected.sort();
    assert_eq!(
        collected,
        vec![
            (root.join("Upper.CLAP"), PluginFormat::Clap),
            (root.join("Upper.VST3"), PluginFormat::Vst3)
        ]
    );
    assert!(errors.is_empty(), "{errors:?}");
}

/// With the Windows single-file rule on, an uppercase bundle directory is
/// still the bundle, which is what stops the walk entering it.
#[test]
fn extensions_match_regardless_of_case_on_every_platform_rule() {
    for single_file_vst3_is_a_module in [false, true] {
        for (name, is_dir, expected) in [
            ("X.VST3", true, Some(PluginFormat::Vst3)),
            ("X.Vst3", true, Some(PluginFormat::Vst3)),
            ("X.CLAP", true, Some(PluginFormat::Clap)),
            ("X.CLAP", false, Some(PluginFormat::Clap)),
            ("X.ClAp", false, Some(PluginFormat::Clap)),
            ("X.COMPONENT", true, Some(PluginFormat::AudioUnit)),
            ("X.VST", true, Some(PluginFormat::Vst2)),
            (
                "X.VST3",
                false,
                single_file_vst3_is_a_module.then_some(PluginFormat::Vst3),
            ),
            ("X.TXT", true, None),
        ] {
            assert_eq!(
                detect_format_on(Path::new(name), is_dir, single_file_vst3_is_a_module),
                expected,
                "{name} (dir: {is_dir}, single-file rule: {single_file_vst3_is_a_module})"
            );
        }
    }
}

#[test]
fn scan_candidate_bind_succeeds_unchanged_and_refuses_swapped_parent_or_replaced_entry() {
    let temp_root = canonical(&{
        let root = unique_temp_scan_root("candidate-bind");
        fs::create_dir_all(root.join("root").join("Vendor")).expect("vendor created");
        fs::create_dir_all(root.join("outside")).expect("outside created");
        root
    });
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    let kept = vendor.join("Kept.clap");
    let replaced = vendor.join("Replaced.clap");
    fs::write(&kept, b"kept").expect("kept written");
    fs::write(&replaced, b"replaced").expect("replaced written");
    fs::write(outside.join("New.clap"), b"new").expect("new written");
    fs::hard_link(&kept, outside.join("Kept.clap")).expect("hard link created");

    let mut candidates = Vec::new();
    let mut errors = BoundedScanErrors::new(usize::MAX);
    let mut notices = Vec::new();
    let pinned_root = PinnedDirectory::open(&root).expect("root opens");
    let deadline = Instant::now() + std::time::Duration::from_secs(5);
    assert!(scan_directory_bounded(
        &pinned_root,
        &mut candidates,
        &mut errors,
        &mut notices,
        (usize::MAX, deadline),
    ));
    drop(pinned_root);
    assert!(errors.is_empty(), "{errors:?}");
    candidates.sort();
    assert_eq!(candidates.len(), 2, "{candidates:?}");

    let kept_candidate = candidates[0].clone();
    let replaced_candidate = candidates[1].clone();
    assert!(kept_candidate.bind().is_ok());

    fs::rename(outside.join("New.clap"), &replaced).expect("replaced overwritten");
    assert!(matches!(replaced_candidate.bind(), Err(PinRefusal::Moved)));

    #[cfg(unix)]
    {
        fs::remove_file(&replaced).expect("replaced removed");
        std::os::unix::fs::symlink(outside.join("Kept.clap"), &replaced)
            .expect("replaced symlinked");
        assert!(matches!(replaced_candidate.bind(), Err(PinRefusal::Link)));
    }

    fs::rename(&vendor, temp_root.join("moved")).expect("vendor moved");
    fs::rename(&outside, &vendor).expect("outside moved into place");
    let parent_swap = kept_candidate.bind();
    let _ = fs::remove_dir_all(&temp_root);

    assert!(
        matches!(parent_swap, Err(PinRefusal::Moved)),
        "{parent_swap:?}"
    );
}
