use serde::{Deserialize, Serialize};

use crate::commands::filesystem::{grant_registry::GrantMode, FileRefusal};

/// Why an asset command could not form a request, or why a staged write did
/// not land. Domain outcomes are receipts; this is what the module reports
/// when it never reached one, plus the write failures a receipt carries as
/// its message.
#[derive(Debug)]
pub enum AgentAssetSagaError {
    UnknownHandleMode(String),
    MalformedOwner(serde_json::Error),
    MalformedHandleId,
    MalformedSha256,
    MalformedDeclaredMetadata(serde_json::Error),
    MalformedAuthorization(serde_json::Error),
    ReadAssetMetadata(std::io::Error),
    CreateStagingDirectory(std::io::Error),
    CreateStagedAsset(std::io::Error),
    WriteStagedAsset(std::io::Error),
    SyncStagedAsset(std::io::Error),
    OpenStagedAsset(std::io::Error),
    ReadStagedAsset(std::io::Error),
    WriteDestination(std::io::Error),
    StagedDigestMismatch,
    /// A refusal from the shared filesystem helpers.
    Filesystem(FileRefusal),
}

impl std::fmt::Display for AgentAssetSagaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownHandleMode(mode) => write!(f, "Unknown asset handle mode: {mode}"),
            Self::MalformedOwner(error) => write!(f, "Agent work owner is malformed: {error}"),
            Self::MalformedHandleId => f.write_str("Asset handle id is malformed"),
            Self::MalformedSha256 => {
                f.write_str("Expected SHA-256 must be a 64-character lowercase hex digest")
            }
            Self::MalformedDeclaredMetadata(error) => {
                write!(f, "Declared asset metadata is malformed: {error}")
            }
            Self::MalformedAuthorization(error) => {
                write!(f, "Export authorization is malformed: {error}")
            }
            Self::ReadAssetMetadata(error) => write!(f, "Failed to read asset metadata: {error}"),
            Self::CreateStagingDirectory(error) => {
                write!(f, "Failed to create the staging directory: {error}")
            }
            Self::CreateStagedAsset(error) => {
                write!(f, "Failed to create the staged asset: {error}")
            }
            Self::WriteStagedAsset(error) => write!(f, "Failed to write the staged asset: {error}"),
            Self::SyncStagedAsset(error) => write!(f, "Failed to sync the staged asset: {error}"),
            Self::OpenStagedAsset(error) => write!(f, "Failed to open the staged asset: {error}"),
            Self::ReadStagedAsset(error) => write!(f, "Failed to read the staged asset: {error}"),
            Self::WriteDestination(error) => write!(f, "Failed to write the destination: {error}"),
            Self::StagedDigestMismatch => {
                f.write_str("Staged bytes did not match the expected digest")
            }
            Self::Filesystem(refusal) => refusal.fmt(f),
        }
    }
}

impl std::error::Error for AgentAssetSagaError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MalformedOwner(error)
            | Self::MalformedDeclaredMetadata(error)
            | Self::MalformedAuthorization(error) => Some(error),
            Self::ReadAssetMetadata(error)
            | Self::CreateStagingDirectory(error)
            | Self::CreateStagedAsset(error)
            | Self::WriteStagedAsset(error)
            | Self::SyncStagedAsset(error)
            | Self::OpenStagedAsset(error)
            | Self::ReadStagedAsset(error)
            | Self::WriteDestination(error) => Some(error),
            Self::Filesystem(refusal) => Some(refusal),
            Self::UnknownHandleMode(_)
            | Self::MalformedHandleId
            | Self::MalformedSha256
            | Self::StagedDigestMismatch => None,
        }
    }
}

/// The caller's work identity, echoed back verbatim in every receipt.
///
/// Copied rather than interpreted: this module never asks whether a run is
/// still live, whether a lease is still held, or whether a cancellation has
/// since advanced. A receipt is evidence of what the filesystem did, and
/// deciding whether that evidence still counts belongs to whoever owns the
/// run — a decision this side cannot make correctly, because by the time the
/// receipt is read the answer may have changed again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentWorkOwner {
    pub run_id: String,
    pub work_id: String,
    pub lease_id: String,
    pub cancellation_generation: u64,
}

/// What a handle permits. Mirrors [`GrantMode`] rather than reusing it: the
/// wire form is the agent-facing spelling, and a handle is not a grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AssetHandleMode {
    Read,
    ReadWrite,
}

impl AssetHandleMode {
    pub(super) fn grant_mode(self) -> GrantMode {
        match self {
            Self::Read => GrantMode::Read,
            Self::ReadWrite => GrantMode::ReadWrite,
        }
    }

    pub(super) fn parse(mode: &str) -> Result<Self, AgentAssetSagaError> {
        match mode {
            "read" => Ok(Self::Read),
            "read-write" => Ok(Self::ReadWrite),
            other => Err(AgentAssetSagaError::UnknownHandleMode(other.to_string())),
        }
    }
}

/// Where an effect got to.
///
/// `ExternalPending` is the one that earns the saga: the bytes exist and are
/// verified, but nothing outside this process has seen them yet, so the effect
/// is neither done nor undone until a finalize or a cleanup says so.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentAssetSagaState {
    Committed,
    ExternalPending,
    Failed,
    Refused,
}

/// What undoing this effect would still take.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentAssetCompensation {
    NotNeeded,
    Available,
    Completed,
}

/// Why an effect did not reach its state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentAssetFailureKind {
    HandleUnknown,
    AccessDenied,
    MetadataMismatch,
    VerificationFailed,
    AuthorizationRequired,
    AlreadyOwned,
    IoError,
}

/// What the bytes themselves say they are, derived from the bytes and nothing
/// else. A field is `None` when the bytes did not answer it, never a guess
/// from a filename or from what the caller declared.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAssetMetadata {
    pub byte_length: u64,
    pub format: Option<String>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u16>,
    pub frame_count: Option<u64>,
}

/// What the caller believes the bytes are. Every field is optional; each one
/// supplied is checked against the derived value and a disagreement refuses
/// the import rather than registering the caller's version of it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentAssetDeclaredMetadata {
    pub byte_length: Option<u64>,
    pub format: Option<String>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u16>,
}

/// Whether the caller has authority to replace an existing destination.
///
/// Explicit and required, because overwriting is the one step of an export
/// that destroys something the musician already had.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentAssetExportAuthorization {
    pub overwrite: bool,
}

/// One command's answer: what was attempted, what state it reached, and what
/// can still be done about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAssetSagaReceipt {
    pub saga_id: String,
    pub owner: AgentWorkOwner,
    pub operation: String,
    pub state: AgentAssetSagaState,
    pub compensation: AgentAssetCompensation,
    pub handle_id: Option<String>,
    pub asset_id: Option<String>,
    pub content_hash: Option<String>,
    pub metadata: Option<AgentAssetMetadata>,
    pub failure: Option<AgentAssetFailureKind>,
    pub message: Option<String>,
    pub finalize_owner: Option<String>,
    pub cleanup_owner: Option<String>,
}

impl AgentAssetSagaReceipt {
    pub(super) fn new(
        saga_id: String,
        owner: AgentWorkOwner,
        operation: &str,
        state: AgentAssetSagaState,
        compensation: AgentAssetCompensation,
    ) -> Self {
        Self {
            saga_id,
            owner,
            operation: operation.to_string(),
            state,
            compensation,
            handle_id: None,
            asset_id: None,
            content_hash: None,
            metadata: None,
            failure: None,
            message: None,
            finalize_owner: None,
            cleanup_owner: None,
        }
    }

    /// A receipt for an outcome the caller did not get.
    ///
    /// `state` is passed rather than derived from `failure`, because the two
    /// are independent: the same `AccessDenied` is a `Failed` register-handle
    /// (the operation could not be performed) and a `Refused` finalize (the
    /// caller has no authority over that saga). Deriving one from the other
    /// would report the wrong half of that distinction on one of them.
    pub(super) fn unmet(
        saga_id: String,
        owner: AgentWorkOwner,
        operation: &str,
        state: AgentAssetSagaState,
        failure: AgentAssetFailureKind,
        compensation: AgentAssetCompensation,
        message: String,
    ) -> Self {
        let mut receipt = Self::new(saga_id, owner, operation, state, compensation);
        receipt.failure = Some(failure);
        receipt.message = Some(message);
        receipt
    }

    pub(super) fn failed(
        saga_id: String,
        owner: AgentWorkOwner,
        operation: &str,
        failure: AgentAssetFailureKind,
        compensation: AgentAssetCompensation,
        message: String,
    ) -> Self {
        Self::unmet(
            saga_id,
            owner,
            operation,
            AgentAssetSagaState::Failed,
            failure,
            compensation,
            message,
        )
    }

    pub(super) fn refused(
        saga_id: String,
        owner: AgentWorkOwner,
        operation: &str,
        failure: AgentAssetFailureKind,
        compensation: AgentAssetCompensation,
        message: String,
    ) -> Self {
        Self::unmet(
            saga_id,
            owner,
            operation,
            AgentAssetSagaState::Refused,
            failure,
            compensation,
            message,
        )
    }
}
