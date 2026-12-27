use super::super::errors::{CaptureError, DictationError, ResampleError, TranscribeError};
use super::super::sensitive::SensitiveResamplerOutput;
use crate::commands::filesystem;
use crate::commands::verified_cached_model::ModelCacheError;
use std::sync::{Arc, Mutex};
use whisper_rs::WhisperError;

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
