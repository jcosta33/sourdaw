use super::super::errors::DictationError;
use super::super::state::{
    resolve_dictation_emission, try_begin_dictation_session, DictationEmission, DictationResult,
    DictationSessionGuard, SessionTerminalControl,
};
use crate::events::EventSink;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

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
