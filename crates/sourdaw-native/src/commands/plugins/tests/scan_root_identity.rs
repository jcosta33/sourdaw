use super::super::*;
use super::support::scan::*;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::state::AppState;
use daw_plugin_host::pinned_directory::PinRefusal;
use daw_plugin_host::pinned_directory::PinnedDirectory;
use daw_plugin_host::scanner;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

/// A link to a directory, in each platform's ordinary form: a symlink on
/// unix, a junction on Windows (made without the symlink privilege).
fn link_directory(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("directory symlink created");
    #[cfg(windows)]
    {
        // `mklink` takes the drive spelling, not the verbatim one.
        let plain = |path: &Path| {
            PathBuf::from(
                path.to_string_lossy()
                    .trim_start_matches(r"\\?\")
                    .to_string(),
            )
        };
        let status = std::process::Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(plain(link))
            .arg(plain(target))
            .status()
            .expect("cmd runs");
        assert!(status.success(), "junction {} created", link.display());
    }
}

/// A canonical temp tree holding `root/Vendor/Kept.clap` and, beside the
/// root, `outside/Planted.clap`.
fn kept_and_planted_tree(test_name: &str) -> PathBuf {
    let temp_root = created_temp_scan_root(test_name);
    std::fs::create_dir_all(temp_root.join("root").join("Vendor")).expect("root created");
    std::fs::create_dir_all(temp_root.join("outside")).expect("outside created");
    std::fs::write(
        temp_root.join("root").join("Vendor").join("Kept.clap"),
        b"kept",
    )
    .expect("kept fixture written");
    std::fs::write(temp_root.join("outside").join("Planted.clap"), b"planted")
        .expect("planted fixture written");
    temp_root
}

/// The candidate file names one walk of `root` finds, and its rows.
fn walked_names(root: &PinnedDirectory) -> (Vec<String>, Vec<String>) {
    let mut candidates = Vec::new();
    let mut errors = scanner::BoundedScanErrors::new(usize::MAX);
    let mut notices = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    let _ = scanner::scan_directory_bounded(
        root,
        &mut candidates,
        &mut errors,
        &mut notices,
        (MAX_SCAN_CANDIDATES, deadline),
    );
    let names = candidates
        .iter()
        .filter_map(|candidate| candidate.path.file_name())
        .map(|name| name.to_string_lossy().into_owned())
        .collect();
    (names, errors.into_parts().0)
}

/// The window between authorizing a root and walking it: the root is
/// swapped for a link to somewhere else once it is authorized. The walk
/// lists the folder authorization opened, not the link's target.
#[test]
fn a_root_swapped_for_a_link_after_it_is_authorized_is_walked_as_authorized() {
    let temp_root = kept_and_planted_tree("authorized-root-swap");
    let root = temp_root.join("root");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);
    let mut reported_errors = CandidateErrors::default();
    let (roots, mut errors) =
        authorize_scan_roots(&policy, vec![root.clone()], &mut reported_errors);
    errors.extend(reported_errors.into_entries());
    let authorized = roots.first().expect("the root is authorized");

    std::fs::rename(&root, temp_root.join("moved")).expect("root moved aside");
    link_directory(&temp_root.join("outside"), &root);
    let (names, walk_errors) = walked_names(authorized);
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(errors.is_empty(), "{errors:?}");
    assert_eq!(names, vec!["Kept.clap".to_string()], "{walk_errors:?}");
}

/// A real directory (not a link) renamed into the root's place between
/// authorization and open must be refused rather than opened as the root.
#[test]
fn a_real_directory_renamed_into_the_roots_place_between_authorization_and_open_is_refused() {
    let temp_root = kept_and_planted_tree("real-dir-swap-between-auth-and-open");
    let root = temp_root.join("root");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);

    let mut reported_errors = CandidateErrors::default();
    let (ranked, mut errors) =
        prepare_authorized_scan_roots(&policy, vec![root.clone()], &mut reported_errors);
    assert!(errors.is_empty(), "{errors:?}");
    assert!(
        reported_errors.errors.is_empty(),
        "{:?}",
        reported_errors.errors
    );
    assert_eq!(ranked.len(), 1);

    std::fs::rename(&root, temp_root.join("moved")).expect("root moved aside");
    std::fs::rename(temp_root.join("outside"), &root).expect("replacement moved into place");

    let opened = open_authorized_scan_roots(&policy, ranked, &mut errors, &mut reported_errors);
    errors.extend(reported_errors.into_entries());
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(opened.is_empty(), "{opened:?}");
    assert!(
        errors
            .iter()
            .any(|error| error.contains("it no longer resolves to the authorized folder")),
        "{errors:?}"
    );
}

/// A missing root that becomes a real directory between authorization and
/// open was not present when authorized and must be refused.
#[test]
fn an_absent_root_replaced_by_a_real_directory_before_open_is_refused() {
    let temp_root = kept_and_planted_tree("absent-dir-replaced-before-open");
    let missing = temp_root.join("missing");
    let policy = PluginScanPolicy::with_allowed_roots(vec![missing.clone()]);

    let mut reported_errors = CandidateErrors::default();
    let (ranked, mut errors) =
        prepare_authorized_scan_roots(&policy, vec![missing.clone()], &mut reported_errors);
    assert!(errors.is_empty(), "{errors:?}");
    assert!(
        reported_errors.errors.is_empty(),
        "{:?}",
        reported_errors.errors
    );
    assert_eq!(ranked.len(), 1);

    std::fs::rename(temp_root.join("outside"), &missing).expect("replacement moved into place");

    let opened = open_authorized_scan_roots(&policy, ranked, &mut errors, &mut reported_errors);
    errors.extend(reported_errors.into_entries());
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(opened.is_empty(), "{opened:?}");
    assert!(
        errors
            .iter()
            .any(|error| error.contains("it no longer resolves to the authorized folder")),
        "{errors:?}"
    );
}

/// The same window one level down: a folder the walk has opened is
/// swapped for a link before the walk lists it.
#[test]
fn a_folder_swapped_for_a_link_after_it_is_opened_is_walked_as_opened() {
    let temp_root = kept_and_planted_tree("opened-folder-swap");
    let root = temp_root.join("root");
    let pinned_root = PinnedDirectory::open(&root).expect("the root opens");
    let vendor = pinned_root
        .entries()
        .expect("the root lists")
        .map(|entry| entry.expect("the entry reads"))
        .find(|entry| entry.name == "Vendor")
        .expect("Vendor is listed");
    let pinned_vendor = pinned_root.open_child(&vendor).expect("Vendor opens");

    std::fs::rename(root.join("Vendor"), root.join("Moved")).expect("Vendor moved aside");
    link_directory(&temp_root.join("outside"), &root.join("Vendor"));
    let (names, errors) = walked_names(&pinned_vendor);
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(names, vec!["Kept.clap".to_string()], "{errors:?}");
}

/// A link inside an authorized root, in the platform's own form, is
/// reported and never descended into.
#[test]
fn a_directory_link_inside_an_authorized_root_is_skipped() {
    let temp_root = kept_and_planted_tree("authorized-inner-link");
    let root = temp_root.join("root");
    link_directory(&temp_root.join("outside"), &root.join("Linked"));

    let (names, errors) = walked_names(&PinnedDirectory::open(&root).expect("root opens"));
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(names, vec!["Kept.clap".to_string()], "{errors:?}");
    assert!(
        errors.iter().any(
            |error| error.starts_with("Skipping symlinked plugin path: ")
                && error.ends_with("Linked")
        ),
        "{errors:?}"
    );
}

/// A root reached through a link does not open, whether the link is its
/// last component or one above it.
#[test]
fn a_root_reached_through_a_link_does_not_open() {
    let temp_root = kept_and_planted_tree("linked-root-open");
    link_directory(&temp_root.join("root"), &temp_root.join("link"));

    let at_the_link = PinnedDirectory::open(&temp_root.join("link"));
    let below_the_link = PinnedDirectory::open(&temp_root.join("link").join("Vendor"));
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(
        matches!(at_the_link, Err(PinRefusal::Link)),
        "{at_the_link:?}"
    );
    assert!(
        matches!(below_the_link, Err(PinRefusal::Link | PinRefusal::Moved)),
        "{below_the_link:?}"
    );
}

#[test]
fn a_candidate_whose_parent_was_replaced_with_another_directory_after_the_walk_is_refused() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("candidate-parent-replaced");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    let moved = temp_root.join("moved");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let trigger = vendor.join("A-Trigger.clap");
    let victim = vendor.join("B-Victim.clap");
    std::fs::write(&trigger, b"trigger").expect("trigger written");
    std::fs::write(&victim, b"victim").expect("victim written");
    std::fs::hard_link(&victim, outside.join("B-Victim.clap")).expect("hard link created");

    let state = AppState::default();
    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let trigger_path = trigger.clone();
    let vendor_path = vendor.clone();
    let outside_path = outside.clone();
    let moved_path = moved.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            if path == trigger_path {
                std::fs::rename(&vendor_path, &moved_path).expect("vendor moved aside");
                std::fs::rename(&outside_path, &vendor_path).expect("outside moved into place");
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&descriptor_calls, &victim), 0);
    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim.display().to_string()),
        "{:?}",
        result.plugins
    );
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains(&victim.display().to_string())
                && error.contains("it no longer resolves to the authorized folder")),
        "{:?}",
        result.errors
    );
}

#[test]
fn a_candidate_whose_parent_was_swapped_for_a_link_after_the_walk_is_refused() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("candidate-parent-swapped-link");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    let moved = temp_root.join("moved");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let trigger = vendor.join("A-Trigger.clap");
    let victim = vendor.join("B-Victim.clap");
    std::fs::write(&trigger, b"trigger").expect("trigger written");
    std::fs::write(&victim, b"victim").expect("victim written");
    std::fs::write(outside.join("B-Victim.clap"), b"planted").expect("planted written");

    let state = AppState::default();
    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let trigger_path = trigger.clone();
    let vendor_path = vendor.clone();
    let outside_path = outside.clone();
    let moved_path = moved.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            if path == trigger_path {
                std::fs::rename(&vendor_path, &moved_path).expect("vendor moved aside");
                link_directory(&outside_path, &vendor_path);
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&descriptor_calls, &victim), 0);
    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim.display().to_string()),
        "{:?}",
        result.plugins
    );
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains(&victim.display().to_string())
                && error.contains("Skipping symlinked plugin path: ")),
        "{:?}",
        result.errors
    );
}

#[cfg(unix)]
#[test]
fn a_candidate_swapped_for_a_link_after_the_walk_is_refused() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("candidate-swapped-link");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let trigger = vendor.join("A-Trigger.clap");
    let victim = vendor.join("B-Victim.clap");
    let planted = outside.join("Planted.clap");
    std::fs::write(&trigger, b"trigger").expect("trigger written");
    std::fs::write(&victim, b"victim").expect("victim written");
    std::fs::write(&planted, b"planted").expect("planted written");

    let state = AppState::default();
    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let trigger_path = trigger.clone();
    let victim_path = victim.clone();
    let planted_path = planted.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            if path == trigger_path {
                std::fs::remove_file(&victim_path).expect("victim removed");
                std::os::unix::fs::symlink(&planted_path, &victim_path).expect("symlink planted");
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&descriptor_calls, &victim), 0);
    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim.display().to_string()),
        "{:?}",
        result.plugins
    );
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains(&victim.display().to_string())
                && error.contains("Skipping symlinked plugin path: ")),
        "{:?}",
        result.errors
    );
}

#[test]
fn a_candidate_replaced_with_a_different_file_after_the_walk_is_refused() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("candidate-replaced-file");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let trigger = vendor.join("A-Trigger.clap");
    let victim = vendor.join("B-Victim.clap");
    let replacement = outside.join("Replacement.clap");
    std::fs::write(&trigger, b"trigger").expect("trigger written");
    std::fs::write(&victim, b"victim").expect("victim written");
    std::fs::write(&replacement, b"replacement").expect("replacement written");

    let state = AppState::default();
    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let trigger_path = trigger.clone();
    let victim_path = victim.clone();
    let replacement_path = replacement.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            if path == trigger_path {
                std::fs::rename(&replacement_path, &victim_path)
                    .expect("replacement renamed over victim");
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&descriptor_calls, &victim), 0);
    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim.display().to_string()),
        "{:?}",
        result.plugins
    );
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains(&victim.display().to_string())
                && error.contains("it no longer resolves to the authorized folder")),
        "{:?}",
        result.errors
    );
}
