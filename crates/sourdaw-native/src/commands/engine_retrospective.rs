//! Arm and disarm the engine's retrospective audio ring.
//!
//! PunchRecording names one project strip; this command records that request
//! in [`AppState::retrospective_arm`] and, when a running engine already knows
//! the strip, resolves it to the engine-native track id the ring accepts and
//! arms at once. The record outlives any one engine: every graph batch applied
//! to the live engine re-applies it ([`apply_desired_retrospective_arm`]), so
//! punch enabled before the first play, or across an engine rebuilt after a
//! device loss, still arms the engine that eventually runs. Opening the input
//! is the engine's duty on a successful arm.
//!
//! Lock order, shared with `apply_graph_commands`: graph registry, then
//! engine, then the recorded arm.

use std::fmt;

use daw_engine::retrospective::RETROSPECTIVE_CHANNEL_RANGE;
use daw_engine::EngineHandle;

use crate::commands::graph::GraphRegistry;
use crate::state::AppState;

/// The retrospective arm the renderer last asked for.
///
/// `track_id` is the project's strip id, never an engine-native id: native ids
/// are reissued when an engine is rebuilt or a strip re-registered, so the
/// record keeps the identity that survives both and resolves it per engine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesiredRetrospectiveArm {
    pub track_id: String,
    pub channels: usize,
}

/// Arm retrospective retention for one project track strip.
///
/// Refuses a `channels` outside [`RETROSPECTIVE_CHANNEL_RANGE`] before taking
/// any lock or recording anything. Otherwise records the arm and answers `Ok`
/// whether or not an engine is running or knows the strip yet; when both hold,
/// the engine is armed now, and otherwise the next applied graph batch arms it.
///
/// The arm is stamped with the renderer session generation current when the
/// command starts, and refused — recorded nowhere, arming nothing, still
/// answering `Ok` — when that generation no longer matches by the time the
/// locks are its: the main process has begun a successor session, so the
/// renderer that asked is gone and its successor's startup disarm must not be
/// overwritten by this arm landing late behind a batch (#4752).
pub async fn arm_retrospective_capture(
    track_id: String,
    channels: u32,
    state: &AppState,
) -> Result<(), String> {
    let channels = supported_channels(channels).map_err(|refusal| refusal.to_string())?;

    // Stamped before any lock: the arm's session is whoever owned this command
    // when it was issued, not whoever holds the graph registry when it finally
    // lands.
    let arm_generation = state.session_generation();

    let registry_guard = state
        .graph
        .lock()
        .map_err(|error| format!("Failed to lock graph registry: {error}"))?;
    let mut engine_guard = state
        .engine
        .lock()
        .map_err(|error| format!("Failed to lock engine: {error}"))?;
    let mut desired_guard = state
        .retrospective_arm
        .lock()
        .map_err(|error| format!("Failed to lock retrospective arm: {error}"))?;

    if state.session_generation() != arm_generation {
        return Ok(());
    }

    if let (Some(engine), Some(native_id)) = (
        engine_guard.as_mut(),
        registry_guard.track_native_id(&track_id),
    ) {
        engine.arm_retrospective_capture(native_id, channels);
    }
    *desired_guard = Some(DesiredRetrospectiveArm { track_id, channels });
    Ok(())
}

/// Stop retrospective retention and release its input holder. Capture remains
/// open only while a take still needs it.
///
/// Clears the recorded arm, so no later engine boot arms anything, and
/// disarms the running engine when there is one. Answers `Ok` either way.
pub async fn disarm_retrospective_capture(state: &AppState) -> Result<(), String> {
    let mut engine_guard = state
        .engine
        .lock()
        .map_err(|error| format!("Failed to lock engine: {error}"))?;
    let mut desired_guard = state
        .retrospective_arm
        .lock()
        .map_err(|error| format!("Failed to lock retrospective arm: {error}"))?;

    *desired_guard = None;
    if let Some(engine) = engine_guard.as_mut() {
        engine.disarm_retrospective_capture();
    }
    Ok(())
}

/// Arm `engine` for the recorded arm when it is not already armed on it.
///
/// Called by `apply_graph_commands` once a batch is on the live engine's
/// ring, with the registry that batch produced and the engine guard it holds,
/// so this is the innermost lock of the three. Never called by the offline
/// mapping or render paths: those own no live engine.
pub(crate) fn apply_desired_retrospective_arm(
    state: &AppState,
    registry: &GraphRegistry,
    engine: &mut EngineHandle,
) {
    let desired_guard = match state.retrospective_arm.lock() {
        Ok(guard) => guard,
        Err(error) => {
            eprintln!("[Retrospective] the recorded arm could not be read: {error}");
            return;
        }
    };
    let desired = desired_guard.as_ref();
    let resolved_native_id = desired.and_then(|arm| registry.track_native_id(&arm.track_id));
    if let Some((native_id, channels)) = retrospective_arm_owed(
        desired,
        resolved_native_id,
        engine.retrospective_capture_target(),
    ) {
        engine.arm_retrospective_capture(native_id, channels);
    }
}

/// The arm a live engine owes the recorded one: `(native_id, channels)` when
/// the recorded strip resolves to a native id the engine is not armed on,
/// otherwise nothing.
///
/// An engine already armed on the resolved id is left alone, so an ordinary
/// batch does not reallocate sixty seconds of storage and discard what the
/// ring has retained. A strip that does not resolve arms nothing; the record
/// stays for the batch that registers it.
fn retrospective_arm_owed(
    desired: Option<&DesiredRetrospectiveArm>,
    resolved_native_id: Option<usize>,
    armed_target: Option<usize>,
) -> Option<(usize, usize)> {
    let desired = desired?;
    let native_id = resolved_native_id?;
    (armed_target != Some(native_id)).then_some((native_id, desired.channels))
}

/// An arm asking for a channel count the retrospective ring cannot hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct UnsupportedRetrospectiveChannels {
    channels: u32,
}

impl fmt::Display for UnsupportedRetrospectiveChannels {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "arm-retrospective-capture: {} channels is outside the supported range {}..={}",
            self.channels,
            RETROSPECTIVE_CHANNEL_RANGE.start(),
            RETROSPECTIVE_CHANNEL_RANGE.end()
        )
    }
}

impl std::error::Error for UnsupportedRetrospectiveChannels {}

fn supported_channels(channels: u32) -> Result<usize, UnsupportedRetrospectiveChannels> {
    usize::try_from(channels)
        .ok()
        .filter(|channels| RETROSPECTIVE_CHANNEL_RANGE.contains(channels))
        .ok_or(UnsupportedRetrospectiveChannels { channels })
}

#[cfg(test)]
mod tests;
