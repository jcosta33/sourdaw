use crate::commands::filesystem;
use crate::commands::verified_cached_model::ModelCacheError;
use std::fmt;
use std::sync::PoisonError;
use whisper_rs::WhisperError;

// ── Errors ──────────────────────────────────────────────────────────────

/// Why a dictation command was refused. `Display` is the message the renderer
/// receives through the napi edge.
#[derive(Debug)]
pub(crate) enum DictationError {
    /// A dictation mutex was poisoned by a panicking holder.
    LockPoisoned,
    InvalidSessionId,
    ModelNotLoaded,
    AlreadyInProgress,
    AlreadyResolved,
    NotActive,
    /// The filesystem boundary's refusal for a picked model path.
    ModelPath(filesystem::FileRefusal),
    ModelLoad(WhisperError),
    VerifiedModelLoad(WhisperError),
    ModelCache(ModelCacheError),
}

impl<T> From<PoisonError<T>> for DictationError {
    fn from(_: PoisonError<T>) -> Self {
        Self::LockPoisoned
    }
}

impl From<ModelCacheError> for DictationError {
    fn from(error: ModelCacheError) -> Self {
        Self::ModelCache(error)
    }
}

impl fmt::Display for DictationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            // Printed through std's own `PoisonError`, so the text stays the
            // one a formatted poisoned guard produced.
            Self::LockPoisoned => write!(f, "Lock error: {}", PoisonError::new(())),
            Self::InvalidSessionId => f.write_str("Dictation session id is invalid."),
            Self::ModelNotLoaded => {
                f.write_str("Whisper model not loaded. Call load_whisper_model first.")
            }
            Self::AlreadyInProgress => {
                f.write_str("Dictation is already in progress. Stop the current session first.")
            }
            Self::AlreadyResolved => f.write_str("Dictation session already resolved."),
            Self::NotActive => f.write_str("Dictation session is not active."),
            Self::ModelPath(refusal) => refusal.fmt(f),
            Self::ModelLoad(error) => write!(f, "Failed to load Whisper model: {error}"),
            Self::VerifiedModelLoad(error) => {
                write!(f, "Failed to load verified local Whisper model: {error}")
            }
            Self::ModelCache(error) => fmt::Display::fmt(error, f),
        }
    }
}

impl std::error::Error for DictationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::ModelLoad(source) | Self::VerifiedModelLoad(source) => Some(source),
            Self::ModelCache(source) => Some(source),
            Self::ModelPath(source) => Some(source),
            _ => None,
        }
    }
}

/// Why the microphone capture produced no recording.
#[derive(Debug)]
pub(crate) enum CaptureError {
    NoMicrophone,
    Config(cpal::Error),
    BuildStream(cpal::Error),
    Play(cpal::Error),
    /// The stream's error callback fired; `None` when its kind is one
    /// `CAPTURE_FAILURE_KINDS` does not name.
    StreamFailed(Option<cpal::ErrorKind>),
}

impl fmt::Display for CaptureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoMicrophone => f.write_str("No microphone found"),
            Self::Config(error) => write!(f, "Failed to get mic config: {error}"),
            Self::BuildStream(error) => write!(f, "Failed to build mic stream: {error}"),
            Self::Play(error) => write!(f, "Failed to start mic: {error}"),
            Self::StreamFailed(Some(kind)) => write!(f, "Microphone stream failed: {kind}"),
            Self::StreamFailed(None) => f.write_str("Microphone stream failed."),
        }
    }
}

impl std::error::Error for CaptureError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Config(source) | Self::BuildStream(source) | Self::Play(source) => Some(source),
            _ => None,
        }
    }
}

/// Why resampling the recording to the model rate failed.
#[derive(Debug)]
pub(crate) enum ResampleError {
    Buffer(audioadapter_buffers::SizeError),
    OutputOverrun { frames: usize },
    Create(rubato::ResamplerConstructionError),
    Process(rubato::ResampleError),
}

impl fmt::Display for ResampleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Buffer(error) => write!(f, "Resampler buffer error: {error}"),
            Self::OutputOverrun { frames } => write!(
                f,
                "Resample error: {frames} output frames exceed the output buffer"
            ),
            Self::Create(error) => write!(f, "Failed to create resampler: {error}"),
            Self::Process(error) => write!(f, "Resample error: {error}"),
        }
    }
}

impl std::error::Error for ResampleError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Buffer(source) => Some(source),
            Self::OutputOverrun { .. } => None,
            Self::Create(source) => Some(source),
            Self::Process(source) => Some(source),
        }
    }
}

/// Why Whisper inference over the recording failed.
#[derive(Debug)]
pub(crate) enum TranscribeError {
    State(WhisperError),
    Inference(WhisperError),
}

impl fmt::Display for TranscribeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::State(error) => write!(f, "Whisper state error: {error}"),
            Self::Inference(error) => write!(f, "Whisper inference error: {error}"),
        }
    }
}

impl std::error::Error for TranscribeError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::State(source) | Self::Inference(source) => Some(source),
        }
    }
}
