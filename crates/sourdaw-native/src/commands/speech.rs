//! Local Whisper dictation: model loading, microphone capture and transcription.

mod capture;
mod errors;
mod model;
mod resample;
mod sensitive;
mod session;
mod state;
mod transcribe;

pub(crate) use self::model::WHISPER_MODEL;
pub use self::model::{load_cached_whisper_model, load_whisper_model};
pub use self::session::{cancel_dictation, get_asr_status, start_dictation, stop_dictation};
pub use self::state::{AsrStatus, DictationErrorPayload, DictationResult, DictationState};

#[cfg(test)]
mod tests;
