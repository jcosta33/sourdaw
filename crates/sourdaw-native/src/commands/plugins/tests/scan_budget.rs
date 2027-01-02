use super::super::*;
use super::support::scan::*;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_worker::ScanFailure;
use crate::state::AppState;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::ScanResult;
use daw_plugin_host::scanner::ScannedDescriptor;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

fn recorded_scan_timeouts(log: &ScanCallLog) -> Vec<Duration> {
    log.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .iter()
        .map(|(_, timeout)| *timeout)
        .collect()
}

fn time_limit_errors(errors: &[String]) -> usize {
    errors
        .iter()
        .filter(|error| error.as_str() == "Plugin scan time limit exceeded")
        .count()
}

/// A walk that runs out of its budget answers with what it found. A safety limit
/// reached is reported beside the list, never in front of it: replacing the
/// result would withhold every plugin already scanned and published, giving the
/// caller an error and an empty list.
#[test]
fn an_incomplete_walk_returns_the_plugins_it_found_beside_the_limit_error() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("incomplete-walk-partial-results");
    let first = root.join("A-First.clap");
    let second = root.join("B-Second.clap");
    std::fs::write(&first, b"clap-bytes").expect("fixture plugin file should be written");
    std::fs::write(&second, b"clap-bytes").expect("fixture plugin file should be written");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);
    let budget = ScanBudget {
        walk: Duration::from_millis(300),
        candidate: Duration::from_millis(100),
        chunk_candidates: MAX_SCAN_CANDIDATES,
    };

    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let state = AppState::default();

    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        policy,
        budget,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            // Outlasts the walk, so the second candidate is reached with
            // the budget already spent.
            std::thread::sleep(Duration::from_millis(350));
            Ok(vec![descriptor("com.vendor.found-before-the-limit")])
        },
        fake_successful_instance_scan,
    ))
    .expect("a walk cut short must still answer with the plugins it found");
    let _ = std::fs::remove_dir_all(&root);

    let found: Vec<&str> = result
        .plugins
        .iter()
        .map(|plugin| plugin.descriptor_id.as_str())
        .collect();
    assert_eq!(
        found,
        vec!["com.vendor.found-before-the-limit"],
        "the plugin scanned before the limit must reach the caller, and the candidate the \
             walk never started must not"
    );
    assert_eq!(
        time_limit_errors(&result.errors),
        1,
        "the limit belongs on the failures channel, exactly once: {:?}",
        result.errors
    );
    assert!(
        !result.complete,
        "a walk that stopped at its limit must say so, or the caller cannot tell how far \
             this result reaches"
    );
    assert_eq!(
        result.scanned_paths,
        vec![first.display().to_string()],
        "the result is authoritative for the candidates the walk reached, and no others"
    );
    assert_eq!(scan_calls_for(&descriptor_calls, &first), 1);
    assert_eq!(
        scan_calls_for(&descriptor_calls, &second),
        0,
        "a candidate the walk had no budget for must never reach a helper"
    );
    assert!(
        state
            .plugin_registry_store
            .is_quarantined(&second)
            .is_none(),
        "a candidate the walk never started must not be blamed for the walk's own budget"
    );
    let registry = state
        .plugin_registry
        .lock()
        .expect("plugin registry lock should be available");
    assert!(
        registry
            .values()
            .any(|entry| entry.path == first.display().to_string()),
        "publication into the registry must happen for an incomplete walk too: {:?}",
        registry.keys().collect::<Vec<_>>()
    );
}

/// A candidate is handed its whole budget or is not started. Handing it the
/// walk's leftover would kill it early and quarantine it for a timeout the walk
/// caused, a permanent record against a plugin that was never given its own
/// bound.
#[test]
fn a_candidate_is_never_started_with_a_truncated_budget() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("whole-candidate-budget");
    let first = root.join("A-First.clap");
    let second = root.join("B-Second.clap");
    std::fs::write(&first, b"clap-bytes").expect("fixture plugin file should be written");
    std::fs::write(&second, b"clap-bytes").expect("fixture plugin file should be written");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);
    let budget = ScanBudget {
        walk: Duration::from_millis(400),
        candidate: Duration::from_millis(100),
        chunk_candidates: MAX_SCAN_CANDIDATES,
    };

    let descriptor_calls = scan_call_log();
    let instance_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let instance_log = Arc::clone(&instance_calls);
    let state = AppState::default();

    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        policy,
        budget,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            std::thread::sleep(Duration::from_millis(50));
            Ok(vec![descriptor("com.vendor.first")])
        },
        move |_format, path, _plugin_id, timeout| {
            record_scan_call(&instance_log, path, timeout);
            // Leaves the walk with less than a whole candidate budget, so
            // the second candidate is reached with a truncated one on
            // offer.
            std::thread::sleep(Duration::from_millis(320));
            Ok(scanner::ScannedInstance::default())
        },
    ))
    .expect("a walk cut short must still answer with the plugins it found");
    let _ = std::fs::remove_dir_all(&root);

    let handed_out: Vec<Duration> = recorded_scan_timeouts(&descriptor_calls)
        .into_iter()
        .chain(recorded_scan_timeouts(&instance_calls))
        .collect();
    assert!(
        !handed_out.is_empty()
            && handed_out
                .iter()
                .all(|timeout| *timeout == budget.candidate),
        "every started pass must get the whole per-candidate budget: {handed_out:?}"
    );
    assert_eq!(scan_calls_for(&descriptor_calls, &first), 1);
    assert_eq!(scan_calls_for(&instance_calls, &first), 1);
    assert_eq!(
        scan_calls_for(&descriptor_calls, &second),
        0,
        "a candidate that cannot be given its whole budget must not be started"
    );
    assert!(
        state
            .plugin_registry_store
            .is_quarantined(&second)
            .is_none(),
        "the skipped candidate must carry no quarantine record"
    );
    assert_eq!(
        time_limit_errors(&result.errors),
        1,
        "the skip belongs on the failures channel: {:?}",
        result.errors
    );
}

/// The instance pass obeys the same rule inside a bundle: near the
/// deadline it is skipped, not truncated. A truncated instance helper
/// reports a timeout, and `quarantine_if_process_failure` cannot tell that
/// from a plugin that hangs on `create_plugin`.
#[test]
fn an_instance_pass_is_skipped_rather_than_truncated_near_the_deadline() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("instance-pass-skipped-near-deadline");
    let bundle_path = root.join("Bundle.clap");
    std::fs::write(&bundle_path, b"clap-bytes").expect("fixture plugin file should be written");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);
    let budget = ScanBudget {
        walk: Duration::from_millis(300),
        candidate: Duration::from_millis(100),
        chunk_candidates: MAX_SCAN_CANDIDATES,
    };

    let instance_calls = scan_call_log();
    let instance_log = Arc::clone(&instance_calls);
    let state = AppState::default();

    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        policy,
        budget,
        &state,
        |_format, _path, _timeout| {
            // Spends most of the walk, so neither of the two plugins this
            // bundle declares can be given a whole instance budget.
            std::thread::sleep(Duration::from_millis(250));
            Ok(vec![
                descriptor("com.vendor.bundle-one"),
                descriptor("com.vendor.bundle-two"),
            ])
        },
        move |_format, path, _plugin_id, timeout| {
            record_scan_call(&instance_log, path, timeout);
            Ok(scanner::ScannedInstance::default())
        },
    ))
    .expect("a bundle whose instance passes are skipped is still a published bundle");
    let _ = std::fs::remove_dir_all(&root);

    assert_eq!(
        scan_calls_for(&instance_calls, &bundle_path),
        0,
        "an instance pass with less than a whole budget left must not be started"
    );
    assert_eq!(
        result.plugins.len(),
        2,
        "both plugins the bundle declares stay published: {:?}",
        result.plugins
    );
    assert!(
        result
            .plugins
            .iter()
            .all(|plugin| plugin.path == bundle_path.display().to_string()
                && plugin.parameter_metadata_reason.as_deref()
                    == Some(scanner::PARAMETER_METADATA_UNAVAILABLE_REASON)),
        "a row whose instance pass never ran must say why its parameters are missing: {:?}",
        result.plugins
    );
    assert!(
        state
            .plugin_registry_store
            .is_quarantined(&bundle_path)
            .is_none(),
        "running out of walk budget is not evidence against the binary"
    );
}

/// A scan over `count` fixture candidates whose descriptor helper reports
/// `error_text` as its `Err` — the plugin's own bytes.
fn scan_with_failing_candidates(test_name: &str, count: usize, error_text: String) -> ScanResult {
    scan_fixture_candidates(test_name, count, move |_path| {
        Err(ScanFailure::Refused(error_text.clone()))
    })
}

/// A scan over `count` fixture candidates whose descriptor pass answers
/// with `outcome` for each path.
fn scan_fixture_candidates(
    test_name: &str,
    count: usize,
    outcome: impl Fn(&Path) -> Result<Vec<ScannedDescriptor>, ScanFailure> + Send + 'static,
) -> ScanResult {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root(test_name);
    for index in 0..count {
        std::fs::write(root.join(format!("Broken{index:03}.clap")), b"not a plugin")
            .expect("fixture written");
    }
    let state = state_with_registry_file(&root);
    let scan = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, _timeout| outcome(path),
        fake_successful_instance_scan,
    ))
    .expect("a scan whose candidates fail still answers");
    let _ = std::fs::remove_dir_all(&root);
    scan
}

/// A descriptor answer for a file that is then changed in place, as a
/// write landing while the helper read it would.
fn changed_while_scanned(path: &Path) -> Result<Vec<ScannedDescriptor>, ScanFailure> {
    std::fs::write(path, b"a different, longer plugin file").expect("fixture rewritten");
    Ok(vec![descriptor_for(path)])
}

const CHANGED_FILE_ROW_SUFFIX: &str = ": the file changed while it was being scanned, so none of its plugins were recorded. Scan again once it has finished changing.";

/// The file-changed row is a candidate error like any other: it counts
/// under the same cap and the same closing summary. Mutation this
/// catches: pushing it straight into `scan_errors`.
#[test]
fn file_changed_rows_count_under_the_candidate_error_cap() {
    let scan = scan_fixture_candidates(
        "scan-many-changed",
        MAX_REPORTED_CANDIDATE_ERRORS + 5,
        changed_while_scanned,
    );

    assert_eq!(scan.errors.len(), MAX_REPORTED_CANDIDATE_ERRORS + 1);
    assert!(scan.errors[..MAX_REPORTED_CANDIDATE_ERRORS]
        .iter()
        .all(|entry| entry.ends_with(CHANGED_FILE_ROW_SUFFIX)));
    assert_eq!(
        scan.errors.last().map(String::as_str),
        Some("5 more plugin scan errors were not listed")
    );
}

/// Process failures and file-changed rows share one cap, not one each.
#[test]
fn helper_failures_and_file_changed_rows_share_one_cap() {
    let scan = scan_fixture_candidates(
        "scan-mixed-errors",
        MAX_REPORTED_CANDIDATE_ERRORS + 8,
        |path| {
            let index: usize = path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .and_then(|stem| stem.strip_prefix("Broken"))
                .and_then(|index| index.parse().ok())
                .expect("fixture names carry their index");
            if index.is_multiple_of(2) {
                Err(ScanFailure::ExitedUnsuccessfully {
                    path: path.to_path_buf(),
                })
            } else {
                changed_while_scanned(path)
            }
        },
    );

    assert_eq!(scan.errors.len(), MAX_REPORTED_CANDIDATE_ERRORS + 1);
    let listed = &scan.errors[..MAX_REPORTED_CANDIDATE_ERRORS];
    assert!(listed
        .iter()
        .any(|entry| entry.ends_with(CHANGED_FILE_ROW_SUFFIX)));
    assert!(listed
        .iter()
        .any(|entry| entry.contains("Plugin scan helper exited unsuccessfully")));
    assert_eq!(
        scan.errors.last().map(String::as_str),
        Some("8 more plugin scan errors were not listed")
    );
}

/// A scan over a root holding `unreadable` subdirectories the walk cannot
/// open and `failing` candidates whose descriptor pass fails.
#[cfg(unix)]
fn scan_root_with_unreadable_directories(
    test_name: &str,
    unreadable: usize,
    failing: usize,
) -> ScanResult {
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root(test_name);
    let locked: Vec<PathBuf> = (0..unreadable)
        .map(|index| root.join(format!("Locked{index:03}")))
        .collect();
    for dir in &locked {
        std::fs::create_dir(dir).expect("fixture directory created");
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o000))
            .expect("fixture directory locked");
    }
    for index in 0..failing {
        std::fs::write(root.join(format!("Broken{index:03}.clap")), b"not a plugin")
            .expect("fixture written");
    }
    let state = state_with_registry_file(&root);
    let scan = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        |_format, _path, _timeout| Err(ScanFailure::Refused("bad".to_string())),
        fake_successful_instance_scan,
    ))
    .expect("a scan over unreadable folders still answers");
    for dir in &locked {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755))
            .expect("fixture directory unlocked");
    }
    let _ = std::fs::remove_dir_all(&root);
    scan
}

/// The folder walk's rows count under the one cap, with one closing summary.
/// Mutation this catches: pushing the walk's rows straight into `scan_errors`.
#[cfg(unix)]
#[test]
fn unreadable_directory_rows_are_capped_with_one_summary() {
    let scan = scan_root_with_unreadable_directories(
        "scan-many-unreadable",
        MAX_REPORTED_CANDIDATE_ERRORS + 5,
        0,
    );

    assert_eq!(scan.errors.len(), MAX_REPORTED_CANDIDATE_ERRORS + 1);
    assert!(scan.errors[..MAX_REPORTED_CANDIDATE_ERRORS]
        .iter()
        .all(|entry| entry.starts_with("Cannot read ")));
    assert_eq!(
        scan.errors.last().map(String::as_str),
        Some("5 more plugin scan errors were not listed")
    );
}

/// Walk rows and candidate failures draw on the same cap and close with
/// one summary counting both.
#[cfg(unix)]
#[test]
fn walk_rows_and_candidate_failures_share_one_cap() {
    let scan = scan_root_with_unreadable_directories("scan-mixed-walk-and-candidates", 20, 20);

    assert_eq!(scan.errors.len(), MAX_REPORTED_CANDIDATE_ERRORS + 1);
    let listed = &scan.errors[..MAX_REPORTED_CANDIDATE_ERRORS];
    assert_eq!(
        listed
            .iter()
            .filter(|entry| entry.starts_with("Cannot read "))
            .count(),
        20
    );
    assert_eq!(
        listed
            .iter()
            .filter(|entry| entry.ends_with(": bad"))
            .count(),
        MAX_REPORTED_CANDIDATE_ERRORS - 20
    );
    assert_eq!(
        scan.errors.last().map(String::as_str),
        Some("8 more plugin scan errors were not listed")
    );
}

/// Exactly the cap lists every failure with no summary; one past it
/// lists the cap and counts the one.
#[test]
fn the_candidate_error_cap_is_exact_at_its_boundary() {
    let at_cap = scan_with_failing_candidates(
        "scan-errors-at-cap",
        MAX_REPORTED_CANDIDATE_ERRORS,
        "bad".to_string(),
    );
    assert_eq!(at_cap.errors.len(), MAX_REPORTED_CANDIDATE_ERRORS);
    assert!(at_cap.errors.iter().all(|entry| entry.ends_with(": bad")));

    let past_cap = scan_with_failing_candidates(
        "scan-errors-past-cap",
        MAX_REPORTED_CANDIDATE_ERRORS + 1,
        "bad".to_string(),
    );
    assert_eq!(past_cap.errors.len(), MAX_REPORTED_CANDIDATE_ERRORS + 1);
    assert_eq!(
        past_cap.errors.last().map(String::as_str),
        Some("1 more plugin scan error was not listed")
    );
}

/// Text of exactly the bound is kept whole and unmarked; one byte more
/// is cut, on a character boundary, and marked. The 513-byte text ends in
/// a two-byte character spanning the bound, so a byte cut would split it.
#[test]
fn the_error_text_bound_is_exact_at_its_boundary() {
    let at_bound = "a".repeat(MAX_SCAN_ERROR_TEXT_BYTES);
    assert_eq!(bounded_scan_error_text(&at_bound), at_bound);

    let past_bound = format!("{}é", "a".repeat(MAX_SCAN_ERROR_TEXT_BYTES - 1));
    assert_eq!(past_bound.len(), MAX_SCAN_ERROR_TEXT_BYTES + 1);
    assert_eq!(
        bounded_scan_error_text(&past_bound),
        format!(
            "{}{TRUNCATED_SCAN_ERROR_MARKER}",
            "a".repeat(MAX_SCAN_ERROR_TEXT_BYTES - 1)
        )
    );
}

/// A helper's `Err` text is bounded before it is reported. The cut
/// falls inside a two-byte character, so a byte cut would split it; the
/// entry keeps the whole characters before it and is marked. Mutation
/// this catches: pushing the text whole, or cutting at the byte bound.
#[test]
fn a_huge_helper_error_is_reported_bounded_on_a_character_boundary() {
    let text = format!("a{}", "é".repeat(512 * 1024));
    assert!(
        !text.is_char_boundary(MAX_SCAN_ERROR_TEXT_BYTES),
        "the fixture's cut point must fall inside a character"
    );

    let scan = scan_with_failing_candidates("scan-huge-error", 1, text.clone());

    let [entry] = scan.errors.as_slice() else {
        panic!(
            "one failing candidate reports one entry: {:?}",
            scan.errors.len()
        );
    };
    let (_path, reported) = entry
        .split_once(": ")
        .expect("an entry names its candidate first");
    assert!(
        reported.ends_with(TRUNCATED_SCAN_ERROR_MARKER),
        "{reported}"
    );
    let kept = reported
        .strip_suffix(TRUNCATED_SCAN_ERROR_MARKER)
        .expect("the marker was just found");
    assert!(
        kept.len() <= MAX_SCAN_ERROR_TEXT_BYTES,
        "{} bytes kept",
        kept.len()
    );
    assert_eq!(kept, &text[..MAX_SCAN_ERROR_TEXT_BYTES - 1]);
}

/// Text within the bound is reported as the helper wrote it, unmarked.
#[test]
fn a_short_helper_error_is_reported_whole() {
    let scan = scan_with_failing_candidates("scan-short-error", 1, "bad entry".to_string());

    let [entry] = scan.errors.as_slice() else {
        panic!("one failing candidate reports one entry: {:?}", scan.errors);
    };
    assert!(entry.ends_with(": bad entry"), "{entry}");
}

/// A folder of broken bundles reports the first failures by name
/// and counts the rest in one closing entry. Mutation this catches:
/// dropping the cap, or the summary's count.
#[test]
fn many_failing_candidates_report_a_capped_list_and_the_omitted_count() {
    let failing = MAX_REPORTED_CANDIDATE_ERRORS + 9;

    let scan = scan_with_failing_candidates("scan-many-errors", failing, "bad".to_string());

    assert_eq!(scan.errors.len(), MAX_REPORTED_CANDIDATE_ERRORS + 1);
    assert!(scan.errors[..MAX_REPORTED_CANDIDATE_ERRORS]
        .iter()
        .all(|entry| entry.ends_with(": bad")));
    assert_eq!(
        scan.errors.last().map(String::as_str),
        Some("9 more plugin scan errors were not listed")
    );
}
