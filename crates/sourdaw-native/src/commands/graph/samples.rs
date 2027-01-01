use super::offline::MAX_OFFLINE_RENDER_FRAMES;
use crate::commands::graph_refusals::GraphRefusal;
use crate::state::{AppState, TimelineSample};
use serde_json::Value;
use std::sync::Arc;

/// Frames per channel in a raw PCM payload, refusing shapes no schedule could
/// honour.
///
/// Shared with `commands::levain`, which takes bank material in exactly this
/// shape: the two populations of decoded PCM differ in what plays them, not in
/// what a well-formed payload is.
///
/// Ragged bytes are not frames. Zero frames refuse because the contract
/// (`AudioGraphClipSource`) forbids playing silence for a real source — a
/// 0-frame sample registered here would render a later `schedule-clip` as
/// exactly that. And a payload above the offline render ceiling refuses
/// because registration copies the material, so the ceiling on allocation is
/// the same one the renderer holds, applied per channel.
pub(crate) fn pcm_frame_count(pcm_len: usize, channels: usize) -> Result<usize, GraphRefusal> {
    let bytes_per_frame = 4 * channels;
    if !pcm_len.is_multiple_of(bytes_per_frame) {
        return Err(GraphRefusal::PcmNotWholeFrames { pcm_len, channels });
    }
    let frames = pcm_len / bytes_per_frame;
    if frames == 0 {
        return Err(GraphRefusal::PcmEmpty);
    }
    if frames > MAX_OFFLINE_RENDER_FRAMES {
        return Err(GraphRefusal::PcmTooLong { frames });
    }
    Ok(frames)
}

/// Register decoded timeline material under the app's stable source id.
///
/// `pcm` is interleaved f32 little-endian; `channels` is 1 or 2. Registering
/// an id again replaces the material — the id names the decoded identity, and
/// project truth owns when that identity changes. Returns `{ "frames": n }`.
pub async fn register_timeline_sample(
    sample_id: String,
    sample_rate: f64,
    channels: u32,
    pcm: Vec<u8>,
    state: &AppState,
) -> Result<Value, String> {
    if state
        .timeline_samples
        .lock()
        .map_err(|e| e.to_string())?
        .residency
        .fenced()
    {
        return Err("register_timeline_sample requires a fenced material lease; use register_timeline_material".into());
    }
    if sample_id.is_empty() {
        return Err("Sample id must not be empty".to_string());
    }
    if !(sample_rate.is_finite() && sample_rate > 0.0) {
        return Err("Sample rate must be a positive, finite number".to_string());
    }
    let channels = match channels {
        1 | 2 => channels as usize,
        other => {
            return Err(format!(
                "Unsupported channel count {other} (mono or stereo)"
            ))
        }
    };
    let frames = pcm_frame_count(pcm.len(), channels).map_err(|refusal| refusal.to_string())?;
    let mut samples = state.timeline_samples.lock().map_err(|e| e.to_string())?;
    samples
        .admit_legacy_material(&sample_id, pcm.len())
        .map_err(|refusal| refusal.to_string())?;
    let bytes_per_frame = 4 * channels;
    // Collected straight into the shared channels every clip over this material
    // will hold, so registration allocates each one exactly once.
    let left: Arc<[f32]> = pcm
        .chunks_exact(bytes_per_frame)
        .map(|frame| f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]))
        .collect();
    let right: Arc<[f32]> = if channels == 2 {
        pcm.chunks_exact(bytes_per_frame)
            .map(|frame| f32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]))
            .collect()
    } else {
        Arc::from([])
    };

    samples.insert(
        sample_id,
        TimelineSample {
            left,
            right,
            sample_rate: sample_rate as f32,
        },
    );
    Ok(serde_json::json!({ "frames": frames }))
}
