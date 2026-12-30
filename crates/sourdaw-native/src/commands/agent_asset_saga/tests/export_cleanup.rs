use std::fs;

use super::super::state::{new_saga_id, read_sagas, saga_row_count, staged_path_for};
use super::super::types::{
    AgentAssetCompensation, AgentAssetFailureKind, AgentAssetSagaState, AgentWorkOwner,
};
use super::support::*;
use crate::commands::filesystem::grant_registry::GrantMode;

#[test]
fn agent_asset_saga_stage_export_refuses_bytes_that_miss_the_expected_digest() {
    let directory = TestDir::create();
    let destination = directory.join("stem.wav");
    let owner = owner_named("lease-stage");

    in_saga_session(vec![directory.grant(GrantMode::ReadWrite)], || {
        let handle = handle_for(&destination, "read-write", &owner);
        let receipt = stage(&handle, &owner, &"0".repeat(64), b"stem-bytes");

        assert_eq!(receipt.state, AgentAssetSagaState::Failed);
        assert_eq!(
            receipt.failure,
            Some(AgentAssetFailureKind::VerificationFailed)
        );
        assert_eq!(receipt.compensation, AgentAssetCompensation::Completed);
        assert!(
            !staged_path_for(&receipt.saga_id).unwrap().exists(),
            "unverified bytes must not be left staged"
        );
    });
}

#[test]
fn agent_asset_saga_finalize_refuses_an_existing_destination_without_overwrite() {
    let directory = TestDir::create();
    let destination = directory.file("stem.wav", b"original-stem");
    let owner = owner_named("lease-authorize");
    let replacement = b"replacement-stem";

    in_saga_session(vec![directory.grant(GrantMode::ReadWrite)], || {
        let handle = handle_for(&destination, "read-write", &owner);
        let staged = stage(&handle, &owner, &digest_of(replacement), replacement);
        assert_eq!(staged.state, AgentAssetSagaState::ExternalPending);
        assert_eq!(staged.compensation, AgentAssetCompensation::Available);
        let saga_id = staged.saga_id;

        let refused = finalize(&saga_id, &owner, false);
        assert_eq!(refused.state, AgentAssetSagaState::Failed);
        assert_eq!(
            refused.failure,
            Some(AgentAssetFailureKind::AuthorizationRequired)
        );
        assert_eq!(refused.compensation, AgentAssetCompensation::Available);
        assert_eq!(
            fs::read(&destination).expect("destination should still be readable"),
            b"original-stem".to_vec()
        );
        assert!(
            staged_path_for(&saga_id).unwrap().exists(),
            "an unauthorized finalize must keep the staged bytes"
        );

        let committed = finalize(&saga_id, &owner, true);
        assert_eq!(committed.state, AgentAssetSagaState::Committed);
        assert_eq!(committed.compensation, AgentAssetCompensation::NotNeeded);
        assert_eq!(
            digest_of(&fs::read(&destination).expect("destination should be readable")),
            digest_of(replacement)
        );
        assert_eq!(
            committed.content_hash.as_deref(),
            Some(digest_of(replacement).as_str())
        );
        assert!(
            !staged_path_for(&saga_id).unwrap().exists(),
            "a committed finalize must drop the staged bytes"
        );
    });
}

#[test]
fn agent_asset_saga_finalize_claims_a_saga_exactly_once() {
    let directory = TestDir::create();
    let destination = directory.join("stem.wav");
    let owner = owner_named("lease-first");
    let payload = b"finalized-stem";

    in_saga_session(vec![directory.grant(GrantMode::ReadWrite)], || {
        let baseline = saga_row_count();
        let handle = handle_for(&destination, "read-write", &owner);
        let saga_id = stage(&handle, &owner, &digest_of(payload), payload).saga_id;
        assert_eq!(saga_row_count(), baseline + 1);

        assert_eq!(
            finalize(&saga_id, &owner, true).state,
            AgentAssetSagaState::Committed
        );

        let repeated = finalize(&saga_id, &owner, true);
        assert_eq!(repeated.state, AgentAssetSagaState::Refused);
        assert_eq!(repeated.failure, Some(AgentAssetFailureKind::AlreadyOwned));
        assert_eq!(repeated.finalize_owner.as_deref(), Some("lease-first"));
        assert_eq!(
            fs::read(&destination).expect("destination should be readable"),
            payload.to_vec()
        );
        assert!(
            read_sagas()
                .get(&saga_id)
                .expect("a finalized saga still answers a repeat claim")
                .staged_path
                .is_none(),
            "a committed finalize must not keep staged bytes behind the retained row"
        );

        let swept = cleanup(None, &owner);
        assert_eq!(swept.state, AgentAssetSagaState::Committed);
        assert_eq!(
            saga_row_count(),
            baseline,
            "the sweep must release the finalized saga's row"
        );
    });
}

#[test]
fn agent_asset_saga_finalize_by_another_owner_claims_nothing() {
    let directory = TestDir::create();
    let destination = directory.join("stem.wav");
    let owner = owner_named("lease-owner");
    let stranger = owner_named("lease-stranger");
    let payload = b"owned-stem";

    in_saga_session(vec![directory.grant(GrantMode::ReadWrite)], || {
        let handle = handle_for(&destination, "read-write", &owner);
        let saga_id = stage(&handle, &owner, &digest_of(payload), payload).saga_id;

        let refused = finalize(&saga_id, &stranger, true);
        assert_eq!(refused.state, AgentAssetSagaState::Refused);
        assert_eq!(refused.failure, Some(AgentAssetFailureKind::AccessDenied));
        assert_eq!(refused.finalize_owner, None);
        assert!(
            !destination.exists(),
            "a refused finalize must write nothing"
        );

        // The saga is still finalizable, which is what proves the refusal
        // claimed nothing rather than merely reporting nothing.
        let committed = finalize(&saga_id, &owner, true);
        assert_eq!(committed.state, AgentAssetSagaState::Committed);
        assert_eq!(committed.finalize_owner.as_deref(), Some("lease-owner"));
    });
}

#[test]
fn agent_asset_saga_cleanup_claims_once_and_sweeps_only_orphans() {
    let directory = TestDir::create();
    let owner = owner_named("lease-cleanup");
    let cleaned = b"cleaned-stem";
    let pending = b"pending-stem";

    in_saga_session(vec![directory.grant(GrantMode::ReadWrite)], || {
        let baseline = saga_row_count();
        let cleaned_handle = handle_for(&directory.join("cleaned.wav"), "read-write", &owner);
        let cleaned_saga = stage(&cleaned_handle, &owner, &digest_of(cleaned), cleaned).saga_id;
        assert!(staged_path_for(&cleaned_saga).unwrap().exists());

        let claimed = cleanup(Some(&cleaned_saga), &owner);
        assert_eq!(claimed.state, AgentAssetSagaState::Committed);
        assert_eq!(claimed.compensation, AgentAssetCompensation::Completed);
        assert_eq!(claimed.cleanup_owner.as_deref(), Some("lease-cleanup"));
        assert!(!staged_path_for(&cleaned_saga).unwrap().exists());

        let repeated = cleanup(Some(&cleaned_saga), &owner);
        assert_eq!(repeated.state, AgentAssetSagaState::Refused);
        assert_eq!(repeated.failure, Some(AgentAssetFailureKind::AlreadyOwned));
        assert_eq!(repeated.compensation, AgentAssetCompensation::Completed);
        assert_eq!(repeated.cleanup_owner.as_deref(), Some("lease-cleanup"));
        assert!(
            read_sagas()
                .get(&cleaned_saga)
                .expect("a cleaned saga still answers a repeat claim")
                .staged_path
                .is_none(),
            "a cleaned saga must not keep staged bytes behind the retained row"
        );

        let pending_handle = handle_for(&directory.join("pending.wav"), "read-write", &owner);
        let pending_saga = stage(&pending_handle, &owner, &digest_of(pending), pending).saga_id;
        let orphan = staged_path_for(&new_saga_id()).unwrap();
        fs::write(&orphan, b"abandoned").expect("orphan should be planted");

        let swept = cleanup(None, &owner);
        assert_eq!(swept.state, AgentAssetSagaState::Committed);
        assert_eq!(
            swept.message.as_deref(),
            Some("Removed 1 orphaned staged asset files")
        );
        assert!(!orphan.exists(), "an orphan tmp file must be swept");
        assert!(
            staged_path_for(&pending_saga).unwrap().exists(),
            "a live external-pending saga keeps its staged bytes"
        );
        assert_eq!(
            saga_row_count(),
            baseline + 1,
            "the sweep must release the cleaned saga's row and keep only the pending one"
        );
        assert!(
            read_sagas().get(&cleaned_saga).is_none(),
            "the sweep must remove the cleaned saga's row"
        );
    });
}

#[test]
fn agent_asset_saga_cleanup_by_another_owner_claims_nothing() {
    let directory = TestDir::create();
    let destination = directory.join("stem.wav");
    let owner = owner_named("lease-owner");
    let stranger = owner_named("lease-stranger");
    let payload = b"guarded-stem";

    in_saga_session(vec![directory.grant(GrantMode::ReadWrite)], || {
        let handle = handle_for(&destination, "read-write", &owner);
        let saga_id = stage(&handle, &owner, &digest_of(payload), payload).saga_id;

        let refused = cleanup(Some(&saga_id), &stranger);
        assert_eq!(refused.state, AgentAssetSagaState::Refused);
        assert_eq!(refused.failure, Some(AgentAssetFailureKind::AccessDenied));
        assert_eq!(refused.cleanup_owner, None);
        assert!(
            staged_path_for(&saga_id).unwrap().exists(),
            "a refused cleanup must leave the staged bytes behind"
        );

        let committed = finalize(&saga_id, &owner, true);
        assert_eq!(committed.state, AgentAssetSagaState::Committed);
        assert!(destination.exists());
    });
}

#[test]
fn agent_asset_saga_answers_a_stale_owner_with_full_receipts() {
    let directory = TestDir::create();
    let owner = AgentWorkOwner {
        run_id: "run-retired".to_string(),
        work_id: "work-retired".to_string(),
        lease_id: "lease-retired".to_string(),
        cancellation_generation: u64::MAX,
    };
    let exported = b"stale-owner-stem";
    let abandoned = b"stale-owner-abandoned";

    in_saga_session(vec![directory.grant(GrantMode::ReadWrite)], || {
        let export_handle = handle_for(&directory.join("export.wav"), "read-write", &owner);
        let staged = stage(&export_handle, &owner, &digest_of(exported), exported);
        assert_eq!(staged.state, AgentAssetSagaState::ExternalPending);
        assert_eq!(staged.owner, owner);

        let committed = finalize(&staged.saga_id, &owner, true);
        assert_eq!(committed.state, AgentAssetSagaState::Committed);
        assert_eq!(committed.owner, owner);

        let abandon_handle = handle_for(&directory.join("abandon.wav"), "read-write", &owner);
        let abandoned_saga =
            stage(&abandon_handle, &owner, &digest_of(abandoned), abandoned).saga_id;
        let swept = cleanup(Some(&abandoned_saga), &owner);
        assert_eq!(swept.state, AgentAssetSagaState::Committed);
        assert_eq!(swept.compensation, AgentAssetCompensation::Completed);
        assert_eq!(swept.owner, owner);
    });
}
