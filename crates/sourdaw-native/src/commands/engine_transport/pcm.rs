//! Master PCM polling for the transport's display meters.

use crate::state::AppState;

/// Largest stereo frame block one `engine_master_pcm_chunk` poll returns.
const MAX_MASTER_PCM_FRAMES: u32 = 8_192;

/// Read non-shadowed master PCM from the engine's lock-free analysis rings into
/// planar little-endian bytes: an 8-byte header (`u32` frame count, `f32` sample
/// rate) followed by `frame_count` left samples then `frame_count` right samples.
///
/// With `reset = true`, drains both master PCM rings under the engine lock and
/// returns an empty byte vector without popping into output buffers, so a
/// restarting or discontinuous display reader never replays backlog PCM.
///
/// A stopped engine answers with an empty byte vector; the renderer treats that
/// (and a zero frame count) as "no PCM this frame", not as an error. Polling at
/// UI rate keeps the callback's side purely lock-free pushes into `rtrb`.
pub async fn engine_master_pcm_chunk(
    max_frames: u32,
    reset: bool,
    state: &AppState,
) -> Result<Vec<u8>, String> {
    if reset {
        let mut engine_guard = state
            .engine
            .lock()
            .map_err(|error| format!("Failed to lock engine: {error}"))?;
        if let Some(engine) = engine_guard.as_mut() {
            engine.clear_master_pcm();
        }
        return Ok(Vec::new());
    }

    let cap = usize::try_from(max_frames.clamp(1, MAX_MASTER_PCM_FRAMES))
        .map_err(|error| format!("Invalid master PCM max_frames: {error}"))?;
    let mut left = vec![0.0f32; cap];
    let mut right = vec![0.0f32; cap];

    let (frames, sample_rate) = {
        let mut engine_guard = state
            .engine
            .lock()
            .map_err(|error| format!("Failed to lock engine: {error}"))?;
        let Some(engine) = engine_guard.as_mut() else {
            return Ok(Vec::new());
        };
        let sample_rate = engine.sample_rate();
        let frames = engine.read_master_pcm(&mut left, &mut right);
        (frames, sample_rate)
    };

    encode_master_pcm_chunk(&left[..frames], &right[..frames], sample_rate)
}

pub(super) fn encode_master_pcm_chunk(
    left: &[f32],
    right: &[f32],
    sample_rate: f32,
) -> Result<Vec<u8>, String> {
    let frame_count = u32::try_from(left.len())
        .map_err(|error| format!("Invalid master PCM frame count: {error}"))?;
    let mut bytes = Vec::with_capacity(8 + left.len() * 8);
    bytes.extend_from_slice(&frame_count.to_le_bytes());
    bytes.extend_from_slice(&sample_rate.to_le_bytes());
    for sample in left {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    for sample in right {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    Ok(bytes)
}
