use super::capture::record_mic;
use super::errors::DictationError;
use super::model::SPEECH_MODEL_SAMPLE_RATE_HZ;
use super::resample::{resample_to_16k, to_mono};
use super::state::{
    asr_status_from_loaded_name, resolve_dictation_emission, try_begin_dictation_session,
    AsrStatus, DictationEmission, DictationSessionGuard, DictationState,
};
use super::transcribe::transcribe;
use crate::events::EventSink;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use zeroize::Zeroizing;

/// Start push-to-talk dictation.
///
/// Captures audio from the default microphone, records until `stop_dictation`
/// is called (or a 15-second safety timeout), resamples to 16 kHz mono,
/// runs Whisper inference, and emits a `dictation-result` event on success
/// (including an empty transcription) or a `dictation-error` event on
/// failure. Rejects a second call while a session is already in flight.
pub async fn start_dictation(
    session_id: String,
    events: Arc<dyn EventSink>,
    state: &DictationState,
) -> Result<String, String> {
    start_dictation_session(session_id, events, state).map_err(|error| error.to_string())
}

pub(crate) fn start_dictation_session(
    session_id: String,
    events: Arc<dyn EventSink>,
    state: &DictationState,
) -> Result<String, DictationError> {
    if session_id.is_empty() || session_id.len() > 128 {
        return Err(DictationError::InvalidSessionId);
    }
    let loaded = {
        let guard = state.loaded.lock()?;
        guard.clone().ok_or(DictationError::ModelNotLoaded)?
    };

    try_begin_dictation_session(&state.session_active)?;
    if let Err(error) = state.session_terminal.begin() {
        state.session_active.store(false, Ordering::SeqCst);
        return Err(error);
    }
    {
        let mut active = match state.active_session_id.lock() {
            Ok(active) => active,
            Err(error) => {
                state.session_active.store(false, Ordering::SeqCst);
                return Err(error.into());
            }
        };
        *active = Some(session_id.clone());
    }

    // Reset terminal controls only after this session owns the active id.
    state.stop_flag.store(false, Ordering::SeqCst);
    state.cancel_flag.store(false, Ordering::SeqCst);
    let stop = state.stop_flag.clone();
    let cancelled = state.cancel_flag.clone();
    let ctx = loaded.ctx;

    // Built here, right after the compare-exchange above, and moved whole
    // into the closure below — see `DictationSessionGuard` for why building
    // it as the closure's first statement would leave a gap where a spawn
    // that never runs wedges `session_active` forever.
    let mut session_guard = DictationSessionGuard::with_session(
        state.session_active.clone(),
        state.active_session_id.clone(),
        state.session_terminal.clone(),
        events,
        session_id.clone(),
    );

    tokio::task::spawn_blocking(move || {
        let record_result = record_mic(&stop);
        match record_result {
            Ok((samples, sample_rate, channels)) => {
                let mut raw_audio = Zeroizing::new(samples);
                if cancelled.load(Ordering::SeqCst) {
                    session_guard.emit_error("Dictation session was cancelled.".to_string());
                    return;
                }
                let start = std::time::Instant::now();

                // Convert to mono if stereo
                let mut mono_audio = if channels > 1 {
                    Zeroizing::new(to_mono(&raw_audio, channels as usize))
                } else {
                    Zeroizing::new(std::mem::take(&mut *raw_audio))
                };

                // Resample to the model's 16 kHz
                let audio_16k = if sample_rate != SPEECH_MODEL_SAMPLE_RATE_HZ as u32 {
                    match resample_to_16k(&mono_audio, sample_rate) {
                        Ok(resampled) => Zeroizing::new(resampled),
                        Err(e) => {
                            session_guard
                                .emit_error(format!("Resampling the recording failed: {e}"));
                            return;
                        }
                    }
                } else {
                    Zeroizing::new(std::mem::take(&mut *mono_audio))
                };

                if cancelled.load(Ordering::SeqCst) {
                    session_guard.emit_error("Dictation session was cancelled.".to_string());
                    return;
                }

                // Run Whisper inference
                match transcribe(&ctx, &audio_16k) {
                    Ok(text) => {
                        let mut text = Zeroizing::new(text);
                        let duration_ms = start.elapsed().as_millis() as u64;
                        if cancelled.load(Ordering::SeqCst)
                            || !session_guard.terminal.claim_result()
                        {
                            session_guard
                                .emit_error("Dictation session was cancelled.".to_string());
                            return;
                        }
                        match resolve_dictation_emission(
                            session_guard.session_id.clone(),
                            std::mem::take(&mut *text),
                            duration_ms,
                        ) {
                            DictationEmission::Result(result) => {
                                session_guard.emit_result(result);
                            }
                            DictationEmission::TooLong => {
                                session_guard.emit_error(
                                    "The transcription was too long to deliver.".to_string(),
                                );
                            }
                        }
                    }
                    Err(e) => {
                        session_guard.emit_error(format!("Transcription failed: {e}"));
                    }
                }
            }
            Err(e) => {
                session_guard.emit_error(format!("Recording failed: {e}"));
            }
        }
        // `session_guard` drops here: `session_active` is released and, on
        // every path above, `emitted` is already `true` so Drop's fallback
        // stays silent.
    });

    Ok(session_id)
}

pub(crate) fn control_active_session(
    state: &DictationState,
    session_id: &str,
    cancelled: bool,
) -> Result<(), DictationError> {
    let active = state.active_session_id.lock()?;
    if active.as_deref() != Some(session_id) {
        return Err(DictationError::NotActive);
    }
    drop(active);
    if cancelled {
        state.cancel_flag.store(true, Ordering::SeqCst);
        state.stop_flag.store(true, Ordering::SeqCst);
        return state.session_terminal.cancel_and_wait();
    }
    state.stop_flag.store(true, Ordering::SeqCst);
    Ok(())
}

/// Stop capture for the exact session and begin local transcription.
pub fn stop_dictation(session_id: String, state: &DictationState) -> Result<(), String> {
    control_active_session(state, &session_id, false).map_err(|error| error.to_string())
}

/// Cancel the exact session, discard capture, and suppress any transcript.
pub fn cancel_dictation(session_id: String, state: &DictationState) -> Result<(), String> {
    control_active_session(state, &session_id, true).map_err(|error| error.to_string())
}

/// Check the current ASR engine status.
pub async fn get_asr_status(state: &DictationState) -> Result<AsrStatus, String> {
    let guard = state
        .loaded
        .lock()
        .map_err(|error| DictationError::from(error).to_string())?;
    Ok(asr_status_from_loaded_name(
        guard.as_ref().map(|loaded| loaded.name.as_str()),
    ))
}
