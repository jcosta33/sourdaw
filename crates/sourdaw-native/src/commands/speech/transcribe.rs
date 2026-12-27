use super::errors::TranscribeError;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext};

/// Run Whisper inference on 16 kHz mono f32 audio.
pub(crate) fn transcribe(ctx: &WhisperContext, audio: &[f32]) -> Result<String, TranscribeError> {
    let mut state = ctx.create_state().map_err(TranscribeError::State)?;

    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_language(Some("en"));
    params.set_print_progress(false);
    params.set_print_timestamps(false);
    params.set_suppress_nst(true);

    state
        .full(params, audio)
        .map_err(TranscribeError::Inference)?;

    // Use the iterator API (whisper-rs v0.15+)
    let text: String = state
        .as_iter()
        .map(|segment| segment.to_string())
        .collect::<Vec<_>>()
        .join(" ");

    Ok(text.trim().to_string())
}
