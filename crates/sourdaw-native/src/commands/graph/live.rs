//! Applying a batch to the live engine.

pub(super) mod apply;
pub(super) mod attach;
pub(super) mod bootstrap;
pub(super) mod detector;
pub(super) mod native;
pub(super) mod phase_continuity;
pub(super) mod request;
pub(super) mod vst3_aux;

#[cfg(test)]
pub(super) use apply::*;
#[cfg(test)]
pub(super) use bootstrap::*;
#[cfg(test)]
pub(super) use phase_continuity::*;
