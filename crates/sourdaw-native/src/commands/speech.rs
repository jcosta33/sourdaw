use crate::events::{EventSink, EventSinkExt};
use audioadapter_buffers::direct::{InterleavedSlice, SequentialSliceOfVecs};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use rubato::{
    Async, FixedAsync, Resampler, SincInterpolationParameters, SincInterpolationType,
    WindowFunction,
};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperError,
};
use zeroize::{Zeroize, Zeroizing};

use super::verified_cached_model::ModelCacheError;
use super::{filesystem, verified_cached_model};

// ── Errors ──────────────────────────────────────────────────────────────

/// Why a dictation command was refused. `Display` is the message the renderer
/// receives through the napi edge.
#[derive(Debug)]
enum DictationError {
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
enum CaptureError {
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
enum ResampleError {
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
enum TranscribeError {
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

// ── Managed state ───────────────────────────────────────────────────────

/// The model bound to the loaded `WhisperContext`, kept together so a
/// reader can never observe a `loaded: true` status paired with a stale or
/// missing name — see `get_asr_status`.
#[derive(Clone)]
struct LoadedModel {
    ctx: Arc<WhisperContext>,
    name: String,
}

struct SensitiveCaptureBuffer(Vec<f32>);

impl Drop for SensitiveCaptureBuffer {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// Owns the capture ring's slots until Drop has overwritten them. A ring that
/// only deallocated would hand a whole dictation session back to the allocator
/// in the clear, which is why this storage is owned here rather than inside a
/// queue crate.
struct SensitiveCaptureSlots<T: EraseSlots>(T);

trait EraseSlots {
    fn erase_slots(&mut self);

    #[cfg(test)]
    fn slot_bits(&self) -> Vec<u32> {
        Vec::new()
    }
}

impl EraseSlots for Box<[AtomicU32]> {
    fn erase_slots(&mut self) {
        for slot in self.iter_mut() {
            slot.get_mut().zeroize();
        }
    }

    #[cfg(test)]
    fn slot_bits(&self) -> Vec<u32> {
        self.iter()
            .map(|slot| slot.load(Ordering::SeqCst))
            .collect()
    }
}

#[cfg(test)]
thread_local! {
    static ERASED_CAPTURE_SLOT_BITS: std::cell::Cell<Vec<u32>> =
        const { std::cell::Cell::new(Vec::new()) };
}

#[cfg(test)]
fn take_erased_capture_slot_bits() -> Vec<u32> {
    ERASED_CAPTURE_SLOT_BITS.with(std::cell::Cell::take)
}

impl<T: EraseSlots> Drop for SensitiveCaptureSlots<T> {
    fn drop(&mut self) {
        self.0.erase_slots();
        #[cfg(test)]
        {
            ERASED_CAPTURE_SLOT_BITS.with(|bits| bits.set(self.0.slot_bits()));
        }
    }
}

struct SensitiveF64Buffers(Vec<Vec<f64>>);

impl Drop for SensitiveF64Buffers {
    fn drop(&mut self) {
        for buffer in &mut self.0 {
            buffer.zeroize();
        }
    }
}

/// Owns rubato's output allocation until every success, error, or panic path
/// has erased it in place. A bare `Vec<f64>` would only deallocate.
struct SensitiveResamplerOutput<T: EraseOwnedOutput>(T);

trait EraseOwnedOutput {
    fn erase_owned_output(&mut self);
}

impl EraseOwnedOutput for Vec<f64> {
    fn erase_owned_output(&mut self) {
        self.zeroize();
    }
}

impl SensitiveResamplerOutput<Vec<f64>> {
    /// The owned mono output, seen as the interleaved buffer rubato writes.
    fn buffer_mut(&mut self) -> Result<InterleavedSlice<&mut [f64]>, ResampleError> {
        let frames = self.0.len();
        InterleavedSlice::new_mut(&mut self.0, 1, frames).map_err(ResampleError::Buffer)
    }

    fn copy_f32(&self, frames: usize) -> Result<Vec<f32>, ResampleError> {
        let written = self
            .0
            .get(..frames)
            .ok_or(ResampleError::OutputOverrun { frames })?;
        Ok(written.iter().map(|&sample| sample as f32).collect())
    }
}

impl<T: EraseOwnedOutput> Drop for SensitiveResamplerOutput<T> {
    fn drop(&mut self) {
        self.0.erase_owned_output();
    }
}

/// `rubato::Async` retains f64 working/history buffers. Its documented reset
/// clears those buffers, so Drop guarantees cleanup on all exit paths.
struct SensitiveResampler<T: ResetRetainedState>(T);

trait ResetRetainedState {
    fn reset_retained_state(&mut self);
}

impl ResetRetainedState for Async<f64> {
    fn reset_retained_state(&mut self) {
        self.reset();
    }
}

impl<T: ResetRetainedState> Drop for SensitiveResampler<T> {
    fn drop(&mut self) {
        self.0.reset_retained_state();
    }
}

pub struct DictationState {
    loaded: Mutex<Option<LoadedModel>>,
    /// Serializes local cache verification and context construction.
    load_guard: tokio::sync::Mutex<()>,
    stop_flag: Arc<AtomicBool>,
    cancel_flag: Arc<AtomicBool>,
    active_session_id: Arc<Mutex<Option<String>>>,
    session_terminal: Arc<SessionTerminalControl>,
    /// Set for the lifetime of one record-then-transcribe session so a
    /// second `start_dictation` while one is in flight is rejected instead
    /// of silently resetting `stop_flag` and racing a second mic stream
    /// against the first. Cleared by `DictationSessionGuard::drop`, so every
    /// exit path (success, any error, or a panic unwind) releases it.
    session_active: Arc<AtomicBool>,
}

impl Default for DictationState {
    fn default() -> Self {
        Self {
            loaded: Mutex::new(None),
            load_guard: tokio::sync::Mutex::new(()),
            stop_flag: Arc::new(AtomicBool::new(false)),
            cancel_flag: Arc::new(AtomicBool::new(false)),
            active_session_id: Arc::new(Mutex::new(None)),
            session_terminal: Arc::new(SessionTerminalControl::default()),
            session_active: Arc::new(AtomicBool::new(false)),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SessionTerminalState {
    Idle,
    Active,
    Cancelling,
    ResultPublished,
    Complete,
}

struct SessionTerminalControl {
    state: Mutex<SessionTerminalState>,
    complete: Condvar,
}

impl Default for SessionTerminalControl {
    fn default() -> Self {
        Self {
            state: Mutex::new(SessionTerminalState::Idle),
            complete: Condvar::new(),
        }
    }
}

impl SessionTerminalControl {
    fn begin(&self) -> Result<(), DictationError> {
        let mut state = self.state.lock()?;
        *state = SessionTerminalState::Active;
        Ok(())
    }

    fn claim_result(&self) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if *state != SessionTerminalState::Active {
            return false;
        }
        *state = SessionTerminalState::ResultPublished;
        true
    }

    fn cancel_and_wait(&self) -> Result<(), DictationError> {
        let mut state = self.state.lock()?;
        if *state == SessionTerminalState::ResultPublished
            || *state == SessionTerminalState::Complete
        {
            return Err(DictationError::AlreadyResolved);
        }
        if *state != SessionTerminalState::Active && *state != SessionTerminalState::Cancelling {
            return Err(DictationError::NotActive);
        }
        *state = SessionTerminalState::Cancelling;
        while *state != SessionTerminalState::Complete {
            state = self.complete.wait(state)?;
        }
        Ok(())
    }

    fn finish(&self) {
        if let Ok(mut state) = self.state.lock() {
            *state = SessionTerminalState::Complete;
            self.complete.notify_all();
        }
    }

    #[cfg(test)]
    fn is_cancelling(&self) -> bool {
        self.state
            .lock()
            .map(|state| *state == SessionTerminalState::Cancelling)
            .unwrap_or(false)
    }
}

/// Releases `session_active` when a spawned dictation session ends, and
/// guarantees the "every finished session resolves to an event" contract
/// even when the session never gets to run its own emit.
///
/// Constructed by `start_dictation` immediately after the compare-exchange
/// that claims `session_active`, then moved whole into the `spawn_blocking`
/// closure — never built as the closure's first statement. A closure that
/// captures an already-built guard drops that guard's fields when the
/// closure itself is dropped, whether or not the closure body ever ran; a
/// guard built *inside* the closure only exists once the closure starts
/// executing, so a task the blocking pool never picks up (runtime shutdown,
/// a rejected spawn) would leave `session_active` wedged `true` forever with
/// no `stop_dictation` able to clear it.
struct DictationSessionGuard {
    session_active: Arc<AtomicBool>,
    events: Arc<dyn EventSink>,
    session_id: String,
    active_session_id: Arc<Mutex<Option<String>>>,
    terminal: Arc<SessionTerminalControl>,
    /// Set by `emit_result`/`emit_error` once the session has told the
    /// frontend what happened, so `Drop`'s fallback below does not also
    /// double-emit for a path that already resolved normally.
    emitted: bool,
}

impl DictationSessionGuard {
    #[cfg(test)]
    fn new(session_active: Arc<AtomicBool>, events: Arc<dyn EventSink>) -> Self {
        Self::with_session(
            session_active,
            Arc::new(Mutex::new(None)),
            Arc::new(SessionTerminalControl::default()),
            events,
            "test-session".to_string(),
        )
    }

    fn with_session(
        session_active: Arc<AtomicBool>,
        active_session_id: Arc<Mutex<Option<String>>>,
        terminal: Arc<SessionTerminalControl>,
        events: Arc<dyn EventSink>,
        session_id: String,
    ) -> Self {
        Self {
            session_active,
            active_session_id,
            terminal,
            events,
            session_id,
            emitted: false,
        }
    }

    /// Emit the session's `dictation-result` and mark it resolved.
    fn emit_result(&mut self, result: DictationResult) {
        self.emitted = true;
        self.events.emit("dictation-result", result);
    }

    /// Emit the session's `dictation-error` and mark it resolved.
    fn emit_error(&mut self, message: String) {
        self.emitted = true;
        self.events.emit(
            "dictation-error",
            DictationErrorPayload {
                session_id: self.session_id.clone(),
                message,
            },
        );
    }
}

impl Drop for DictationSessionGuard {
    fn drop(&mut self) {
        // Every ordinary exit path calls `emit_result`/`emit_error` before
        // returning. A path that did not — a panic unwinding out of
        // `transcribe` (whisper FFI included), or the closure never running
        // at all — still owes the frontend a resolution, or it sits waiting
        // on the defensive timeout instead of the real event contract.
        if !self.emitted {
            self.events.emit(
                "dictation-error",
                DictationErrorPayload {
                    session_id: self.session_id.clone(),
                    message: "Dictation session ended unexpectedly.".to_string(),
                },
            );
        }
        // A successful cancellation acknowledgement may only be released
        // after the terminal event and every local sensitive buffer have
        // unwound from the worker scope.
        self.session_active.store(false, Ordering::SeqCst);
        if let Ok(mut active) = self.active_session_id.lock() {
            if active.as_deref() == Some(self.session_id.as_str()) {
                *active = None;
            }
        }
        self.terminal.finish();
    }
}

// ── Types ───────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize)]
pub struct AsrStatus {
    pub loaded: bool,
    pub model_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DictationResult {
    pub session_id: String,
    pub text: String,
    pub duration_ms: u64,
}

/// Payload for the `dictation-error` event: a mic-stream build failure,
/// recording failure, resample failure, transcription failure, or an
/// over-length transcription that could not be delivered as a
/// `dictation-result`.
#[derive(Debug, Clone, Serialize)]
pub struct DictationErrorPayload {
    pub session_id: String,
    pub message: String,
}

const MAX_DICTATION_TEXT_UTF16_UNITS: usize = 32_768;

/// What a finished transcription resolves to: either a deliverable result
/// (including an empty one — silence is a valid outcome, not a dropped
/// event) or a rejection when the text cannot be bounded-encoded.
enum DictationEmission {
    Result(DictationResult),
    TooLong,
}

fn resolve_dictation_emission(
    session_id: String,
    text: String,
    duration_ms: u64,
) -> DictationEmission {
    let text_units = text
        .encode_utf16()
        .take(MAX_DICTATION_TEXT_UTF16_UNITS + 1)
        .count();
    if text_units > MAX_DICTATION_TEXT_UTF16_UNITS {
        return DictationEmission::TooLong;
    }

    DictationEmission::Result(DictationResult {
        session_id,
        text,
        duration_ms,
    })
}

/// Pure mapping from the loaded model's name to the status the frontend
/// reads. Kept separate from `get_asr_status` so the "report the real name,
/// not a hardcoded default" contract is testable without a real
/// `WhisperContext`.
fn asr_status_from_loaded_name(loaded_name: Option<&str>) -> AsrStatus {
    AsrStatus {
        loaded: loaded_name.is_some(),
        model_name: loaded_name.map(str::to_owned),
    }
}

/// Guards a dictation session from starting while one is already recording
/// or transcribing. Pure decision logic — no mic or model access — so it is
/// testable without hardware.
fn try_begin_dictation_session(session_active: &AtomicBool) -> Result<(), DictationError> {
    if session_active
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(DictationError::AlreadyInProgress);
    }
    Ok(())
}

// ── Commands ────────────────────────────────────────────────────────────

/// Load a Whisper GGML model from a deliberate local file selection.
pub async fn load_whisper_model(
    model_path: String,
    state: &DictationState,
) -> Result<AsrStatus, String> {
    load_model_from_path(&model_path, state).map_err(|error| error.to_string())
}

fn load_model_from_path(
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

const WHISPER_MODEL_FILE: &str = "ggml-base.en.bin";
const WHISPER_MODEL_SHA256: &str =
    "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002";
const WHISPER_MODEL_SIZE_BYTES: u64 = 147_964_211;
/// The sample rate whisper.cpp expects its input at: every recording is
/// resampled to this before decoding, and skipping the resample when the
/// capture already runs at it is only correct against this one number.
const SPEECH_MODEL_SAMPLE_RATE_HZ: f64 = 16_000.0;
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

async fn load_verified_cached_model(state: &DictationState) -> Result<AsrStatus, DictationError> {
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

fn start_dictation_session(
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

fn control_active_session(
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

// ── Internal helpers ────────────────────────────────────────────────────

/// The CPAL error kinds a capture failure is reported as, in the order the
/// error callback publishes them. That callback runs on the stream's own
/// thread, so it may publish nothing but an index into this table; the
/// control thread turns the index back into a message once the stream is
/// dropped. `ErrorKind` is `#[non_exhaustive]`, so a kind this table does not
/// name still fails the capture, only without its detail.
const CAPTURE_FAILURE_KINDS: &[cpal::ErrorKind] = &[
    cpal::ErrorKind::DeviceBusy,
    cpal::ErrorKind::DeviceChanged,
    cpal::ErrorKind::DeviceNotAvailable,
    cpal::ErrorKind::HostUnavailable,
    cpal::ErrorKind::InvalidInput,
    cpal::ErrorKind::PermissionDenied,
    cpal::ErrorKind::RealtimeDenied,
    cpal::ErrorKind::ResourceExhausted,
    cpal::ErrorKind::StreamInvalidated,
    cpal::ErrorKind::UnsupportedConfig,
    cpal::ErrorKind::UnsupportedOperation,
    cpal::ErrorKind::Xrun,
    cpal::ErrorKind::BackendError,
    cpal::ErrorKind::Other,
];

/// Published codes are one-based so this one can mean "no kind published",
/// which a reader must be able to tell apart from the table's first entry.
const NO_CAPTURE_FAILURE: u8 = 0;

fn capture_failure_code(kind: cpal::ErrorKind) -> u8 {
    CAPTURE_FAILURE_KINDS
        .iter()
        .position(|known| *known == kind)
        .and_then(|index| u8::try_from(index + 1).ok())
        .unwrap_or(u8::MAX)
}

fn capture_failure_kind(code: u8) -> Option<cpal::ErrorKind> {
    code.checked_sub(1)
        .and_then(|index| CAPTURE_FAILURE_KINDS.get(usize::from(index)))
        .copied()
}

fn cpal_runtime_failure_callback(
    stream_failed: Arc<AtomicBool>,
    failure_code: Arc<AtomicU8>,
) -> impl FnMut(cpal::Error) + Send + 'static {
    move |error| {
        // CPAL calls this on the stream's own thread, so an atomic store is
        // the only thing it may do: composing the message belongs to the
        // control thread, after the stream is dropped. The first failure
        // keeps the kind, because later ones are consequences of it.
        let _ = failure_code.compare_exchange(
            NO_CAPTURE_FAILURE,
            capture_failure_code(error.kind()),
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
        stream_failed.store(true, Ordering::SeqCst);
    }
}

/// A fixed-capacity single-producer single-consumer queue of microphone
/// samples. Samples live as `f32` bits in atomic slots, so the producer half
/// publishes from the OS audio thread without waiting on the control thread,
/// and the slots are erased once both halves have dropped.
struct CaptureRing {
    storage: SensitiveCaptureSlots<Box<[AtomicU32]>>,
    published: AtomicUsize,
    consumed: AtomicUsize,
}

impl CaptureRing {
    fn slots(&self) -> &[AtomicU32] {
        &self.storage.0
    }
}

/// The write half, owned by the CPAL data callback.
struct CaptureProducer(Arc<CaptureRing>);

/// The read half, owned by the control thread.
struct CaptureConsumer(Arc<CaptureRing>);

/// Allocates every slot the capture bound needs, so neither half ever
/// allocates again and no sample outlives the last half unerased.
fn capture_ring(capacity: usize) -> (CaptureProducer, CaptureConsumer) {
    let ring = Arc::new(CaptureRing {
        storage: SensitiveCaptureSlots((0..capacity).map(|_| AtomicU32::new(0)).collect()),
        published: AtomicUsize::new(0),
        consumed: AtomicUsize::new(0),
    });
    (CaptureProducer(Arc::clone(&ring)), CaptureConsumer(ring))
}

impl CaptureProducer {
    /// The whole of what the CPAL data callback does: copy into slots that
    /// already exist and abandon whatever does not fit. Returns how many
    /// samples were accepted. Nothing here waits for the control thread or
    /// grows storage, which is what the OS audio thread requires of it.
    fn push_partial(&mut self, data: &[f32]) -> usize {
        let ring = &*self.0;
        let published = ring.published.load(Ordering::Relaxed);
        let free = ring.slots().len() - (published - ring.consumed.load(Ordering::Acquire));
        let accepted = data.len().min(free);
        for (offset, sample) in data.iter().take(accepted).enumerate() {
            let slot = &ring.slots()[(published + offset) % ring.slots().len()];
            slot.store(sample.to_bits(), Ordering::Relaxed);
        }
        ring.published
            .store(published + accepted, Ordering::Release);
        accepted
    }
}

impl CaptureConsumer {
    /// Appends up to `limit` published samples, oldest first, and returns
    /// their slots to the producer.
    fn drain_into(&mut self, out: &mut Vec<f32>, limit: usize) {
        let ring = &*self.0;
        let consumed = ring.consumed.load(Ordering::Relaxed);
        let taken = (ring.published.load(Ordering::Acquire) - consumed).min(limit);
        for offset in 0..taken {
            let slot = &ring.slots()[(consumed + offset) % ring.slots().len()];
            out.push(f32::from_bits(slot.load(Ordering::Relaxed)));
        }
        ring.consumed.store(consumed + taken, Ordering::Release);
    }
}

/// Moves what the callback published into the owned capture buffer, stopping
/// at the capture bound so its preallocated storage never grows. The control
/// thread is the only side that runs this.
fn drain_capture_ring(
    captured_rx: &mut CaptureConsumer,
    buffer: &mut SensitiveCaptureBuffer,
    capacity: usize,
) {
    let room = capacity.saturating_sub(buffer.0.len());
    captured_rx.drain_into(&mut buffer.0, room);
}

/// Record audio from the default input device until the stop flag is set
/// or 15 seconds elapse. Returns (samples, sample_rate, channels).
fn record_mic(stop: &AtomicBool) -> Result<(Vec<f32>, u32, u16), CaptureError> {
    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or(CaptureError::NoMicrophone)?;

    let config = device
        .default_input_config()
        .map_err(CaptureError::Config)?;

    let sample_rate = config.sample_rate();
    let channels = config.channels();
    let capacity = sample_rate as usize * 15 * channels as usize;
    // The ring carries the whole capture bound, so a drain the OS deschedules
    // costs no sample this session would have kept: the callback is refused
    // only once the 15 seconds are already in hand. Both halves unwind with
    // this frame, and the last of them to drop erases every slot.
    let (mut captured_tx, mut captured_rx) = capture_ring(capacity);
    let mut buffer = SensitiveCaptureBuffer(Vec::with_capacity(capacity));
    let stream_failed = Arc::new(AtomicBool::new(false));
    let failure_code = Arc::new(AtomicU8::new(NO_CAPTURE_FAILURE));

    let stream = device
        .build_input_stream(
            config.into(),
            move |data: &[f32], _: &cpal::InputCallbackInfo| {
                captured_tx.push_partial(data);
            },
            cpal_runtime_failure_callback(stream_failed.clone(), failure_code.clone()),
            None,
        )
        .map_err(CaptureError::BuildStream)?;

    stream.play().map_err(CaptureError::Play)?;

    // Poll the stop flag every 50ms, up to 15 seconds
    let max_iters = 15_000 / 50;
    for _ in 0..max_iters {
        if stop.load(Ordering::SeqCst) || stream_failed.load(Ordering::SeqCst) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
        drain_capture_ring(&mut captured_rx, &mut buffer, capacity);
    }

    drop(stream);
    drain_capture_ring(&mut captured_rx, &mut buffer, capacity);

    let samples = finish_capture_after_stream_status(buffer, &stream_failed, &failure_code)?;

    Ok((samples, sample_rate, channels))
}

/// CPAL's error callback is authoritative: do not extract a partial capture
/// after it fired. Dropping the owned buffer on this error path zeroizes its
/// contents before the dictation worker can resample or transcribe anything,
/// and a stream that died after `play()` reaches the worker as an error
/// rather than as a successful silent recording.
fn finish_capture_after_stream_status(
    mut buffer: SensitiveCaptureBuffer,
    stream_failed: &AtomicBool,
    failure_code: &AtomicU8,
) -> Result<Vec<f32>, CaptureError> {
    if stream_failed.load(Ordering::SeqCst) {
        return Err(CaptureError::StreamFailed(capture_failure_kind(
            failure_code.load(Ordering::SeqCst),
        )));
    }

    Ok(std::mem::take(&mut buffer.0))
}

/// Convert interleaved multi-channel audio to mono by averaging channels.
fn to_mono(samples: &[f32], channels: usize) -> Vec<f32> {
    samples
        .chunks(channels)
        .map(|frame| frame.iter().sum::<f32>() / channels as f32)
        .collect()
}

/// Runs a fallible resampler step while retaining its f64 input under RAII
/// erasure. The guard exists before the supplied operation begins, so both an
/// error return and panic unwind erase the converted microphone samples.
fn with_sensitive_resampler_input<T>(
    input: Vec<f64>,
    operation: impl FnOnce(&[Vec<f64>]) -> Result<T, ResampleError>,
) -> Result<T, ResampleError> {
    let input = SensitiveF64Buffers(vec![input]);
    operation(&input.0)
}

/// Resample mono audio from `src_rate` to 16 kHz using rubato.
fn resample_to_16k(input: &[f32], src_rate: u32) -> Result<Vec<f32>, ResampleError> {
    if input.is_empty() {
        return Ok(vec![]);
    }

    let params = SincInterpolationParameters {
        sinc_len: 256,
        f_cutoff: Some(0.95),
        interpolation: SincInterpolationType::Linear,
        oversampling_factor: 256,
        window: WindowFunction::BlackmanHarris2,
    };

    let ratio = SPEECH_MODEL_SAMPLE_RATE_HZ / f64::from(src_rate);

    let mut resampler = SensitiveResampler(
        Async::<f64>::new_sinc(ratio, 2.0, &params, 1024, 1, FixedAsync::Input)
            .map_err(ResampleError::Create)?,
    );

    let input_f64 = input.iter().map(|&sample| sample as f64).collect();
    let frames = input.len();
    let resampled = with_sensitive_resampler_input(input_f64, |channels| {
        let adapter =
            SequentialSliceOfVecs::new(channels, 1, frames).map_err(ResampleError::Buffer)?;
        let needed = resampler.0.process_all_needed_output_len(frames);
        let mut output = SensitiveResamplerOutput(vec![0.0; needed]);
        let (_input, output_len) = resampler
            .0
            .process_all_into_buffer(&adapter, &mut output.buffer_mut()?, frames, None)
            .map_err(ResampleError::Process)?;
        output.copy_f32(output_len)
    })?;

    Ok(resampled)
}

/// Run Whisper inference on 16 kHz mono f32 audio.
fn transcribe(ctx: &WhisperContext, audio: &[f32]) -> Result<String, TranscribeError> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, rc::Rc};

    struct ResetProbe(Rc<Cell<bool>>);

    impl ResetRetainedState for ResetProbe {
        fn reset_retained_state(&mut self) {
            self.0.set(true);
        }
    }

    struct EraseOutputProbe(Rc<Cell<bool>>);

    impl EraseOwnedOutput for EraseOutputProbe {
        fn erase_owned_output(&mut self) {
            self.0.set(true);
        }
    }

    struct EraseSlotsProbe(Rc<Cell<bool>>);

    impl EraseSlots for EraseSlotsProbe {
        fn erase_slots(&mut self) {
            self.0.set(true);
        }
    }

    #[test]
    fn local_voice_loader_uses_only_the_verified_cached_model_reader() {
        const SPEECH_SOURCE: &str = include_str!("speech.rs");
        let production_source = SPEECH_SOURCE
            .rsplit_once("#[cfg(test)]")
            .map(|(source, _tests)| source)
            .expect("speech production source precedes its test module");

        assert!(production_source.contains("verified_cached_model::read_verified_cached_model"));
        assert!(!production_source.contains("model_download"));
        assert!(!production_source.contains("ensure_model"));
        assert!(!production_source.contains("reqwest::"));
    }

    #[test]
    fn resampler_guards_clean_up_on_success_error_and_unwind() {
        let success_reset = Rc::new(Cell::new(false));
        {
            let _resampler = SensitiveResampler(ResetProbe(Rc::clone(&success_reset)));
        }
        assert!(success_reset.get());

        let error_reset = Rc::new(Cell::new(false));
        let error = {
            let _resampler = SensitiveResampler(ResetProbe(Rc::clone(&error_reset)));
            Err::<(), _>("forced resampler error")
        };
        assert_eq!(error, Err("forced resampler error"));
        assert!(error_reset.get());

        let unwind_reset = Rc::new(Cell::new(false));
        let unwind = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _resampler = SensitiveResampler(ResetProbe(Rc::clone(&unwind_reset)));
            panic!("forced resampler unwind");
        }));
        assert!(unwind.is_err());
        assert!(unwind_reset.get());

        let success_output = Rc::new(Cell::new(false));
        {
            let _output = SensitiveResamplerOutput(EraseOutputProbe(Rc::clone(&success_output)));
        }
        assert!(success_output.get());

        let error_output = Rc::new(Cell::new(false));
        let error = {
            let _output = SensitiveResamplerOutput(EraseOutputProbe(Rc::clone(&error_output)));
            Err::<(), _>("forced output error")
        };
        assert_eq!(error, Err("forced output error"));
        assert!(error_output.get());

        let unwind_output = Rc::new(Cell::new(false));
        let unwind = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _output = SensitiveResamplerOutput(EraseOutputProbe(Rc::clone(&unwind_output)));
            panic!("forced output unwind");
        }));
        assert!(unwind.is_err());
        assert!(unwind_output.get());

        let result = resample_to_16k(&vec![0.25; 4_800], 48_000).unwrap();
        assert!(!result.is_empty());
    }

    #[test]
    fn dictation_event_source_boundary_admits_only_bounded_final_text() {
        match resolve_dictation_emission("session".to_string(), "hello world".to_string(), 1500) {
            DictationEmission::Result(result) => {
                assert_eq!(result.text, "hello world");
                assert_eq!(result.duration_ms, 1500);
            }
            DictationEmission::TooLong => panic!("expected a bounded result"),
        }

        let exact_unicode_limit = "😀".repeat(16_384);
        assert!(matches!(
            resolve_dictation_emission("session".to_string(), exact_unicode_limit, 1501),
            DictationEmission::Result(_)
        ));
        assert!(matches!(
            resolve_dictation_emission("session".to_string(), "x".repeat(32_769), 1502),
            DictationEmission::TooLong
        ));
        assert!(matches!(
            resolve_dictation_emission(
                "session".to_string(),
                format!("{}x", "😀".repeat(16_384)),
                1503
            ),
            DictationEmission::TooLong
        ));
    }

    /// Regression for the defect where an empty transcription emitted
    /// nothing at all, leaving the frontend stuck in "transcribing" forever.
    /// An empty transcription is a valid outcome (the user said nothing
    /// intelligible) and must still resolve to a deliverable result.
    #[test]
    fn empty_transcription_resolves_to_an_empty_deliverable_result_not_silence() {
        match resolve_dictation_emission("session".to_string(), String::new(), 800) {
            DictationEmission::Result(result) => {
                assert_eq!(result.text, "");
                assert_eq!(result.duration_ms, 800);
            }
            DictationEmission::TooLong => panic!("an empty transcription is never too long"),
        }
    }

    #[test]
    fn asr_status_reports_the_actual_loaded_model_name_not_a_hardcoded_default() {
        let status = asr_status_from_loaded_name(Some("my-custom-model.bin"));
        assert!(status.loaded);
        assert_eq!(status.model_name, Some("my-custom-model.bin".to_string()));

        // A custom local model remains the status source when it was loaded
        // before the cached Whisper artifact.
        let custom = asr_status_from_loaded_name(Some(WHISPER_MODEL_FILE));
        assert_eq!(custom.model_name, Some(WHISPER_MODEL_FILE.to_string()));
        let other = asr_status_from_loaded_name(Some("fine-tuned-en.bin"));
        assert_eq!(other.model_name, Some("fine-tuned-en.bin".to_string()));
    }

    #[test]
    fn asr_status_reports_unloaded_with_no_model_name() {
        let status = asr_status_from_loaded_name(None);
        assert!(!status.loaded);
        assert_eq!(status.model_name, None);
    }

    #[test]
    fn start_dictation_guard_rejects_a_second_session_while_one_is_active() {
        let session_active = AtomicBool::new(false);

        assert!(try_begin_dictation_session(&session_active).is_ok());
        assert!(session_active.load(Ordering::SeqCst));

        // A second call while the first is still recording/transcribing
        // must not reset shared state or spawn a second mic stream.
        let second = try_begin_dictation_session(&session_active);
        assert!(matches!(second, Err(DictationError::AlreadyInProgress)));
        assert_eq!(
            second.map_err(|error| error.to_string()),
            Err("Dictation is already in progress. Stop the current session first.".to_string())
        );
        assert!(session_active.load(Ordering::SeqCst));

        // Once the first session ends (mirrors DictationSessionGuard::drop),
        // starting again is allowed.
        session_active.store(false, Ordering::SeqCst);
        assert!(try_begin_dictation_session(&session_active).is_ok());
    }

    #[test]
    fn cancel_ack_linearizes_result_publication_until_worker_cleanup_completes() {
        let terminal = Arc::new(SessionTerminalControl::default());
        terminal.begin().unwrap();
        let start_race = Arc::new(std::sync::Barrier::new(2));
        let worker_terminal = terminal.clone();
        let worker_race = start_race.clone();

        let worker = std::thread::spawn(move || {
            worker_race.wait();
            while !worker_terminal.is_cancelling() {
                std::thread::yield_now();
            }
            // The result edge loses to a successfully acknowledged cancel.
            assert!(!worker_terminal.claim_result());
            // This is the worker's final cleanup edge, after capture,
            // resampling, and inference locals have unwound.
            worker_terminal.finish();
        });

        start_race.wait();
        assert!(terminal.cancel_and_wait().is_ok());
        worker.join().unwrap();
        assert!(!terminal.claim_result());
    }

    /// Pins the OS audio thread's whole share of the capture path — the data
    /// callback body and the ring push it calls — then drives that path in
    /// sequence: alternating pushes and drains deliver every sample in order,
    /// the drain stops at the capture bound, and the ring then refuses what no
    /// longer fits instead of waiting or growing.
    #[test]
    fn the_pinned_capture_path_never_locks_and_never_grows_past_the_capture_bound() {
        // A Windows checkout may end the source's lines with CRLF.
        let source = include_str!("speech.rs").replace("\r\n", "\n");
        let record_mic = source
            .split_once("fn record_mic(")
            .expect("record_mic must exist")
            .1
            .split_once("fn finish_capture_after_stream_status(")
            .expect("record_mic must end before capture finalization")
            .0;
        let data_callback = record_mic
            .split_once(".build_input_stream(")
            .expect("record_mic must build an input stream")
            .1
            .split_once("cpal_runtime_failure_callback")
            .expect("the data callback must precede the error callback")
            .0;
        assert_eq!(
            data_callback.trim(),
            "config.into(),\n            move |data: &[f32], _: &cpal::InputCallbackInfo| {\n                captured_tx.push_partial(data);\n            },"
        );

        let ring_push = source
            .split_once("fn push_partial(")
            .expect("push_partial must exist")
            .1
            .split_once("impl CaptureConsumer {")
            .expect("push_partial must end before the consumer half")
            .0;
        for forbidden in ["Mutex", "try_lock", "lock", "extend_from_slice"] {
            assert!(
                !ring_push.contains(forbidden),
                "the ring push must not mention {forbidden}"
            );
        }

        const BOUND: usize = 4;
        let (mut captured_tx, mut captured_rx) = capture_ring(BOUND);
        let mut buffer = SensitiveCaptureBuffer(Vec::with_capacity(BOUND));
        let slots = buffer.0.as_ptr();

        assert_eq!(captured_tx.push_partial(&[0.1, 0.2]), 2);
        drain_capture_ring(&mut captured_rx, &mut buffer, BOUND);
        assert_eq!(captured_tx.push_partial(&[0.3, 0.4]), 2);
        drain_capture_ring(&mut captured_rx, &mut buffer, BOUND);
        assert_eq!(buffer.0, vec![0.1, 0.2, 0.3, 0.4]);

        // With the bound reached the drain stops taking samples, the ring
        // fills, and the callback is refused rather than waiting or growing.
        assert_eq!(captured_tx.push_partial(&[0.5, 0.6]), 2);
        drain_capture_ring(&mut captured_rx, &mut buffer, BOUND);
        assert_eq!(captured_tx.push_partial(&[0.7, 0.8, 0.9]), 2);
        assert_eq!(captured_tx.push_partial(&[1.0]), 0);
        assert_eq!(buffer.0, vec![0.1, 0.2, 0.3, 0.4]);
        assert!(
            std::ptr::eq(buffer.0.as_ptr(), slots),
            "the capture buffer must never reallocate"
        );
    }

    /// A capture ring holds a whole dictation session. Returning those slots
    /// to the allocator without overwriting them would leave the recording
    /// readable in released memory, so the storage erases on every exit path,
    /// unwind included.
    #[test]
    fn the_capture_ring_erases_its_slots_before_they_are_freed() {
        let erased = Rc::new(Cell::new(false));
        {
            let _slots = SensitiveCaptureSlots(EraseSlotsProbe(Rc::clone(&erased)));
        }
        assert!(erased.get());

        let unwound = Rc::new(Cell::new(false));
        let unwind = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _slots = SensitiveCaptureSlots(EraseSlotsProbe(Rc::clone(&unwound)));
            panic!("forced capture ring unwind");
        }));
        assert!(unwind.is_err());
        assert!(unwound.get());

        // Erasure covers every slot the callback could have written, not only
        // the ones the drain had yet to take. The view is filled by
        // `SensitiveCaptureSlots`' Drop, so a ring that stored a bare box
        // would leave this empty.
        let _ = super::take_erased_capture_slot_bits();
        let (mut producer, mut consumer) = capture_ring(4);
        assert_eq!(producer.push_partial(&[0.1, -0.2, 0.3, 0.4]), 4);
        let mut drained = Vec::new();
        consumer.drain_into(&mut drained, 2);
        assert_eq!(drained, vec![0.1, -0.2]);
        assert!(producer
            .0
            .slots()
            .iter()
            .all(|slot| slot.load(Ordering::SeqCst) != 0));
        drop(producer);
        drop(consumer);
        assert_eq!(super::take_erased_capture_slot_bits(), vec![0, 0, 0, 0]);
    }

    #[test]
    fn cpal_runtime_error_rejects_before_capture_sample_extraction() {
        let stream_failed = Arc::new(AtomicBool::new(false));
        let failure_code = Arc::new(AtomicU8::new(NO_CAPTURE_FAILURE));
        let mut error_callback =
            cpal_runtime_failure_callback(Arc::clone(&stream_failed), Arc::clone(&failure_code));
        error_callback(cpal::Error::with_message(
            cpal::ErrorKind::DeviceNotAvailable,
            "disconnected",
        ));
        // A later error is a consequence of the first, so the reported kind
        // stays the one that broke the stream.
        error_callback(cpal::Error::new(cpal::ErrorKind::Xrun));
        let result = finish_capture_after_stream_status(
            SensitiveCaptureBuffer(vec![0.2, -0.3]),
            &stream_failed,
            &failure_code,
        );

        assert!(matches!(
            result,
            Err(CaptureError::StreamFailed(Some(
                cpal::ErrorKind::DeviceNotAvailable
            )))
        ));
        assert_eq!(
            result.map_err(|error| error.to_string()),
            Err(format!(
                "Microphone stream failed: {}",
                cpal::ErrorKind::DeviceNotAvailable
            ))
        );
    }

    /// A stream that dies after `play()` delivers no block at all, so the
    /// capture is empty. Reporting that as a successful empty recording would
    /// hand the worker silence to transcribe and resolve the session as
    /// though the microphone had worked.
    #[test]
    fn a_stream_that_dies_after_play_surfaces_as_an_error_not_an_empty_capture() {
        // The assertions below drive the helpers directly, so this pin is
        // what binds them to `record_mic`: a build that dropped either call
        // would return Ok([]) for a dead stream while the helpers stayed
        // green.
        let source = include_str!("speech.rs");
        let record_mic = source
            .split_once("fn record_mic(")
            .expect("record_mic must exist")
            .1
            .split_once("fn finish_capture_after_stream_status(")
            .expect("record_mic must end before capture finalization")
            .0;
        assert!(
            record_mic.contains(
                "cpal_runtime_failure_callback(stream_failed.clone(), failure_code.clone()),"
            ),
            "record_mic must register the failure callback that sets these atomics"
        );
        assert!(
            record_mic.contains(
                "finish_capture_after_stream_status(buffer, &stream_failed, &failure_code)?"
            ),
            "record_mic must finish the capture through the helper that reads them"
        );

        let stream_failed = Arc::new(AtomicBool::new(false));
        let failure_code = Arc::new(AtomicU8::new(NO_CAPTURE_FAILURE));

        // Without a failure an empty capture is a legitimate empty result.
        assert_eq!(
            finish_capture_after_stream_status(
                SensitiveCaptureBuffer(Vec::new()),
                &stream_failed,
                &failure_code,
            )
            .map_err(|error| error.to_string()),
            Ok(Vec::new())
        );

        let mut error_callback =
            cpal_runtime_failure_callback(Arc::clone(&stream_failed), Arc::clone(&failure_code));
        error_callback(cpal::Error::new(cpal::ErrorKind::StreamInvalidated));

        assert_eq!(
            finish_capture_after_stream_status(
                SensitiveCaptureBuffer(Vec::new()),
                &stream_failed,
                &failure_code,
            )
            .map_err(|error| error.to_string()),
            Err(format!(
                "Microphone stream failed: {}",
                cpal::ErrorKind::StreamInvalidated
            ))
        );

        // A kind the table does not name still fails the capture.
        let unnamed_code = AtomicU8::new(u8::MAX);
        let unnamed = finish_capture_after_stream_status(
            SensitiveCaptureBuffer(Vec::new()),
            &stream_failed,
            &unnamed_code,
        );
        assert!(matches!(unnamed, Err(CaptureError::StreamFailed(None))));
        assert_eq!(
            unnamed.map_err(|error| error.to_string()),
            Err("Microphone stream failed.".to_string())
        );
    }

    /// Collects every event a mock `EventSink` receives, so a test can assert
    /// exactly what a `DictationSessionGuard` emitted.
    struct RecordingEventSink {
        events: Mutex<Vec<(String, serde_json::Value)>>,
    }

    impl RecordingEventSink {
        fn new() -> Self {
            Self {
                events: Mutex::new(Vec::new()),
            }
        }

        fn events(&self) -> Vec<(String, serde_json::Value)> {
            self.events.lock().unwrap().clone()
        }
    }

    impl EventSink for RecordingEventSink {
        fn emit_json(&self, event: &str, payload: serde_json::Value) {
            self.events
                .lock()
                .unwrap()
                .push((event.to_string(), payload));
        }
    }

    #[test]
    fn emit_result_releases_the_flag_and_marks_the_session_resolved() {
        let session_active = Arc::new(AtomicBool::new(true));
        let sink = Arc::new(RecordingEventSink::new());
        {
            let mut guard = DictationSessionGuard::new(session_active.clone(), sink.clone());
            guard.emit_result(DictationResult {
                session_id: "test-session".to_string(),
                text: "hi".to_string(),
                duration_ms: 10,
            });
            assert!(session_active.load(Ordering::SeqCst));
        }
        assert!(!session_active.load(Ordering::SeqCst));

        // Drop's fallback must not also fire once the session already
        // resolved through `emit_result`.
        let events = sink.events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "dictation-result");
    }

    /// Regression: a panic unwinding out of the spawned session (whisper FFI
    /// included) used to release `session_active` via `Drop` but emit
    /// nothing, leaving the frontend to fall back on the 45s timeout instead
    /// of the "every finished session resolves to an event" contract.
    #[test]
    fn a_panic_inside_the_session_still_yields_exactly_one_dictation_error() {
        let session_active = Arc::new(AtomicBool::new(true));
        let sink = Arc::new(RecordingEventSink::new());

        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = DictationSessionGuard::new(session_active.clone(), sink.clone());
            panic!("simulated whisper FFI panic");
        }));
        assert!(outcome.is_err());

        assert!(!session_active.load(Ordering::SeqCst));
        let events = sink.events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "dictation-error");
    }

    /// Regression: the guard used to be built as the closure's first
    /// statement, so a spawned task the blocking pool never ran (a rejected
    /// spawn, or a shutdown racing the spawn) left `session_active` wedged
    /// `true` forever with nothing able to clear it. Building the guard
    /// right after the compare-exchange and moving it whole into the
    /// closure means even a closure that is dropped without ever running
    /// still releases the flag, because dropping the closure drops its
    /// already-captured guard.
    #[test]
    fn a_guard_that_is_never_run_still_clears_the_flag() {
        let session_active = Arc::new(AtomicBool::new(true));
        let sink = Arc::new(RecordingEventSink::new());

        let guard = DictationSessionGuard::new(session_active.clone(), sink.clone());
        // Simulates a closure that captured the guard but was dropped
        // before its body ever executed.
        drop(guard);

        assert!(!session_active.load(Ordering::SeqCst));
        assert_eq!(sink.events().len(), 1);
        assert_eq!(sink.events()[0].0, "dictation-error");
    }

    #[test]
    fn dictation_refusals_keep_their_messages() {
        let cases = [
            (
                DictationError::InvalidSessionId,
                "Dictation session id is invalid.",
            ),
            (
                DictationError::ModelNotLoaded,
                "Whisper model not loaded. Call load_whisper_model first.",
            ),
            (
                DictationError::AlreadyResolved,
                "Dictation session already resolved.",
            ),
            (
                DictationError::NotActive,
                "Dictation session is not active.",
            ),
            (
                DictationError::ModelPath(filesystem::FileRefusal::NotFoundOrNotAccessible),
                "File not found or not accessible",
            ),
            (
                DictationError::ModelCache(ModelCacheError::NoDataDirectory),
                "Could not determine data directory",
            ),
        ];
        for (error, message) in cases {
            assert_eq!(error.to_string(), message);
        }

        let init = WhisperError::InitError;
        assert_eq!(
            DictationError::ModelLoad(init).to_string(),
            format!("Failed to load Whisper model: {init}")
        );
        assert_eq!(
            DictationError::VerifiedModelLoad(init).to_string(),
            format!("Failed to load verified local Whisper model: {init}")
        );
    }

    /// The poisoned-lock refusal is printed from std's `PoisonError`, so it
    /// must equal what formatting a real poisoned guard printed before.
    #[test]
    fn a_poisoned_dictation_lock_reports_the_formatted_poison_error() {
        let mutex = Arc::new(Mutex::new(()));
        let poisoner = Arc::clone(&mutex);
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.lock().unwrap();
            panic!("forced poison");
        })
        .join();
        let poisoned = mutex.lock().expect_err("the mutex must be poisoned");
        let legacy = format!("Lock error: {poisoned}");

        assert_eq!(DictationError::from(poisoned).to_string(), legacy);
        assert_eq!(
            legacy,
            "Lock error: poisoned lock: another task failed inside"
        );
    }

    #[test]
    fn cancelling_a_session_that_is_not_active_or_already_resolved_is_refused() {
        let idle = SessionTerminalControl::default();
        let error = idle
            .cancel_and_wait()
            .expect_err("an idle terminal has nothing to cancel");
        assert!(matches!(error, DictationError::NotActive));
        assert_eq!(error.to_string(), "Dictation session is not active.");

        let resolved = SessionTerminalControl::default();
        resolved.begin().unwrap();
        assert!(resolved.claim_result());
        let error = resolved
            .cancel_and_wait()
            .expect_err("a published result cannot be cancelled");
        assert!(matches!(error, DictationError::AlreadyResolved));
        assert_eq!(error.to_string(), "Dictation session already resolved.");
    }

    #[test]
    fn capture_resample_and_transcribe_failures_keep_their_messages() {
        assert_eq!(
            CaptureError::NoMicrophone.to_string(),
            "No microphone found"
        );
        let device_busy = cpal::Error::new(cpal::ErrorKind::DeviceBusy);
        assert_eq!(
            CaptureError::Config(cpal::Error::new(cpal::ErrorKind::DeviceBusy)).to_string(),
            format!("Failed to get mic config: {device_busy}")
        );
        assert_eq!(
            CaptureError::BuildStream(cpal::Error::new(cpal::ErrorKind::DeviceBusy)).to_string(),
            format!("Failed to build mic stream: {device_busy}")
        );
        assert_eq!(
            CaptureError::Play(cpal::Error::new(cpal::ErrorKind::DeviceBusy)).to_string(),
            format!("Failed to start mic: {device_busy}")
        );

        let output = SensitiveResamplerOutput(vec![0.0_f64; 2]);
        let overrun = output
            .copy_f32(3)
            .expect_err("frames past the buffer must be refused");
        assert!(matches!(
            overrun,
            ResampleError::OutputOverrun { frames: 3 }
        ));
        assert_eq!(
            overrun.to_string(),
            "Resample error: 3 output frames exceed the output buffer"
        );

        assert_eq!(
            TranscribeError::State(WhisperError::FailedToCreateState).to_string(),
            format!("Whisper state error: {}", WhisperError::FailedToCreateState)
        );
        assert_eq!(
            TranscribeError::Inference(WhisperError::FailedToCreateState).to_string(),
            format!(
                "Whisper inference error: {}",
                WhisperError::FailedToCreateState
            )
        );
    }
}
