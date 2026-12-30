use std::fs;

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::handles::resolve_handle;
use super::state::{
    hex_digest, new_saga_id, parse_owner, validate_handle_id, write_assets, OPERATION_IMPORT,
};
use super::types::{
    AgentAssetCompensation, AgentAssetDeclaredMetadata, AgentAssetFailureKind, AgentAssetMetadata,
    AgentAssetSagaError, AgentAssetSagaReceipt, AgentAssetSagaState, AssetHandleMode,
};
use super::RegisteredAsset;
use crate::commands::filesystem::ensure_file_ipc_size;

/// What the bytes say they are. WAV is recognised by parsing it, so a file
/// named `.wav` that is not one reports no format rather than a format it
/// cannot back up.
fn derive_metadata(bytes: &[u8]) -> AgentAssetMetadata {
    let mut metadata = AgentAssetMetadata {
        byte_length: bytes.len() as u64,
        format: None,
        sample_rate: None,
        channels: None,
        frame_count: None,
    };

    if let Ok(reader) = hound::WavReader::new(std::io::Cursor::new(bytes)) {
        let spec = reader.spec();
        metadata.format = Some("wav".to_string());
        metadata.sample_rate = Some(spec.sample_rate);
        metadata.channels = Some(spec.channels);
        metadata.frame_count = Some(u64::from(reader.duration()));
    }

    metadata
}

/// The first declared field the bytes disagree with, by its wire name.
fn declared_mismatch(
    declared: &AgentAssetDeclaredMetadata,
    derived: &AgentAssetMetadata,
) -> Option<&'static str> {
    if matches!(declared.byte_length, Some(value) if value != derived.byte_length) {
        return Some("byteLength");
    }
    if declared.format.is_some() && declared.format != derived.format {
        return Some("format");
    }
    if declared.sample_rate.is_some() && declared.sample_rate != derived.sample_rate {
        return Some("sampleRate");
    }
    if declared.channels.is_some() && declared.channels != derived.channels {
        return Some("channels");
    }
    None
}

/// Read one granted file once, content-address it, and register what it is.
///
/// The hash, the metadata and the registered asset all come from the same
/// owned buffer. Re-opening the path to answer a second question would leave a
/// window where the file on disk is not the file the asset id names.
pub async fn agent_asset_import(
    handle_id: String,
    owner: Value,
    declared: Value,
) -> Result<AgentAssetSagaReceipt, String> {
    import_asset(handle_id, owner, declared).map_err(|error| error.to_string())
}

fn import_asset(
    handle_id: String,
    owner: Value,
    declared: Value,
) -> Result<AgentAssetSagaReceipt, AgentAssetSagaError> {
    let owner = parse_owner(owner)?;
    validate_handle_id(&handle_id)?;
    let declared: AgentAssetDeclaredMetadata =
        serde_json::from_value(declared).map_err(AgentAssetSagaError::MalformedDeclaredMetadata)?;
    let saga_id = new_saga_id();

    let path = match resolve_handle(&handle_id, AssetHandleMode::Read) {
        Ok(path) => path,
        Err(refusal) => {
            let failure = refusal.failure();
            let mut receipt = AgentAssetSagaReceipt::refused(
                saga_id,
                owner,
                OPERATION_IMPORT,
                failure,
                AgentAssetCompensation::NotNeeded,
                refusal.message(),
            );
            receipt.handle_id = Some(handle_id);
            return Ok(receipt);
        }
    };

    let size = fs::metadata(&path)
        .map_err(AgentAssetSagaError::ReadAssetMetadata)?
        .len();
    ensure_file_ipc_size(size, "agent_asset_import").map_err(AgentAssetSagaError::Filesystem)?;
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) => {
            let mut receipt = AgentAssetSagaReceipt::failed(
                saga_id,
                owner,
                OPERATION_IMPORT,
                AgentAssetFailureKind::IoError,
                AgentAssetCompensation::NotNeeded,
                format!("Failed to read the asset: {error}"),
            );
            receipt.handle_id = Some(handle_id);
            return Ok(receipt);
        }
    };

    let content_hash = hex_digest(Sha256::digest(&bytes));
    let metadata = derive_metadata(&bytes);

    if let Some(field) = declared_mismatch(&declared, &metadata) {
        let mut receipt = AgentAssetSagaReceipt::failed(
            saga_id,
            owner,
            OPERATION_IMPORT,
            AgentAssetFailureKind::MetadataMismatch,
            AgentAssetCompensation::NotNeeded,
            format!("Declared {field} does not match the asset bytes"),
        );
        receipt.handle_id = Some(handle_id);
        receipt.metadata = Some(metadata);
        return Ok(receipt);
    }

    let asset_id = format!("sha256:{content_hash}");
    write_assets().insert(
        asset_id.clone(),
        RegisteredAsset {
            handle_id: handle_id.clone(),
            metadata: metadata.clone(),
        },
    );

    let mut receipt = AgentAssetSagaReceipt::new(
        saga_id,
        owner,
        OPERATION_IMPORT,
        AgentAssetSagaState::Committed,
        AgentAssetCompensation::NotNeeded,
    );
    receipt.handle_id = Some(handle_id);
    receipt.asset_id = Some(asset_id);
    receipt.content_hash = Some(content_hash);
    receipt.metadata = Some(metadata);
    Ok(receipt)
}
