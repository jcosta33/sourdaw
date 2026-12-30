use std::fs;
use std::path::PathBuf;

use serde_json::Value;

use super::export::compensation_for;
use super::state::{new_saga_id, parse_owner, staging_root, write_sagas, OPERATION_CLEANUP};
use super::types::{
    AgentAssetCompensation, AgentAssetFailureKind, AgentAssetSagaError, AgentAssetSagaReceipt,
    AgentAssetSagaState, AgentWorkOwner,
};

/// Drop staged bytes: one saga's, or every orphan under the staging root.
///
/// The sweep is what makes a crashed run recoverable rather than permanent:
/// staged files whose saga this process no longer has are bytes nothing can
/// finalize, and leaving them would grow the scratch root by one export per
/// abandoned run.
pub async fn agent_asset_cleanup(
    saga_id: Option<String>,
    owner: Value,
) -> Result<AgentAssetSagaReceipt, String> {
    cleanup(saga_id, owner).map_err(|error| error.to_string())
}

fn cleanup(
    saga_id: Option<String>,
    owner: Value,
) -> Result<AgentAssetSagaReceipt, AgentAssetSagaError> {
    let owner = parse_owner(owner)?;
    match saga_id {
        Some(saga_id) => Ok(cleanup_one_saga(saga_id, owner)),
        None => sweep_orphaned_stages(owner),
    }
}

fn cleanup_one_saga(saga_id: String, owner: AgentWorkOwner) -> AgentAssetSagaReceipt {
    let claimed = {
        let mut rows = write_sagas();
        let Some(row) = rows.get_mut(&saga_id) else {
            return AgentAssetSagaReceipt::refused(
                saga_id,
                owner,
                OPERATION_CLEANUP,
                AgentAssetFailureKind::HandleUnknown,
                AgentAssetCompensation::NotNeeded,
                "No staged export with that saga id".to_string(),
            );
        };

        if row.owner != owner {
            let mut receipt = AgentAssetSagaReceipt::refused(
                saga_id,
                owner,
                OPERATION_CLEANUP,
                AgentAssetFailureKind::AccessDenied,
                compensation_for(row),
                "Saga belongs to another work owner".to_string(),
            );
            receipt.handle_id = Some(row.destination_handle.clone());
            return receipt;
        }

        match row.cleanup_owner.clone() {
            Some(cleanup_owner) => Err((cleanup_owner, row.destination_handle.clone())),
            None => {
                row.cleanup_owner = Some(owner.lease_id.clone());
                Ok((row.staged_path.take(), row.destination_handle.clone()))
            }
        }
    };

    match claimed {
        Err((cleanup_owner, destination_handle)) => {
            let mut receipt = AgentAssetSagaReceipt::refused(
                saga_id,
                owner,
                OPERATION_CLEANUP,
                AgentAssetFailureKind::AlreadyOwned,
                AgentAssetCompensation::Completed,
                "Saga has already been cleaned up".to_string(),
            );
            receipt.handle_id = Some(destination_handle);
            receipt.cleanup_owner = Some(cleanup_owner);
            receipt
        }
        Ok((staged_path, destination_handle)) => {
            if let Some(staged_path) = staged_path {
                let _ = fs::remove_file(&staged_path);
            }
            let mut receipt = AgentAssetSagaReceipt::new(
                saga_id,
                owner.clone(),
                OPERATION_CLEANUP,
                AgentAssetSagaState::Committed,
                AgentAssetCompensation::Completed,
            );
            receipt.handle_id = Some(destination_handle);
            receipt.cleanup_owner = Some(owner.lease_id);
            receipt
        }
    }
}

fn sweep_orphaned_stages(
    owner: AgentWorkOwner,
) -> Result<AgentAssetSagaReceipt, AgentAssetSagaError> {
    let staging_root = staging_root()?;
    // A row with no staged path left has no compensation left either — a
    // committed finalize and a claimed cleanup both clear it already — so it
    // is safe to drop here. Later than the terminal action itself, because a
    // repeat claim right after that action still has to answer `already-owned`
    // from the same row.
    let live: Vec<PathBuf> = {
        let mut rows = write_sagas();
        rows.retain(|_, row| row.staged_path.is_some());
        rows.values()
            .filter_map(|row| row.staged_path.clone())
            .collect()
    };

    let mut removed = 0_u32;
    if let Ok(entries) = fs::read_dir(staging_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("tmp") {
                continue;
            }
            if live.contains(&path) {
                continue;
            }
            if fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }

    let mut receipt = AgentAssetSagaReceipt::new(
        new_saga_id(),
        owner,
        OPERATION_CLEANUP,
        AgentAssetSagaState::Committed,
        AgentAssetCompensation::Completed,
    );
    receipt.message = Some(format!("Removed {removed} orphaned staged asset files"));
    Ok(receipt)
}
