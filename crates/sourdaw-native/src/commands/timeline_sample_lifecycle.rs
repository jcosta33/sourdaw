//! Control-side timeline PCM ownership. Tokens are process-local and never project data.
//! Reservations count before bytes arrive; weak retirement records keep the same
//! budget charged until the scheduler/reclaimer and offline readers actually let go.

mod commands;
mod descriptor;
mod errors;
mod residency;

pub use self::commands::{register_timeline_material, timeline_sample_lifecycle};
pub(crate) use self::errors::TimelineMaterialError;
pub(crate) use self::residency::TimelineMaterialResidency;

#[cfg(test)]
mod tests;
