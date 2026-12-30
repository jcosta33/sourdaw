use std::path::PathBuf;

use serde_json::Value;

use super::state::{
    new_handle_id, new_saga_id, parse_owner, read_handles, write_handles, OPERATION_REGISTER_HANDLE,
};
use super::types::{
    AgentAssetCompensation, AgentAssetFailureKind, AgentAssetSagaError, AgentAssetSagaReceipt,
    AgentAssetSagaState, AssetHandleMode,
};
use super::AssetHandle;
use crate::commands::filesystem::grant_registry;
use crate::commands::filesystem::{resolve_existing_file_path, resolve_writable_file_path};

/// Why a handle did not resolve: it was never minted, or the grant behind it
/// no longer admits what it names.
pub(super) enum HandleRefusal {
    Unknown,
    ReadOnly,
    NoLongerGranted,
}

impl HandleRefusal {
    pub(super) fn failure(&self) -> AgentAssetFailureKind {
        match self {
            Self::Unknown => AgentAssetFailureKind::HandleUnknown,
            Self::ReadOnly | Self::NoLongerGranted => AgentAssetFailureKind::AccessDenied,
        }
    }

    pub(super) fn message(self) -> String {
        match self {
            Self::Unknown => "No asset handle with that id",
            Self::ReadOnly => "Asset handle is read-only",
            Self::NoLongerGranted => "Asset handle is no longer granted",
        }
        .to_string()
    }
}

/// Resolve a handle at `mode`, re-checking the grant that justified it.
///
/// The registry check is not a repeat of the mint-time one: a grant can be
/// replaced by a narrower pick or dropped between the two, and a handle that
/// kept working past that would be a capability outliving the approval it was
/// cut from.
pub(super) fn resolve_handle(
    handle_id: &str,
    mode: AssetHandleMode,
) -> Result<PathBuf, HandleRefusal> {
    let handle = read_handles()
        .get(handle_id)
        .cloned()
        .ok_or(HandleRefusal::Unknown)?;

    if mode == AssetHandleMode::ReadWrite && handle.mode == AssetHandleMode::Read {
        return Err(HandleRefusal::ReadOnly);
    }
    if !grant_registry::admits(&handle.canonical, mode.grant_mode()) {
        return Err(HandleRefusal::NoLongerGranted);
    }
    Ok(handle.canonical)
}

/// Mint a handle for one path the user already granted.
///
/// The only command here that takes a path, and it cannot widen anything: the
/// resolver applies the private-state refusal and the allowed roots, and the
/// registry check after it means a handle exists only where a user's own pick
/// reaches. A built-in root is deliberately not enough — a handle must be
/// revocable, and only a grant can be revoked.
pub async fn agent_asset_register_handle(
    path: String,
    mode: String,
    owner: Value,
) -> Result<AgentAssetSagaReceipt, String> {
    register_handle(path, mode, owner).map_err(|error| error.to_string())
}

fn register_handle(
    path: String,
    mode: String,
    owner: Value,
) -> Result<AgentAssetSagaReceipt, AgentAssetSagaError> {
    let owner = parse_owner(owner)?;
    let mode = AssetHandleMode::parse(&mode)?;
    let saga_id = new_saga_id();

    let resolved = match mode {
        AssetHandleMode::Read => resolve_existing_file_path(&path),
        AssetHandleMode::ReadWrite => resolve_writable_file_path(&path),
    };
    let canonical = match resolved {
        Ok(canonical) => canonical,
        Err(message) => {
            return Ok(AgentAssetSagaReceipt::failed(
                saga_id,
                owner,
                OPERATION_REGISTER_HANDLE,
                AgentAssetFailureKind::AccessDenied,
                AgentAssetCompensation::NotNeeded,
                message.to_string(),
            ));
        }
    };
    if !grant_registry::admits(&canonical, mode.grant_mode()) {
        return Ok(AgentAssetSagaReceipt::failed(
            saga_id,
            owner,
            OPERATION_REGISTER_HANDLE,
            AgentAssetFailureKind::AccessDenied,
            AgentAssetCompensation::NotNeeded,
            "Path is not covered by a file grant".to_string(),
        ));
    }

    let handle_id = new_handle_id();
    write_handles().insert(handle_id.clone(), AssetHandle { canonical, mode });

    let mut receipt = AgentAssetSagaReceipt::new(
        saga_id,
        owner,
        OPERATION_REGISTER_HANDLE,
        AgentAssetSagaState::Committed,
        AgentAssetCompensation::NotNeeded,
    );
    receipt.handle_id = Some(handle_id);
    Ok(receipt)
}
