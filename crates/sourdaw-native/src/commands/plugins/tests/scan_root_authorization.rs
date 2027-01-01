use super::super::*;
use super::support::scan::*;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use daw_plugin_host::pinned_directory::PinnedDirectory;
use std::path::PathBuf;

/// The scan keeps the first copy of a plugin it meets, so the order the
/// roots are walked in is what decides which install of a twice-installed
/// plugin gets hosted. That decision belongs to the platform's priority
/// order — per-user before machine-wide before network — and a caller
/// listing its paths the other way round must not reverse it.
#[test]
fn scan_roots_are_walked_in_the_platforms_priority_order_not_the_callers() {
    let per_user = created_temp_scan_root("priority-per-user");
    let machine_wide = created_temp_scan_root("priority-machine-wide");
    let policy = PluginScanPolicy::with_allowed_roots(vec![per_user.clone(), machine_wide.clone()]);

    let mut reported_errors = CandidateErrors::default();
    let (ordered, mut errors) = authorize_scan_roots(
        &policy,
        vec![machine_wide.clone(), per_user.clone()],
        &mut reported_errors,
    );
    errors.extend(reported_errors.into_entries());

    let _ = std::fs::remove_dir_all(&per_user);
    let _ = std::fs::remove_dir_all(&machine_wide);
    assert!(errors.is_empty(), "{errors:?}");
    assert_eq!(
        ordered
            .iter()
            .map(|root| root
                .path()
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(""))
            .collect::<Vec<_>>(),
        vec![
            per_user
                .file_name()
                .and_then(|name| name.to_str())
                .expect("named"),
            machine_wide
                .file_name()
                .and_then(|name| name.to_str())
                .expect("named"),
        ],
        "the caller listed the machine-wide root first and it was walked first"
    );
}

/// An unauthorized or missing root is refused by name rather than walked,
/// and the rest of the request still scans.
#[test]
fn an_unauthorized_root_is_refused_without_stopping_the_others() {
    let allowed = created_temp_scan_root("mixed-authorized");
    let policy = PluginScanPolicy::with_allowed_roots(vec![allowed.clone()]);

    // Absolute on every host, unlike `/definitely/not/granted`, which has no
    // drive and is relative on Windows; never created.
    let mut reported_errors = CandidateErrors::default();
    let (ordered, mut errors) = authorize_scan_roots(
        &policy,
        vec![
            unique_temp_scan_root("definitely-not-granted"),
            allowed.clone(),
        ],
        &mut reported_errors,
    );
    errors.extend(reported_errors.into_entries());

    let _ = std::fs::remove_dir_all(&allowed);
    assert_eq!(ordered.len(), 1);
    assert!(
        errors
            .iter()
            .any(|error| error.contains("Unauthorized plugin scan path")),
        "{errors:?}"
    );
}

/// Every scan requests all of the platform's default roots, and an ordinary
/// machine has never created most of them. Reported as errors they made a
/// scan that enumerated everything look like a failed one (#3497). The root
/// that is there is still scanned, which is the unchanged half.
#[test]
fn an_absent_default_root_is_skipped_without_an_error() {
    let present = created_temp_scan_root("absent-default-present");
    let absent = unique_temp_scan_root("absent-default-missing");
    let policy = PluginScanPolicy::with_allowed_roots(vec![present.clone(), absent.clone()]);

    let mut reported_errors = CandidateErrors::default();
    let (ordered, mut errors) =
        authorize_scan_roots(&policy, vec![absent, present.clone()], &mut reported_errors);
    errors.extend(reported_errors.into_entries());

    let _ = std::fs::remove_dir_all(&present);
    assert!(errors.is_empty(), "{errors:?}");
    assert_eq!(root_paths(&ordered), vec![present]);
}

/// A folder the user added under a default root is theirs, so its absence
/// is a mistake they can see and fix — the settings panel shows it red.
#[test]
fn an_absent_user_added_root_is_still_an_error() {
    let root = created_temp_scan_root("absent-user-added");
    let missing_child = root.join("Vendor");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);

    let mut reported_errors = CandidateErrors::default();
    let (ordered, mut errors) =
        authorize_scan_roots(&policy, vec![missing_child], &mut reported_errors);
    errors.extend(reported_errors.into_entries());

    let _ = std::fs::remove_dir_all(&root);
    assert!(ordered.is_empty(), "{ordered:?}");
    assert!(
        errors.iter().any(|error| error.contains("Not a directory")),
        "{errors:?}"
    );
}

/// A Linux distribution's `/usr/lib64 -> /usr/lib` symlink authorizes
/// `/usr/lib/vst3` and `/usr/lib64/vst3` to the same canonical folder.
/// Walking that folder twice before dedup-by-path runs is what let a
/// 130-bundle real install exhaust `MAX_SCAN_CANDIDATES` on its own
/// duplicate and drop every scan root behind it.
#[cfg(unix)]
#[test]
fn authorize_scan_roots_dedupes_two_requests_that_share_a_canonical_root() {
    let temp_root = unique_temp_scan_root("authorize-scan-roots-dedupe");
    let real_root = temp_root.join("real");
    let real_vst3 = real_root.join("VST3");
    let linked_root = temp_root.join("linked");
    std::fs::create_dir_all(&real_vst3).expect("real VST3 root should be created");
    std::os::unix::fs::symlink(&real_root, &linked_root)
        .expect("linked root symlink should be created");

    let linked_vst3 = linked_root.join("VST3");
    let policy = PluginScanPolicy::with_allowed_roots(vec![real_vst3.clone(), linked_vst3.clone()]);

    let mut reported_errors = CandidateErrors::default();
    let (ordered, mut errors) = authorize_scan_roots(
        &policy,
        vec![real_vst3.clone(), linked_vst3],
        &mut reported_errors,
    );
    errors.extend(reported_errors.into_entries());

    let expected = std::fs::canonicalize(&real_vst3).expect("real VST3 root should resolve");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(errors.is_empty(), "{errors:?}");
    assert_eq!(
        root_paths(&ordered),
        vec![expected],
        "both roots resolve to the same canonical folder and must be walked once"
    );
}

/// Every authorized root is held open until the walk reaches it, so the
/// number held at once is bounded however many paths a request names.
#[test]
fn authorize_scan_roots_holds_at_most_the_root_limit_open() {
    let temp_root = unique_temp_scan_root("authorize-scan-roots-limit");
    std::fs::create_dir_all(&temp_root).expect("temp root created");
    // Canonical because the policy refuses a path through a link, and
    // macOS's temp folder sits under one.
    let temp_root = std::fs::canonicalize(&temp_root).expect("temp root resolves");
    let requested: Vec<PathBuf> = (0..=MAX_SCAN_ROOTS)
        .map(|index| temp_root.join(format!("Folder{index:03}")))
        .collect();
    for folder in &requested {
        std::fs::create_dir_all(folder).expect("requested folder created");
    }
    let policy = PluginScanPolicy::with_allowed_roots(vec![temp_root.clone()]);

    let mut reported_errors = CandidateErrors::default();
    let (ordered, mut errors) = authorize_scan_roots(&policy, requested, &mut reported_errors);
    errors.extend(reported_errors.into_entries());
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(ordered.len(), MAX_SCAN_ROOTS, "{errors:?}");
    assert_eq!(
        errors,
        vec![format!(
            "Plugin scan path limit exceeded: only the first {MAX_SCAN_ROOTS} folders are scanned"
        )]
    );
}

/// The limit drops the lowest-ranked folders, so a request that names a
/// full limit of the user's folders ahead of the platform's own still
/// scans the platform's.
#[test]
fn authorize_scan_roots_keeps_platform_roots_when_custom_folders_fill_the_limit() {
    let temp_root = unique_temp_scan_root("authorize-scan-roots-ranked-limit");
    std::fs::create_dir_all(&temp_root).expect("temp root created");
    let temp_root = std::fs::canonicalize(&temp_root).expect("temp root resolves");
    let defaults = vec![temp_root.join("DefaultA"), temp_root.join("DefaultB")];
    let grant = temp_root.join("Custom");
    let custom: Vec<PathBuf> = (0..MAX_SCAN_ROOTS)
        .map(|index| grant.join(format!("Folder{index:03}")))
        .collect();
    for folder in defaults.iter().chain(&custom) {
        std::fs::create_dir_all(folder).expect("folder created");
    }
    let policy = PluginScanPolicy::with_granted_roots(defaults.clone(), vec![grant]);
    let requested = custom.iter().chain(&defaults).cloned().collect();

    let mut reported_errors = CandidateErrors::default();
    let (ordered, mut errors) = authorize_scan_roots(&policy, requested, &mut reported_errors);
    errors.extend(reported_errors.into_entries());
    let _ = std::fs::remove_dir_all(&temp_root);

    let held = root_paths(&ordered);
    assert_eq!(held.len(), MAX_SCAN_ROOTS, "{errors:?}");
    assert_eq!(held[..defaults.len()], defaults[..], "{held:?}");
    assert_eq!(
        errors,
        vec![format!(
            "Plugin scan path limit exceeded: only the first {MAX_SCAN_ROOTS} folders are scanned"
        )]
    );
}

#[test]
fn scan_plugins_refuses_requests_exceeding_max_scan_request_paths() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("scan-max-request-paths");
    let state = state_with_registry_file(&temp_root);
    let policy = PluginScanPolicy::with_allowed_roots(vec![temp_root.clone()]);
    let over_limit_paths: Vec<String> = (0..=MAX_SCAN_REQUEST_PATHS)
        .map(|index| {
            unique_temp_scan_root(&format!("over-limit-{index:03}"))
                .display()
                .to_string()
        })
        .collect();

    let err = crate::block_on_test(scan_plugins_with_backend(
        over_limit_paths,
        false,
        policy.clone(),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        |_format, _path, _timeout| Ok(Vec::new()),
        fake_successful_instance_scan,
    ))
    .expect_err("requests exceeding MAX_SCAN_REQUEST_PATHS must be refused");
    assert!(matches!(
        err,
        PluginCommandError::TooManyScanPaths { count } if count == MAX_SCAN_REQUEST_PATHS + 1
    ));
    assert_eq!(
        err.to_string(),
        format!(
            "Plugin scan request names {} paths, more than the {MAX_SCAN_REQUEST_PATHS} a single scan accepts",
            MAX_SCAN_REQUEST_PATHS + 1
        )
    );

    let exact_limit_paths: Vec<String> = (0..MAX_SCAN_REQUEST_PATHS)
        .map(|index| {
            unique_temp_scan_root(&format!("exact-limit-{index:03}"))
                .display()
                .to_string()
        })
        .collect();
    let scan = crate::block_on_test(scan_plugins_with_backend(
        exact_limit_paths,
        false,
        policy,
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        |_format, _path, _timeout| Ok(Vec::new()),
        fake_successful_instance_scan,
    ))
    .expect("requests at MAX_SCAN_REQUEST_PATHS must be accepted");
    let _ = std::fs::remove_dir_all(&temp_root);

    let omitted = MAX_SCAN_REQUEST_PATHS - MAX_REPORTED_CANDIDATE_ERRORS;
    assert_eq!(scan.errors.len(), MAX_REPORTED_CANDIDATE_ERRORS + 1);
    assert_eq!(
        scan.errors.last().map(String::as_str),
        Some(format!("{omitted} more plugin scan errors were not listed").as_str())
    );
}

#[test]
fn authorize_scan_roots_caps_refused_path_errors_and_excess_requested_paths_at_production() {
    let allowed = created_temp_scan_root("cap-refused-paths");
    let policy = PluginScanPolicy::with_allowed_roots(vec![allowed.clone()]);

    let count_a = MAX_REPORTED_CANDIDATE_ERRORS + 10;
    let requested_a: Vec<PathBuf> = (0..count_a)
        .map(|index| unique_temp_scan_root(&format!("unauthorized-a-{index:03}")))
        .collect();
    let mut reported_a = CandidateErrors::default();
    let (ordered_a, limit_errors_a) = authorize_scan_roots(&policy, requested_a, &mut reported_a);
    assert!(ordered_a.is_empty(), "{ordered_a:?}");
    assert!(limit_errors_a.is_empty(), "{limit_errors_a:?}");
    assert_eq!(
        reported_a.errors.reported().len(),
        MAX_REPORTED_CANDIDATE_ERRORS
    );
    assert_eq!(reported_a.errors.omitted(), 10);

    let count_b = MAX_SCAN_REQUEST_PATHS + 20;
    let requested_b: Vec<PathBuf> = (0..count_b)
        .map(|index| unique_temp_scan_root(&format!("unauthorized-b-{index:03}")))
        .collect();
    let mut reported_b = CandidateErrors::default();
    let (ordered_b, limit_errors_b) = authorize_scan_roots(&policy, requested_b, &mut reported_b);
    let _ = std::fs::remove_dir_all(&allowed);
    assert!(ordered_b.is_empty(), "{ordered_b:?}");
    assert_eq!(
        limit_errors_b,
        vec![format!(
            "Plugin scan request path limit exceeded: only the first {MAX_SCAN_REQUEST_PATHS} requested paths are considered"
        )]
    );
    assert_eq!(
        reported_b.errors.reported().len(),
        MAX_REPORTED_CANDIDATE_ERRORS
    );
    assert_eq!(
        reported_b.errors.omitted(),
        MAX_SCAN_REQUEST_PATHS - MAX_REPORTED_CANDIDATE_ERRORS
    );
}

fn root_paths(roots: &[PinnedDirectory]) -> Vec<PathBuf> {
    roots.iter().map(|root| root.path().to_path_buf()).collect()
}
