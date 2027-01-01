//! The panel's Crumbs controls: pad audition, parameters, mode, all-sound-off,
//! playback position and dropped-write count. Controls route writes through
//! the instance's state-owned command path and read metering; the position
//! poll drains pending recording commits so capacity auto-commits surface.

use std::sync::atomic::Ordering;

use daw_dsp::crumbs::types::{CrumbsCommand, CrumbsParam};

use super::errors::CrumbsRefusal;
use super::state::{drain_pending_recording_commits, CrumbsEngineSlot, CrumbsState};

/// Start a pad audition and return the receipt that owns its release.
pub async fn crumbs_pad_audition_on(
    instance_id: String,
    note: u8,
    velocity: u8,
    state: &CrumbsState,
) -> Result<u32, String> {
    let mut instances = state
        .instances
        .lock()
        .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;
    let instance = instances
        .get_mut(&instance_id)
        .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;

    let CrumbsEngineSlot::Attached { ends, .. } = &mut instance.engine_slot else {
        return Err("Native engine not running".to_string());
    };
    ends.command_tx
        .start_pad_audition(note, velocity)
        .map_err(|error| error.to_string())
}

/// Release the audition if the attached slot still owns its receipt.
pub async fn crumbs_pad_audition_off(
    instance_id: String,
    audition_id: u32,
    state: &CrumbsState,
) -> Result<(), String> {
    let mut instances = state
        .instances
        .lock()
        .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;
    let Some(instance) = instances.get_mut(&instance_id) else {
        return Ok(());
    };
    let CrumbsEngineSlot::Attached { ends, .. } = &mut instance.engine_slot else {
        return Ok(());
    };
    ends.command_tx
        .release_pad_audition(audition_id)
        .map_err(|error| error.to_string())
}

/// Set a crumbs parameter.
pub async fn set_crumbs_param(
    instance_id: String,
    param: String,
    value: f32,
    state: &CrumbsState,
) -> Result<(), String> {
    let param_enum = parse_crumbs_param(&param).map_err(|refusal| refusal.to_string())?;

    let mut instances = state
        .instances
        .lock()
        .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;
    let instance = instances
        .get_mut(&instance_id)
        .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;

    instance
        .send(CrumbsCommand::SetParam {
            param: param_enum,
            value,
        })
        .map_err(|refusal| refusal.to_string())?;
    Ok(())
}

/// Set the crumbs operating mode.
pub async fn set_crumbs_mode(
    instance_id: String,
    mode: String,
    state: &CrumbsState,
) -> Result<(), String> {
    // Shared with the wasm binding for the same reason as `parse_crumbs_param`.
    let mode_enum = daw_dsp::crumbs::types::parse_crumbs_mode(&mode)
        .ok_or_else(|| format!("Unknown crumbs mode: {mode}"))?;

    let mut instances = state
        .instances
        .lock()
        .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;
    let instance = instances
        .get_mut(&instance_id)
        .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;

    instance
        .send(CrumbsCommand::SetMode(mode_enum))
        .map_err(|refusal| refusal.to_string())?;
    Ok(())
}

/// Stop all sounds immediately.
pub async fn crumbs_all_sound_off(instance_id: String, state: &CrumbsState) -> Result<(), String> {
    let mut instances = state
        .instances
        .lock()
        .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;
    let instance = instances
        .get_mut(&instance_id)
        .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;

    instance
        .send(CrumbsCommand::AllSoundOff)
        .map_err(|refusal| refusal.to_string())?;
    Ok(())
}

/// Get the current playback position (frame index) of the active voice.
pub async fn get_crumbs_position(instance_id: String, state: &CrumbsState) -> Result<u64, String> {
    let mut instances = state
        .instances
        .lock()
        .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;
    let instance = instances
        .get_mut(&instance_id)
        .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;

    // The UI polls this during recording; draining here makes capacity
    // auto-commits visible without waiting for the next stop/arm gesture.
    drain_pending_recording_commits(instance);
    Ok(instance.metering.playback_position.load(Ordering::Relaxed))
}

/// Get how many sample writes the instance's pool has refused because the
/// fixed sample budget (`MAX_POOL_SAMPLES`) was exhausted. Non-zero means
/// sample loads are silently failing; the caller surfaces it as a warning.
pub async fn get_crumbs_dropped_sample_writes(
    instance_id: String,
    state: &CrumbsState,
) -> Result<u32, String> {
    let instances = state
        .instances
        .lock()
        .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;
    let instance = instances
        .get(&instance_id)
        .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;

    Ok(instance
        .metering
        .dropped_sample_writes
        .load(std::sync::atomic::Ordering::Relaxed))
}

// ── Helpers ────────────────────────────────────────────────────────────

/// The name table lives in `daw_dsp::crumbs::types` so this command and the
/// wasm `CrumbsInstance` binding cannot disagree about what `filterCutoff`
/// means; only the error shape is local to the IPC boundary.
fn parse_crumbs_param(name: &str) -> Result<CrumbsParam, CrumbsRefusal> {
    daw_dsp::crumbs::types::parse_crumbs_param(name).ok_or_else(|| {
        CrumbsRefusal::UnknownParameter {
            name: name.to_string(),
        }
    })
}
