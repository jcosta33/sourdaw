//! Agent-driven asset effects, run as sagas over handles the user already approved.
//!
//! An agent that imports a sample or exports a stem is acting on the musician's
//! own files, and the two halves of that act fail differently: reading is one
//! step that either produced bytes or did not, while writing is a staged
//! effect whose visible half — replacing a file on disk — happens outside this
//! process' control of when the agent's run ends. Every command here therefore
//! answers with an [`AgentAssetSagaReceipt`] rather than with a bare success:
//! the receipt names what state the effect reached and what compensation is
//! still available for it, so a caller that crashed between staging and
//! finalizing can find the staged bytes again instead of leaving them behind.
//!
//! Domain outcomes are receipts, not errors. A refused path, an unknown
//! handle, a digest that did not match — each is something the caller asked
//! for and did not get, and each has to be reportable *with* its owner and its
//! compensation state. `Err` is reserved for input that never formed a
//! request at all: unparseable JSON, a malformed handle id, a payload over the
//! IPC limit.
//!
//! No command here takes a path except [`agent_asset_register_handle`], and
//! that one can only name a path the grant registry already admits. Every
//! other command takes an opaque handle id, so the only filenames an agent can
//! reach are the ones a user picked in a native dialog. A handle is re-checked
//! against the live registry at every use: a grant the user replaced or
//! dropped stops the handle with it, rather than leaving a minted id as a
//! standing capability.
//!
//! Handles are in-memory and session-scoped on purpose. Grants persist because
//! they record what a user chose; a handle records only that this process
//! resolved that choice once, and restoring one across a launch would be
//! claiming an approval the registry is the sole record of.

mod cleanup;
mod export;
mod handles;
mod import;
mod state;
mod types;

pub use self::cleanup::agent_asset_cleanup;
pub use self::export::{agent_asset_finalize_export, agent_asset_stage_export};
pub use self::handles::agent_asset_register_handle;
pub use self::import::agent_asset_import;
pub(crate) use self::state::{AssetHandle, RegisteredAsset};
pub use self::types::{
    AgentAssetCompensation, AgentAssetDeclaredMetadata, AgentAssetExportAuthorization,
    AgentAssetFailureKind, AgentAssetMetadata, AgentAssetSagaError, AgentAssetSagaReceipt,
    AgentAssetSagaState, AgentWorkOwner, AssetHandleMode,
};

#[cfg(test)]
pub(crate) use self::state::{registered_asset, with_handles_for_test};

#[cfg(test)]
mod tests;
