use serde_json::Value;

use super::super::handles::HandleRefusal;
use super::super::state::{
    new_handle_id, parse_owner, read_assets, read_handles, HANDLE_ID_PREFIX,
};
use super::super::types::{
    AgentAssetCompensation, AgentAssetFailureKind, AgentAssetSagaError, AgentAssetSagaState,
    AgentWorkOwner,
};
use super::super::{agent_asset_import, registered_asset};
use super::support::*;
use crate::commands::filesystem::{grant_registry::GrantMode, FileRefusal};

#[test]
fn handle_refusals_keep_their_text_and_failure_kind() {
    for (refusal, failure, message) in [
        (
            HandleRefusal::Unknown,
            AgentAssetFailureKind::HandleUnknown,
            "No asset handle with that id",
        ),
        (
            HandleRefusal::ReadOnly,
            AgentAssetFailureKind::AccessDenied,
            "Asset handle is read-only",
        ),
        (
            HandleRefusal::NoLongerGranted,
            AgentAssetFailureKind::AccessDenied,
            "Asset handle is no longer granted",
        ),
    ] {
        assert_eq!(refusal.failure(), failure);
        assert_eq!(refusal.message(), message);
    }
}

#[test]
fn agent_asset_saga_register_handle_refuses_an_ungranted_path() {
    let directory = TestDir::create();
    let sample = directory.file("kick.bin", b"kick");
    let owner = owner_named("lease-register");

    let refused = in_saga_session(Vec::new(), || {
        let receipt = register(&sample, "read", &owner);
        assert!(
            read_handles().is_empty(),
            "a refused path must mint no handle"
        );
        receipt
    });

    assert_eq!(refused.state, AgentAssetSagaState::Failed);
    assert_eq!(refused.failure, Some(AgentAssetFailureKind::AccessDenied));
    assert_eq!(refused.handle_id, None);
}

#[test]
fn agent_asset_saga_register_handle_refuses_a_built_in_root_path_without_a_grant() {
    let sample = BuiltInRootFile::create();
    let owner = owner_named("lease-builtin-root");

    let refused = in_saga_session(Vec::new(), || register(sample.path(), "read", &owner));

    assert_eq!(refused.state, AgentAssetSagaState::Failed);
    assert_eq!(refused.failure, Some(AgentAssetFailureKind::AccessDenied));
    assert_eq!(refused.handle_id, None);
    assert_eq!(
        refused.message.as_deref(),
        Some("Path is not covered by a file grant")
    );
}

#[test]
fn agent_asset_saga_register_handle_mints_for_a_granted_path() {
    let directory = TestDir::create();
    let sample = directory.file("kick.bin", b"kick");
    let owner = owner_named("lease-register");

    let granted = in_saga_session(vec![directory.grant(GrantMode::Read)], || {
        register(&sample, "read", &owner)
    });

    assert_eq!(granted.state, AgentAssetSagaState::Committed);
    assert_eq!(granted.compensation, AgentAssetCompensation::NotNeeded);
    assert!(granted
        .handle_id
        .expect("a granted path should mint a handle")
        .starts_with(HANDLE_ID_PREFIX));
}

#[test]
fn agent_asset_saga_errors_print_the_text_the_renderer_receives() {
    let io = || std::io::Error::other("disk gone");
    for (error, text) in [
        (
            AgentAssetSagaError::UnknownHandleMode("write".to_string()),
            "Unknown asset handle mode: write",
        ),
        (
            AgentAssetSagaError::MalformedHandleId,
            "Asset handle id is malformed",
        ),
        (
            AgentAssetSagaError::MalformedSha256,
            "Expected SHA-256 must be a 64-character lowercase hex digest",
        ),
        (
            AgentAssetSagaError::ReadAssetMetadata(io()),
            "Failed to read asset metadata: disk gone",
        ),
        (
            AgentAssetSagaError::CreateStagingDirectory(io()),
            "Failed to create the staging directory: disk gone",
        ),
        (
            AgentAssetSagaError::CreateStagedAsset(io()),
            "Failed to create the staged asset: disk gone",
        ),
        (
            AgentAssetSagaError::WriteStagedAsset(io()),
            "Failed to write the staged asset: disk gone",
        ),
        (
            AgentAssetSagaError::SyncStagedAsset(io()),
            "Failed to sync the staged asset: disk gone",
        ),
        (
            AgentAssetSagaError::OpenStagedAsset(io()),
            "Failed to open the staged asset: disk gone",
        ),
        (
            AgentAssetSagaError::ReadStagedAsset(io()),
            "Failed to read the staged asset: disk gone",
        ),
        (
            AgentAssetSagaError::WriteDestination(io()),
            "Failed to write the destination: disk gone",
        ),
        (
            AgentAssetSagaError::StagedDigestMismatch,
            "Staged bytes did not match the expected digest",
        ),
        (
            AgentAssetSagaError::Filesystem(FileRefusal::PayloadTooLarge {
                command: "agent_asset_import".to_string(),
            }),
            "agent_asset_import payload exceeds 1073741824-byte IPC limit",
        ),
    ] {
        assert_eq!(error.to_string(), text);
    }

    let malformed =
        serde_json::from_value::<AgentWorkOwner>(Value::Null).expect_err("null is not an owner");
    let expected = format!("Agent work owner is malformed: {malformed}");
    assert_eq!(
        parse_owner(Value::Null)
            .expect_err("null is not an owner")
            .to_string(),
        expected
    );
}

#[test]
fn agent_asset_saga_refuses_a_malformed_handle_id_before_lookup() {
    let owner = owner_named("lease-malformed");

    in_saga_session(Vec::new(), || {
        for malformed in ["/etc/passwd", "asset-handle-nope", ""] {
            let error = crate::block_on_test(agent_asset_import(
                malformed.to_string(),
                owner_value(&owner),
                no_declaration(),
            ))
            .expect_err("a malformed handle id must not reach a lookup");
            assert_eq!(error, "Asset handle id is malformed");
        }

        // A well-formed id naming nothing answers with a receipt, which is
        // what makes the errors above the pre-lookup refusal rather than
        // the ordinary "no such handle" outcome.
        let unknown = import(&new_handle_id(), &owner, no_declaration());
        assert_eq!(unknown.failure, Some(AgentAssetFailureKind::HandleUnknown));
    });
}

#[test]
fn agent_asset_saga_import_registers_the_content_address_and_echoes_the_owner() {
    let directory = TestDir::create();
    let bytes = b"snare-bytes";
    let sample = directory.file("snare.bin", bytes);
    let owner = owner_named("lease-import");

    in_saga_session(vec![directory.grant(GrantMode::Read)], || {
        let handle = handle_for(&sample, "read", &owner);
        let receipt = import(&handle, &owner, no_declaration());

        let expected = digest_of(bytes);
        assert_eq!(receipt.state, AgentAssetSagaState::Committed);
        assert_eq!(receipt.compensation, AgentAssetCompensation::NotNeeded);
        assert_eq!(receipt.content_hash.as_deref(), Some(expected.as_str()));
        assert_eq!(receipt.asset_id, Some(format!("sha256:{expected}")));
        assert_eq!(receipt.owner.run_id, "run-77");
        assert_eq!(receipt.owner.work_id, "work-31");
        assert_eq!(receipt.owner.lease_id, "lease-import");
        assert_eq!(receipt.owner.cancellation_generation, 4);

        let registered = registered_asset(&format!("sha256:{expected}"))
            .expect("a committed import should register its asset id");
        assert_eq!(registered.handle_id, handle);
        assert_eq!(registered.metadata.byte_length, bytes.len() as u64);
    });
}

#[test]
fn agent_asset_saga_import_refuses_a_declared_sample_rate_the_bytes_contradict() {
    let directory = TestDir::create();
    let wav = directory.join("loop.wav");
    write_test_wav(&wav, 44_100);
    let owner = owner_named("lease-declared");

    in_saga_session(vec![directory.grant(GrantMode::Read)], || {
        let handle = handle_for(&wav, "read", &owner);
        let receipt = import(&handle, &owner, serde_json::json!({ "sampleRate": 48_000 }));

        assert_eq!(receipt.state, AgentAssetSagaState::Failed);
        assert_eq!(
            receipt.failure,
            Some(AgentAssetFailureKind::MetadataMismatch)
        );
        assert_eq!(receipt.asset_id, None);
        assert!(
            read_assets().is_empty(),
            "a contradicted declaration must register nothing"
        );

        let metadata = receipt
            .metadata
            .expect("a mismatch receipt should carry what the bytes say");
        assert_eq!(metadata.format.as_deref(), Some("wav"));
        assert_eq!(metadata.sample_rate, Some(44_100));
        assert_eq!(metadata.channels, Some(1));
        assert_eq!(metadata.frame_count, Some(64));
    });
}
