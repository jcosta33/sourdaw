use super::errors::DictationError;
use crate::events::{EventSink, EventSinkExt};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use whisper_rs::WhisperContext;

// ── Managed state ───────────────────────────────────────────────────────

/// The model bound to the loaded `WhisperContext`, kept together so a
/// reader can never observe a `loaded: true` status paired with a stale or
/// missing name — see `get_asr_status`.
#[derive(Clone)]
pub(crate) struct LoadedModel {
    pub(crate) ctx: Arc<WhisperContext>,
    pub(crate) name: String,
}

pub struct DictationState {
    pub(crate) loaded: Mutex<Option<LoadedModel>>,
    /// Serializes local cache verification and context construction.
    pub(crate) load_guard: tokio::sync::Mutex<()>,
    pub(crate) stop_flag: Arc<AtomicBool>,
    pub(crate) cancel_flag: Arc<AtomicBool>,
    pub(crate) active_session_id: Arc<Mutex<Option<String>>>,
    pub(crate) session_terminal: Arc<SessionTerminalControl>,
    /// Set for the lifetime of one record-then-transcribe session so a
    /// second `start_dictation` while one is in flight is rejected instead
    /// of silently resetting `stop_flag` and racing a second mic stream
    /// against the first. Cleared by `DictationSessionGuard::drop`, so every
    /// exit path (success, any error, or a panic unwind) releases it.
    pub(crate) session_active: Arc<AtomicBool>,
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
pub(crate) enum SessionTerminalState {
    Idle,
    Active,
    Cancelling,
    ResultPublished,
    Complete,
}

pub(crate) struct SessionTerminalControl {
    pub(crate) state: Mutex<SessionTerminalState>,
    pub(crate) complete: Condvar,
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
    pub(crate) fn begin(&self) -> Result<(), DictationError> {
        let mut state = self.state.lock()?;
        *state = SessionTerminalState::Active;
        Ok(())
    }

    pub(crate) fn claim_result(&self) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if *state != SessionTerminalState::Active {
            return false;
        }
        *state = SessionTerminalState::ResultPublished;
        true
    }

    pub(crate) fn cancel_and_wait(&self) -> Result<(), DictationError> {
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

    pub(crate) fn finish(&self) {
        if let Ok(mut state) = self.state.lock() {
            *state = SessionTerminalState::Complete;
            self.complete.notify_all();
        }
    }

    #[cfg(test)]
    pub(crate) fn is_cancelling(&self) -> bool {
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
pub(crate) struct DictationSessionGuard {
    pub(crate) session_active: Arc<AtomicBool>,
    pub(crate) events: Arc<dyn EventSink>,
    pub(crate) session_id: String,
    pub(crate) active_session_id: Arc<Mutex<Option<String>>>,
    pub(crate) terminal: Arc<SessionTerminalControl>,
    /// Set by `emit_result`/`emit_error` once the session has told the
    /// frontend what happened, so `Drop`'s fallback below does not also
    /// double-emit for a path that already resolved normally.
    pub(crate) emitted: bool,
}

impl DictationSessionGuard {
    #[cfg(test)]
    pub(crate) fn new(session_active: Arc<AtomicBool>, events: Arc<dyn EventSink>) -> Self {
        Self::with_session(
            session_active,
            Arc::new(Mutex::new(None)),
            Arc::new(SessionTerminalControl::default()),
            events,
            "test-session".to_string(),
        )
    }

    pub(crate) fn with_session(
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
    pub(crate) fn emit_result(&mut self, result: DictationResult) {
        self.emitted = true;
        self.events.emit("dictation-result", result);
    }

    /// Emit the session's `dictation-error` and mark it resolved.
    pub(crate) fn emit_error(&mut self, message: String) {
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

pub(crate) const MAX_DICTATION_TEXT_UTF16_UNITS: usize = 32_768;

/// What a finished transcription resolves to: either a deliverable result
/// (including an empty one — silence is a valid outcome, not a dropped
/// event) or a rejection when the text cannot be bounded-encoded.
pub(crate) enum DictationEmission {
    Result(DictationResult),
    TooLong,
}

pub(crate) fn resolve_dictation_emission(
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
pub(crate) fn asr_status_from_loaded_name(loaded_name: Option<&str>) -> AsrStatus {
    AsrStatus {
        loaded: loaded_name.is_some(),
        model_name: loaded_name.map(str::to_owned),
    }
}

/// Guards a dictation session from starting while one is already recording
/// or transcribing. Pure decision logic — no mic or model access — so it is
/// testable without hardware.
pub(crate) fn try_begin_dictation_session(
    session_active: &AtomicBool,
) -> Result<(), DictationError> {
    if session_active
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(DictationError::AlreadyInProgress);
    }
    Ok(())
}
