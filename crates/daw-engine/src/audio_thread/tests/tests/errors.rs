use super::*;

/// The text every audio-thread failure carries to a host, pinned so a
/// reworded or swapped variant fails here rather than in a renderer spec.
#[test]
fn audio_thread_errors_print_their_messages() {
    let cases = [
        (
            AudioThreadError::SpawnWorker {
                worker: AudioWorker::Owner,
                cause: std::io::Error::other("no threads left"),
            },
            "Failed to spawn audio owner thread: no threads left",
        ),
        (
            AudioThreadError::SpawnWorker {
                worker: AudioWorker::Liveness,
                cause: std::io::Error::other("no threads left"),
            },
            "Failed to spawn audio liveness thread: no threads left",
        ),
        (
            AudioThreadError::SpawnWorker {
                worker: AudioWorker::PluginReclaimer,
                cause: std::io::Error::other("no threads left"),
            },
            "Failed to spawn plugin reclaimer thread: no threads left",
        ),
        (
            AudioThreadError::SpawnWorker {
                worker: AudioWorker::CaptureReclaimer,
                cause: std::io::Error::other("no threads left"),
            },
            "Failed to spawn capture reclaimer thread: no threads left",
        ),
        (
            AudioThreadError::StartupTimedOut,
            "Timed out waiting for audio stream startup",
        ),
        (
            AudioThreadError::OwnerExitedDuringStartup,
            "Audio owner thread exited during startup",
        ),
        (
            AudioThreadError::StartedWithoutCaptureWorker,
            "Audio stream started without its capture worker",
        ),
        (
            AudioThreadError::StartedWithoutSampleRate,
            "Audio stream started without reporting its sample rate",
        ),
        (
            AudioThreadError::ZeroOutputChannels,
            "Audio output device reports zero channels",
        ),
        (
            AudioThreadError::CaptureWorkerUnavailable,
            "Capture completion worker unavailable",
        ),
        (
            AudioThreadError::CaptureWorkerStopped,
            "Capture completion worker stopped",
        ),
    ];
    for (error, message) in cases {
        assert_eq!(error.to_string(), message);
    }
}

#[cfg(not(windows))]
#[test]
fn a_device_error_prints_the_backend_message_unchanged() {
    let error = AudioThreadError::from(crate::device::OutputDeviceError::NoDefaultDevice);
    assert!(matches!(error, AudioThreadError::Device(_)));
    assert_eq!(error.to_string(), "No default audio output device found");
}

#[cfg(feature = "command-capture-fixture")]
#[test]
fn capture_fixture_errors_print_their_messages() {
    use super::CaptureFixtureError;
    assert_eq!(
        CaptureFixtureError::InputNotOpen.to_string(),
        "Fixture input is not open"
    );
    assert_eq!(
        CaptureFixtureError::FramesOutsideCapacity.to_string(),
        "Fixture render frames outside callback capacity"
    );
    assert_eq!(
        CaptureFixtureError::OutputStopped.to_string(),
        "Fixture output stopped"
    );
}
