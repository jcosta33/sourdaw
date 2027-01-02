mod capture;
mod commands;
mod devices;
#[cfg(any(test, feature = "command-capture-fixture"))]
mod fixtures;
mod startup;
mod take_requests;
mod telemetry;
mod timeline;

pub use capture::PreparedCaptureRegistration;
pub use commands::{CommandError, GraphBatchError};
#[cfg(test)]
pub(crate) use startup::spawn_with_rate_fallback;
pub use startup::{DefaultPeriodRetryError, EngineBootError, EngineOpenOptions, EngineStartError};
pub use take_requests::{
    GroupedProjectTake, GroupedProjectTakeRequest, GroupedProjectTakeRoute,
    GroupedProjectTakeTicket, GroupedProjectTakeTrack, ProjectTake, ProjectTakeEndpoint,
    ProjectTakeError, ProjectTakeRequest, ProjectTakeSelection, ProjectTakeTicket,
};

#[cfg(any(test, feature = "command-capture-fixture"))]
pub use fixtures::{engine_handle_for_command_capture, CommandCaptureFixture};

#[cfg(feature = "command-capture-fixture")]
pub use fixtures::{capture_lifecycle_fixture, capture_lifecycle_fixture_at_rate};

#[cfg(test)]
pub(crate) use fixtures::engine_handle_fixture;

#[cfg(test)]
mod tests;
