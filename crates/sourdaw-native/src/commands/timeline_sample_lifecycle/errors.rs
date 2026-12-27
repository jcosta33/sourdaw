use crate::commands::graph_refusals::EngineNotRendering;
use daw_engine::GraphBatchError;
use std::fmt;
use std::sync::PoisonError;

/// Why a timeline material lifecycle step was refused.
#[derive(Debug)]
pub(crate) enum TimelineMaterialError {
    InvalidDescriptor,
    MaterialByteCountOverflow,
    TokenSpaceExhausted,
    LeaseClosed,
    OwnerClosed,
    LeaseHasPendingUploads,
    LeaseRequired,
    UnknownSample {
        source: String,
    },
    MaterialVersionRequired,
    MaterialOutsideLease,
    MaterialNotResident,
    LeaseCapacityExceeded,
    DuplicateDescriptor,
    VersionChangedShape,
    ByteCountOverflow,
    WorkingSetOverBudget,
    InvalidRequest(serde_json::Error),
    /// A control-side lock was poisoned by a panicking holder.
    StatePoisoned,
    OwnerRetirementCapacityExceeded,
    LegacyReadersActive,
    InvalidOwner,
    EngineNotRendering(EngineNotRendering),
    GraphRetirementRefused(GraphBatchError),
    UploadOutsideLease,
    ReservationDisappeared,
    UploadMismatch,
    VersionImmutable,
}

impl fmt::Display for TimelineMaterialError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidDescriptor => f.write_str("Invalid timeline material descriptor"),
            Self::MaterialByteCountOverflow => f.write_str("Timeline material byte count overflow"),
            Self::TokenSpaceExhausted => f.write_str("Timeline token space exhausted"),
            Self::LeaseClosed => f.write_str("Timeline material lease is closed"),
            Self::OwnerClosed => f.write_str("Timeline material owner is closed"),
            Self::LeaseHasPendingUploads => {
                f.write_str("Timeline material lease has pending uploads")
            }
            Self::LeaseRequired => f.write_str("schedule-clip requires a timeline material lease"),
            Self::UnknownSample { source } => write!(
                f,
                "schedule-clip: unknown sample '{source}' — register it with register_timeline_sample first"
            ),
            Self::MaterialVersionRequired => {
                f.write_str("schedule-clip requires an exact materialVersion")
            }
            Self::MaterialOutsideLease => f.write_str("schedule-clip material is outside its lease"),
            Self::MaterialNotResident => f.write_str("schedule-clip material is not resident"),
            Self::LeaseCapacityExceeded => f.write_str("Timeline material lease capacity exceeded"),
            Self::DuplicateDescriptor => f.write_str("Duplicate timeline material descriptor"),
            Self::VersionChangedShape => f.write_str("Timeline material version changed shape"),
            Self::ByteCountOverflow => f.write_str("Timeline byte count overflow"),
            Self::WorkingSetOverBudget => f.write_str(
                "Timeline material working set exceeds the native pool budget or material capacity",
            ),
            Self::InvalidRequest(cause) => write!(f, "Invalid timeline lifecycle request: {cause}"),
            Self::StatePoisoned => PoisonError::new(()).fmt(f),
            Self::OwnerRetirementCapacityExceeded => {
                f.write_str("Timeline owner retirement capacity exceeded")
            }
            Self::LegacyReadersActive => f.write_str(
                "Legacy timeline readers must finish before opening fenced material ownership",
            ),
            Self::InvalidOwner => f.write_str("Invalid timeline owner"),
            Self::EngineNotRendering(refusal) => refusal.fmt(f),
            Self::GraphRetirementRefused(error) => {
                write!(f, "Timeline graph retirement refused: {error:?}")
            }
            Self::UploadOutsideLease => f.write_str("Upload is outside its timeline lease"),
            Self::ReservationDisappeared => f.write_str("Timeline reservation disappeared"),
            Self::UploadMismatch => f.write_str("Timeline upload does not match its reservation"),
            Self::VersionImmutable => f.write_str("Timeline material version is immutable"),
        }
    }
}

impl std::error::Error for TimelineMaterialError {}

impl<Guard> From<PoisonError<Guard>> for TimelineMaterialError {
    fn from(_: PoisonError<Guard>) -> Self {
        Self::StatePoisoned
    }
}
