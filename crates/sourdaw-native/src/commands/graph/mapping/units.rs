use super::super::ledger::QueueBudgets;
use crate::commands::graph_refusals::{GraphRefusal, QueueCapacityRefusal, ValueRefusal};
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{AutomationEvent, AutomationTarget, AutomationWrite, RampShape};

/// Headroom the fader allows above unity, in decibels — the mirror of
/// `FADER_HEADROOM_DB` in `src/utils/audioLevelLaw.ts`, the definition of
/// record. Ableton Live and Logic stop at +6 dB; change this only in
/// lockstep with that constant.
pub(in crate::commands::graph) const FADER_HEADROOM_DB: f32 = 6.0;

/// The fader ceiling, as a linear amplitude — the same product invariant as
/// `FADER_MAX_GAIN` in `src/utils/audioLevelLaw.ts`: `10^(FADER_HEADROOM_DB /
/// 20)` ≈ 1.9953, `+6 dB` of headroom above unity, not unity itself — a
/// track fader can produce make-up gain, the same as the reference DAWs
/// above. A stored gain in that headroom band must render the same live and
/// offline, or an export drifts quieter than what the fader played back
/// (#789's class of bug, and the reason this native path exists at all).
/// `f32::powf` is not a `const fn` on stable Rust, so this is a function
/// rather than a `const`.
pub(in crate::commands::graph) fn fader_max_gain() -> f32 {
    10f32.powf(FADER_HEADROOM_DB / 20.0)
}

/// The time constant the master fader approaches a new level on.
///
/// The law is the Web Audio fader's own: `setMasterGain` in
/// `src/modules/AudioEngine/repositories/createWebAudioEngine.ts` smooths with
/// `setTargetAtTime(value, now, 0.01)`, a one-pole approach that covers the
/// same fraction of the distance left every sample. Both carriers of one mix
/// answer one gesture by one law, so a strip the native engine carries arrives
/// at the new level together with the strips beside it. Ten milliseconds is
/// also slow enough to make the loudest move a fader can make — unity to
/// silence — click-free.
pub(in crate::commands::graph) const MASTER_GAIN_TIME_CONSTANT_SECONDS: f64 = 0.010;

/// The per-sample coefficient of that approach: `1 - exp(-1 / (T * fs))`, the
/// fraction of the distance left one sample covers.
pub(in crate::commands::graph) fn master_gain_smoothing(sample_rate: f32) -> f32 {
    (1.0 - (-1.0 / (MASTER_GAIN_TIME_CONSTANT_SECONDS * f64::from(sample_rate))).exp()) as f32
}

/// This app's pan scale is −50…+50; the engine's pan law takes −1…+1.
pub(in crate::commands::graph) const PROJECT_PAN_SCALE: f32 = 50.0;

pub(crate) fn finite(value: f64, what: &str) -> Result<f64, ValueRefusal> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err(ValueRefusal::NotFinite {
            what: what.to_string(),
        })
    }
}

pub(crate) fn seconds_to_frames(
    seconds: f64,
    sample_rate: f32,
    what: &str,
) -> Result<u64, ValueRefusal> {
    let seconds = finite(seconds, what)?;
    if seconds < 0.0 {
        return Err(ValueRefusal::Negative {
            what: what.to_string(),
        });
    }
    // `as u64` saturates, so anything at or past 2^64 would arrive as
    // u64::MAX — a real frame at the end of time — instead of a refusal.
    // Every f64 below 2^64 converts faithfully, so the comparison is exact.
    let frames = (seconds * f64::from(sample_rate)).round();
    if frames >= 18_446_744_073_709_551_616.0 {
        return Err(ValueRefusal::ExceedsFrameRange {
            what: what.to_string(),
        });
    }
    Ok(frames as u64)
}

pub(in crate::commands::graph) fn frames_u32(frames: u64, what: &str) -> Result<u32, ValueRefusal> {
    u32::try_from(frames).map_err(|_| ValueRefusal::ExceedsRampSpan {
        what: what.to_string(),
    })
}

/// The fader law: VCA folds in *before* the clamp (the composition order the
/// live strip uses), the ceiling is `fader_max_gain()` (+6 dB headroom, not
/// unity), the floor a hard zero.
pub(in crate::commands::graph) fn fader_gain(
    stored_gain: f64,
    vca_multiplier: f32,
) -> Result<f32, ValueRefusal> {
    let stored = finite(stored_gain, "gain")?;
    if stored < 0.0 {
        return Err(ValueRefusal::Negative {
            what: "gain".to_string(),
        });
    }
    let folded = stored as f32 * vca_multiplier;
    if folded.is_nan() || folded <= 0.0 {
        return Ok(0.0);
    }
    Ok(folded.min(fader_max_gain()))
}

/// −50…+50 project pan onto the engine's −1…+1.
pub(in crate::commands::graph) fn pan_position(project_pan: f64) -> Result<f32, ValueRefusal> {
    let pan = finite(project_pan, "pan")?;
    Ok((pan as f32 / PROJECT_PAN_SCALE).clamp(-1.0, 1.0))
}

pub(in crate::commands::graph) fn send_level(level: f64) -> Result<f32, ValueRefusal> {
    let level = finite(level, "send level")?;
    Ok((level as f32).clamp(0.0, 1.0))
}

/// An immediate, replace-everything write — how a strip's creation state
/// reaches a parameter. Stamped at frame 0, which the playhead has always
/// reached, so it lands on the next block wherever the transport stands.
pub(in crate::commands::graph) fn immediate_write(value: f32) -> AutomationWrite {
    AutomationWrite::Replace(AutomationEvent {
        at_frame: 0,
        duration_frames: 0,
        value,
        shape: RampShape::Step,
    })
}

/// The one gate every mixer-parameter write passes: the batch's queue ledger
/// is charged first, so a write the engine's fixed queue could not take
/// refuses the batch here instead of being dropped render-side.
pub(in crate::commands::graph) fn push_automation(
    target: AutomationTarget,
    write: AutomationWrite,
    budgets: &mut QueueBudgets,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), QueueCapacityRefusal> {
    budgets.charge_automation(target, &write)?;
    ops.push(GraphCommand::AutomateParam { target, write });
    Ok(())
}

pub(in crate::commands::graph) fn vca_gain_value(
    value: f64,
    command: &'static str,
) -> Result<f32, GraphRefusal> {
    if !value.is_finite() || value < 0.0 || value > f32::MAX as f64 {
        return Err(GraphRefusal::VcaGainRange { command });
    }
    Ok(value as f32)
}
