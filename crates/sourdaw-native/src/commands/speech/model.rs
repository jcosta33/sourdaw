use super::errors::DictationError;
use super::state::{AsrStatus, DictationState, LoadedModel};
use crate::commands::{filesystem, verified_cached_model};
use std::sync::Arc;
use whisper_rs::{WhisperContext, WhisperContextParameters};

// ── Commands ────────────────────────────────────────────────────────────

/// Load a Whisper GGML model from a deliberate local file selection.
pub async fn load_whisper_model(
    model_path: String,
    state: &DictationState,
) -> Result<AsrStatus, String> {
    load_model_from_path(&model_path, state).map_err(|error| error.to_string())
}

pub(crate) fn load_model_from_path(
    model_path: &str,
    state: &DictationState,
) -> Result<AsrStatus, DictationError> {
    let model_path =
        filesystem::resolve_existing_file_path(model_path).map_err(DictationError::ModelPath)?;
    let model_path_str = model_path.to_string_lossy().to_string();

    let ctx = WhisperContext::new_with_params(&model_path_str, WhisperContextParameters::default())
        .map_err(DictationError::ModelLoad)?;

    let name = model_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("unknown")
        .to_string();

    let mut guard = state.loaded.lock()?;
    *guard = Some(LoadedModel {
        ctx: Arc::new(ctx),
        name: name.clone(),
    });

    Ok(AsrStatus {
        loaded: true,
        model_name: Some(name),
    })
}

pub(crate) const WHISPER_MODEL_FILE: &str = "ggml-base.en.bin";
pub(crate) const WHISPER_MODEL_SHA256: &str =
    "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002";
pub(crate) const WHISPER_MODEL_SIZE_BYTES: u64 = 147_964_211;
/// The sample rate whisper.cpp expects its input at: every recording is
/// resampled to this before decoding, and skipping the resample when the
/// capture already runs at it is only correct against this one number.
pub(crate) const SPEECH_MODEL_SAMPLE_RATE_HZ: f64 = 16_000.0;
pub(crate) const WHISPER_MODEL: verified_cached_model::VerifiedCachedModel =
    verified_cached_model::VerifiedCachedModel {
        filename: WHISPER_MODEL_FILE,
        expected_sha256: WHISPER_MODEL_SHA256,
        expected_size_bytes: WHISPER_MODEL_SIZE_BYTES,
    };

/// Verify and load the bundled Whisper artifact from the local model cache.
/// This boundary never creates cache directories, repairs files, or downloads.
pub async fn load_cached_whisper_model(state: &DictationState) -> Result<AsrStatus, String> {
    load_verified_cached_model(state)
        .await
        .map_err(|error| error.to_string())
}

pub(crate) async fn load_verified_cached_model(
    state: &DictationState,
) -> Result<AsrStatus, DictationError> {
    let model_bytes = verified_cached_model::read_verified_cached_model(&WHISPER_MODEL).await?;
    let _exclusive = state.load_guard.lock().await;
    let loaded = LoadedModel {
        ctx: Arc::new(
            WhisperContext::new_from_buffer_with_params(
                &model_bytes,
                WhisperContextParameters::default(),
            )
            .map_err(DictationError::VerifiedModelLoad)?,
        ),
        name: WHISPER_MODEL_FILE.to_string(),
    };
    let mut guard = state.loaded.lock()?;
    *guard = Some(loaded.clone());

    Ok(AsrStatus {
        loaded: true,
        model_name: Some(loaded.name),
    })
}
