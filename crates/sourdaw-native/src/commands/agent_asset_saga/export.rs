use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::handles::resolve_handle;
use super::state::{
    hex_digest, new_saga_id, parse_owner, staged_path_for, validate_handle_id, validate_sha256,
    write_sagas, SagaRow, OPERATION_FINALIZE_EXPORT, OPERATION_STAGE_EXPORT,
};
use super::types::{
    AgentAssetCompensation, AgentAssetExportAuthorization, AgentAssetFailureKind,
    AgentAssetSagaError, AgentAssetSagaReceipt, AgentAssetSagaState, AgentWorkOwner,
    AssetHandleMode,
};
use crate::commands::filesystem::{
    ensure_file_ipc_size, replace_file_atomically, resolve_writable_file_path,
};

/// Chunk size for the staged-to-destination copy. The staged file is already
/// bounded by the IPC limit, but streaming it keeps a gigabyte export off the
/// heap a second time.
const COPY_CHUNK_BYTES: usize = 64 * 1024;

/// Put the export's bytes somewhere durable and prove they are the bytes the
/// caller meant, without touching the destination.
///
/// The staged file is re-read and re-hashed rather than trusted from the
/// buffer that was just written: what the finalize will copy is the file, and
/// a disk that wrote something else is exactly the failure this is here to
/// catch before the musician's own file is replaced.
pub async fn agent_asset_stage_export(
    destination_handle_id: String,
    owner: Value,
    expected_sha256: String,
    data: &[u8],
) -> Result<AgentAssetSagaReceipt, String> {
    stage_export(destination_handle_id, owner, expected_sha256, data)
        .map_err(|error| error.to_string())
}

fn stage_export(
    destination_handle_id: String,
    owner: Value,
    expected_sha256: String,
    data: &[u8],
) -> Result<AgentAssetSagaReceipt, AgentAssetSagaError> {
    let owner = parse_owner(owner)?;
    validate_handle_id(&destination_handle_id)?;
    validate_sha256(&expected_sha256)?;
    ensure_file_ipc_size(data.len() as u64, "agent_asset_stage_export")
        .map_err(AgentAssetSagaError::Filesystem)?;
    let saga_id = new_saga_id();

    if let Err(refusal) = resolve_handle(&destination_handle_id, AssetHandleMode::ReadWrite) {
        let failure = refusal.failure();
        let mut receipt = AgentAssetSagaReceipt::refused(
            saga_id,
            owner,
            OPERATION_STAGE_EXPORT,
            failure,
            AgentAssetCompensation::NotNeeded,
            refusal.message(),
        );
        receipt.handle_id = Some(destination_handle_id);
        return Ok(receipt);
    }

    let staged_path = staged_path_for(&saga_id)?;
    write_sagas().insert(
        saga_id.clone(),
        SagaRow {
            owner: owner.clone(),
            staged_path: Some(staged_path.clone()),
            destination_handle: destination_handle_id.clone(),
            expected_sha256: expected_sha256.clone(),
            finalize_owner: None,
            cleanup_owner: None,
        },
    );

    if let Err(error) = write_staged_file(&staged_path, data) {
        forget_staged_bytes(&saga_id);
        let mut receipt = AgentAssetSagaReceipt::failed(
            saga_id,
            owner,
            OPERATION_STAGE_EXPORT,
            AgentAssetFailureKind::IoError,
            AgentAssetCompensation::Completed,
            error.to_string(),
        );
        receipt.handle_id = Some(destination_handle_id);
        return Ok(receipt);
    }

    let staged_hash = match fs::read(&staged_path) {
        Ok(bytes) => hex_digest(Sha256::digest(&bytes)),
        Err(error) => {
            let _ = fs::remove_file(&staged_path);
            forget_staged_bytes(&saga_id);
            let mut receipt = AgentAssetSagaReceipt::failed(
                saga_id,
                owner,
                OPERATION_STAGE_EXPORT,
                AgentAssetFailureKind::IoError,
                AgentAssetCompensation::Completed,
                format!("Failed to re-read the staged asset: {error}"),
            );
            receipt.handle_id = Some(destination_handle_id);
            return Ok(receipt);
        }
    };

    if staged_hash != expected_sha256 {
        let _ = fs::remove_file(&staged_path);
        forget_staged_bytes(&saga_id);
        let mut receipt = AgentAssetSagaReceipt::failed(
            saga_id,
            owner,
            OPERATION_STAGE_EXPORT,
            AgentAssetFailureKind::VerificationFailed,
            AgentAssetCompensation::Completed,
            "Staged bytes did not match the expected digest".to_string(),
        );
        receipt.handle_id = Some(destination_handle_id);
        receipt.content_hash = Some(staged_hash);
        return Ok(receipt);
    }

    let mut receipt = AgentAssetSagaReceipt::new(
        saga_id,
        owner,
        OPERATION_STAGE_EXPORT,
        AgentAssetSagaState::ExternalPending,
        AgentAssetCompensation::Available,
    );
    receipt.handle_id = Some(destination_handle_id);
    receipt.content_hash = Some(expected_sha256);
    Ok(receipt)
}

/// Write the staged file, refusing to reuse a name that already exists.
fn write_staged_file(staged_path: &Path, data: &[u8]) -> Result<(), AgentAssetSagaError> {
    if let Some(parent) = staged_path.parent() {
        fs::create_dir_all(parent).map_err(AgentAssetSagaError::CreateStagingDirectory)?;
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(staged_path)
        .map_err(AgentAssetSagaError::CreateStagedAsset)?;
    file.write_all(data)
        .map_err(AgentAssetSagaError::WriteStagedAsset)?;
    file.sync_all()
        .map_err(AgentAssetSagaError::SyncStagedAsset)
}

/// Record that a saga no longer has staged bytes, keeping the row so a later
/// finalize or cleanup answers about a saga that existed rather than one that
/// never did.
fn forget_staged_bytes(saga_id: &str) {
    if let Some(row) = write_sagas().get_mut(saga_id) {
        row.staged_path = None;
    }
}

/// The outcome of trying to take the one finalize claim on a saga.
enum FinalizeClaim {
    Claimed(SagaRow),
    Refused(Box<AgentAssetSagaReceipt>),
}

/// Take the claim under one write lock, so two concurrent finalizes cannot
/// both find the saga unclaimed and both replace the destination.
fn claim_finalize(saga_id: &str, owner: &AgentWorkOwner) -> FinalizeClaim {
    let mut rows = write_sagas();
    let Some(row) = rows.get_mut(saga_id) else {
        return FinalizeClaim::Refused(Box::new(AgentAssetSagaReceipt::refused(
            saga_id.to_string(),
            owner.clone(),
            OPERATION_FINALIZE_EXPORT,
            AgentAssetFailureKind::HandleUnknown,
            AgentAssetCompensation::NotNeeded,
            "No staged export with that saga id".to_string(),
        )));
    };

    if &row.owner != owner {
        let mut receipt = AgentAssetSagaReceipt::refused(
            saga_id.to_string(),
            owner.clone(),
            OPERATION_FINALIZE_EXPORT,
            AgentAssetFailureKind::AccessDenied,
            compensation_for(row),
            "Saga belongs to another work owner".to_string(),
        );
        receipt.handle_id = Some(row.destination_handle.clone());
        return FinalizeClaim::Refused(Box::new(receipt));
    }

    if let Some(finalize_owner) = row.finalize_owner.clone() {
        let mut receipt = AgentAssetSagaReceipt::refused(
            saga_id.to_string(),
            owner.clone(),
            OPERATION_FINALIZE_EXPORT,
            AgentAssetFailureKind::AlreadyOwned,
            compensation_for(row),
            "Saga has already been finalized".to_string(),
        );
        receipt.handle_id = Some(row.destination_handle.clone());
        receipt.finalize_owner = Some(finalize_owner);
        receipt.cleanup_owner = row.cleanup_owner.clone();
        return FinalizeClaim::Refused(Box::new(receipt));
    }

    row.finalize_owner = Some(owner.lease_id.clone());
    FinalizeClaim::Claimed(row.clone())
}

/// What is still undoable about a saga: staged bytes exist, or they do not.
pub(super) fn compensation_for(row: &SagaRow) -> AgentAssetCompensation {
    if row.staged_path.is_some() {
        AgentAssetCompensation::Available
    } else {
        AgentAssetCompensation::NotNeeded
    }
}

/// Release a claim a finalize did not consume.
///
/// A missing authorization is a precondition the caller can still supply, so
/// the saga has to stay finalizable; keeping the claim would strand staged
/// bytes that nothing is allowed to commit.
fn release_finalize_claim(saga_id: &str) {
    if let Some(row) = write_sagas().get_mut(saga_id) {
        row.finalize_owner = None;
    }
}

/// Replace the destination with the staged bytes, or leave it untouched.
///
/// The digest is computed over the bytes as they are copied and checked before
/// the closure returns, so a mismatch fails inside `replace_file_atomically`:
/// it unlinks its own sibling temp file and the destination never learns the
/// attempt happened. Hashing first and copying second would re-read the staged
/// file twice and leave a window between the two.
pub async fn agent_asset_finalize_export(
    saga_id: String,
    owner: Value,
    authorization: Value,
) -> Result<AgentAssetSagaReceipt, String> {
    finalize_export(saga_id, owner, authorization).map_err(|error| error.to_string())
}

fn finalize_export(
    saga_id: String,
    owner: Value,
    authorization: Value,
) -> Result<AgentAssetSagaReceipt, AgentAssetSagaError> {
    let owner = parse_owner(owner)?;
    let authorization: AgentAssetExportAuthorization = serde_json::from_value(authorization)
        .map_err(AgentAssetSagaError::MalformedAuthorization)?;

    let row = match claim_finalize(&saga_id, &owner) {
        FinalizeClaim::Claimed(row) => row,
        FinalizeClaim::Refused(receipt) => return Ok(*receipt),
    };

    let outcome = finalize_claimed_saga(&saga_id, &owner, &authorization, &row);
    if outcome.state != AgentAssetSagaState::Committed
        && outcome.failure != Some(AgentAssetFailureKind::VerificationFailed)
    {
        release_finalize_claim(&saga_id);
    }
    Ok(outcome)
}

fn finalize_claimed_saga(
    saga_id: &str,
    owner: &AgentWorkOwner,
    authorization: &AgentAssetExportAuthorization,
    row: &SagaRow,
) -> AgentAssetSagaReceipt {
    // A saga-authority problem is a refusal; an operation that could not be
    // performed is a failure. Both carry the destination handle so a caller
    // can tell which export the receipt is about.
    let unmet = |state, failure, compensation, message: String| {
        let mut receipt = AgentAssetSagaReceipt::unmet(
            saga_id.to_string(),
            owner.clone(),
            OPERATION_FINALIZE_EXPORT,
            state,
            failure,
            compensation,
            message,
        );
        receipt.handle_id = Some(row.destination_handle.clone());
        receipt
    };

    let Some(staged_path) = row.staged_path.clone() else {
        return unmet(
            AgentAssetSagaState::Refused,
            AgentAssetFailureKind::HandleUnknown,
            AgentAssetCompensation::NotNeeded,
            "Saga has no staged bytes left to finalize".to_string(),
        );
    };

    let handle_path = match resolve_handle(&row.destination_handle, AssetHandleMode::ReadWrite) {
        Ok(path) => path,
        Err(refusal) => {
            let failure = refusal.failure();
            return unmet(
                AgentAssetSagaState::Refused,
                failure,
                AgentAssetCompensation::Available,
                refusal.message(),
            );
        }
    };
    let destination = match resolve_writable_file_path(&handle_path.to_string_lossy()) {
        Ok(destination) => destination,
        Err(message) => {
            return unmet(
                AgentAssetSagaState::Failed,
                AgentAssetFailureKind::AccessDenied,
                AgentAssetCompensation::Available,
                message.to_string(),
            );
        }
    };

    if destination.exists() && !authorization.overwrite {
        return unmet(
            AgentAssetSagaState::Failed,
            AgentAssetFailureKind::AuthorizationRequired,
            AgentAssetCompensation::Available,
            "Destination exists and the caller did not authorize an overwrite".to_string(),
        );
    }

    let mismatch = std::cell::Cell::new(false);
    let written = replace_file_atomically(&destination, |file| {
        copy_verified(&staged_path, file, &row.expected_sha256, &mismatch)
            .map_err(|error| error.to_string())
    });
    if let Err(message) = written {
        let failure = if mismatch.get() {
            AgentAssetFailureKind::VerificationFailed
        } else {
            AgentAssetFailureKind::IoError
        };
        return unmet(
            AgentAssetSagaState::Failed,
            failure,
            AgentAssetCompensation::Available,
            message.to_string(),
        );
    }

    let _ = fs::remove_file(&staged_path);
    if let Some(stored) = write_sagas().get_mut(saga_id) {
        stored.staged_path = None;
        stored.cleanup_owner = Some(owner.lease_id.clone());
    }

    let mut receipt = AgentAssetSagaReceipt::new(
        saga_id.to_string(),
        owner.clone(),
        OPERATION_FINALIZE_EXPORT,
        AgentAssetSagaState::Committed,
        AgentAssetCompensation::NotNeeded,
    );
    receipt.handle_id = Some(row.destination_handle.clone());
    receipt.content_hash = Some(row.expected_sha256.clone());
    receipt.finalize_owner = Some(owner.lease_id.clone());
    receipt.cleanup_owner = Some(owner.lease_id.clone());
    receipt
}

/// Copy the staged bytes into `file`, hashing them on the way, and refuse the
/// write if the digest is not the one the stage recorded.
fn copy_verified(
    staged_path: &Path,
    file: &mut fs::File,
    expected_sha256: &str,
    mismatch: &std::cell::Cell<bool>,
) -> Result<(), AgentAssetSagaError> {
    let mut source = fs::File::open(staged_path).map_err(AgentAssetSagaError::OpenStagedAsset)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; COPY_CHUNK_BYTES];

    loop {
        let read = source
            .read(&mut buffer)
            .map_err(AgentAssetSagaError::ReadStagedAsset)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        file.write_all(&buffer[..read])
            .map_err(AgentAssetSagaError::WriteDestination)?;
    }

    if hex_digest(hasher.finalize()) != expected_sha256 {
        mismatch.set(true);
        return Err(AgentAssetSagaError::StagedDigestMismatch);
    }
    Ok(())
}
