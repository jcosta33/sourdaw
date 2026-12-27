//! Per-process rescan claims and refused or dropped attempts..

use super::support::*;
use super::*;

/// One rescan per key per process. Without the record, every activation
/// that misses spawns its own scan-worker child — and the frontend
/// re-activates a project's devices on every transport start.
#[test]
fn a_key_already_refused_this_process_is_not_rescanned_again() {
    let store = PluginRegistryStore::in_memory_only();

    let RescanClaim::Granted(attempt) = store.claim_rescan("aaaa1111") else {
        panic!("the first caller must be granted the attempt");
    };
    attempt.refuse("Plugin 'Vendor Reverb' is gone".to_string());

    let RescanClaim::Refused(reason) = store.claim_rescan("aaaa1111") else {
        panic!("a key refused this process must answer from the record");
    };
    assert_eq!(reason, "Plugin 'Vendor Reverb' is gone");
}

/// A completed scan is a fresh look at the same disk: a plugin that was
/// missing before it ran must not keep answering from the older verdict.
#[test]
fn a_completed_scan_clears_a_recorded_refusal() {
    let store = PluginRegistryStore::in_memory_only();
    let RescanClaim::Granted(attempt) = store.claim_rescan("aaaa1111") else {
        panic!("the first caller must be granted the attempt");
    };
    attempt.refuse("Plugin 'Vendor Reverb' is gone".to_string());

    store.apply_completed_scan_removals(removing_nothing());

    assert!(
        matches!(store.claim_rescan("aaaa1111"), RescanClaim::Granted(_)),
        "a scan that has run since the refusal must let the key be resolved again"
    );
}

/// A rescan that unwound without settling — a panicking worker, an early
/// return — must not leave a marker nothing can clear, because that key
/// would then refuse for the rest of the process.
#[test]
fn an_attempt_dropped_without_an_outcome_leaves_the_key_claimable() {
    let store = PluginRegistryStore::in_memory_only();
    {
        let RescanClaim::Granted(attempt) = store.claim_rescan("aaaa1111") else {
            panic!("the first caller must be granted the attempt");
        };
        assert!(matches!(
            store.claim_rescan("aaaa1111"),
            RescanClaim::InProgress
        ));
        drop(attempt);
    }

    assert!(matches!(
        store.claim_rescan("aaaa1111"),
        RescanClaim::Granted(_)
    ));
}
