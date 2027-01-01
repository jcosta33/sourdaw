//! Dormant product-neutral time-stretch contracts and a streaming WSOLA implementation.
//!
//! The module deliberately has no production consumer. It defines canonical ratio semantics,
//! preparation-time validation, caller-owned processing buffers, discontinuity/reset handling,
//! declared latency and tail, typed failures, and the WSOLA processor under that contract.

mod contract;
mod ratio;

pub use contract::{
    validate_process_request, BufferDirection, BypassPolicy, ChannelLayout, ChannelSupport,
    Discontinuity, DiscontinuityKind, DrainRequest, DrainStatus, PlanGeneration,
    PreparationRequest, PreparedTimeStretch, ProcessReport, ProcessRequest, ProcessingClass,
    RatioChange, StreamingTimeStretchProcessor, TimeStretchCapabilities, TimeStretchError,
    TimeStretchPreparer, TimeStretchTiming,
};
pub use ratio::{OutputDurationRatio, PlaybackRateRatio, RatioError};

mod wsola;

pub use wsola::{WsolaPreparer, WsolaProcessor};
