//! Native OS Audio Thread
//!
//! Owns the thread the stream lives on and the render callback the device
//! seam carries. Which platform API the stream runs through is the device
//! seam's decision (`crate::device`): cpal on macOS and Linux, the
//! IAudioClient3/WASAPI backend on Windows (ADR 0027).
//!
//! The submodules split the seam by owner: `handle` owns the control-side
//! handle and its owner thread, `stream` builds the device streams, `render`
//! is the callback itself, `capture` owns the input period, and `liveness`
//! turns callback progress into the render verdict.

mod capture;
#[cfg(feature = "command-capture-fixture")]
mod capture_fixture;
mod handle;
mod liveness;
mod render;
mod stream;

use crate::device::OutputDeviceError;
use std::panic::{catch_unwind, AssertUnwindSafe};
#[cfg(test)]
use std::sync::mpsc::Sender;
use std::time::Duration;

/// Largest block the audio callback renders in one call: every scratch the
/// callback owns is sized for this, and the device negotiation never asks for
/// more. `daw-plugin-host` activates its plugins against the same figure —
/// that crate cannot depend on this one, so it restates the value as
/// `clap_wrapper::MAX_BUFFER` under the TS↔Rust-style lockstep rule, and
/// `sourdaw-native` welds the pair with a compile-time equality assert. On
/// the wasm side the `daw-dsp` instance wrappers and the TS worklet
/// processors restate the same figure for their entry clamps and scratch
/// buffers — as named consts (`GRAND_BOULE_BLOCK_FRAMES`,
/// `LEVAIN_BLOCK_FRAMES`, the two `MAX_BLOCK_SIZE`s, `MAX_SCRATCH_FRAMES`)
/// and as raw 4096 literals — none of which can depend on the engine either.
pub const MAX_CALLBACK_FRAMES: usize = 4096;

/// A control-side worker thread the engine spawns around its output stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AudioWorker {
    /// The thread that builds, owns and finally drops the device streams.
    Owner,
    /// The thread that publishes the render-stall verdict.
    Liveness,
    /// The thread that frees graph objects the callback retires.
    PluginReclaimer,
    /// The thread that frees capture buffers and completes takes.
    CaptureReclaimer,
}

impl AudioWorker {
    const fn description(self) -> &'static str {
        match self {
            Self::Owner => "audio owner",
            Self::Liveness => "audio liveness",
            Self::PluginReclaimer => "plugin reclaimer",
            Self::CaptureReclaimer => "capture reclaimer",
        }
    }
}

/// Why the audio thread, its output stream, or its capture worker could not
/// be started or reached.
///
/// Every variant is built on a control-side thread — the caller, the owner
/// thread, or a backend's stream thread before its buffer loop runs. The
/// render callback reports mid-stream failures as a `Copy`
/// [`crate::engine_events::StreamErrorKind`] and never builds one of these.
#[derive(Debug)]
pub enum AudioThreadError {
    /// The operating system refused to spawn a worker thread.
    SpawnWorker {
        worker: AudioWorker,
        cause: std::io::Error,
    },
    /// The owner thread did not report a started stream in time.
    StartupTimedOut,
    /// The owner thread ended before it reported a started stream.
    OwnerExitedDuringStartup,
    /// The stream started without publishing its capture worker.
    StartedWithoutCaptureWorker,
    /// The stream started without publishing the rate it opened at.
    StartedWithoutSampleRate,
    /// The default output device opened with no channels.
    ZeroOutputChannels,
    /// The capture completion worker was never published.
    CaptureWorkerUnavailable,
    /// The capture completion worker has stopped.
    CaptureWorkerStopped,
    /// The platform backend could not open or start the output device.
    Device(OutputDeviceError),
}

impl core::fmt::Display for AudioThreadError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::SpawnWorker { worker, cause } => write!(
                f,
                "Failed to spawn {} thread: {cause}",
                worker.description()
            ),
            Self::StartupTimedOut => f.write_str("Timed out waiting for audio stream startup"),
            Self::OwnerExitedDuringStartup => {
                f.write_str("Audio owner thread exited during startup")
            }
            Self::StartedWithoutCaptureWorker => {
                f.write_str("Audio stream started without its capture worker")
            }
            Self::StartedWithoutSampleRate => {
                f.write_str("Audio stream started without reporting its sample rate")
            }
            Self::ZeroOutputChannels => f.write_str("Audio output device reports zero channels"),
            Self::CaptureWorkerUnavailable => f.write_str("Capture completion worker unavailable"),
            Self::CaptureWorkerStopped => f.write_str("Capture completion worker stopped"),
            Self::Device(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for AudioThreadError {}

impl From<OutputDeviceError> for AudioThreadError {
    fn from(error: OutputDeviceError) -> Self {
        Self::Device(error)
    }
}

fn spawn_worker_error(worker: AudioWorker) -> impl FnOnce(std::io::Error) -> AudioThreadError {
    move |cause| AudioThreadError::SpawnWorker { worker, cause }
}

/// What the control side asks of the owner thread.
///
/// One channel carries all commands, so a request sent before the handle is dropped
/// is always handled before the shutdown that follows it.
pub(crate) enum OwnerCommand {
    Shutdown,
    #[cfg(test)]
    Barrier(Sender<()>),
    /// Open the capture stream now. See [`open_pending_capture`] for why the
    /// input device is opened from here rather than while the engine starts.
    OpenCapture,
    CloseCapture,
    PrepareCapture(CapturePeriod),
    StartProjectTake(crate::project_take::PendingProjectTake),
    ProjectTakeTick,
}

fn reclaim_retired<T>(retired: T) {
    if catch_unwind(AssertUnwindSafe(|| drop(retired))).is_err() {
        eprintln!("[Engine] Plugin destructor panicked during retirement");
    }
}

/// How often the retirement and capture-feed reclaimers poll their rings.
const RETIREMENT_RECLAIMER_POLL_INTERVAL: Duration = Duration::from_millis(10);

pub use capture::{
    CaptureCompletionService, CaptureFirstInput, CapturePeriodObservation, CapturePeriodSnapshot,
    CaptureServiceProgress,
};
#[cfg(feature = "command-capture-fixture")]
pub use capture_fixture::{CaptureFixtureError, CaptureLifecycleDriver, ProjectFixtureStamp};
pub use handle::{spawn_audio_thread, AudioThreadHandle};

pub(crate) use capture::{CaptureFeed, CapturePeriod};
#[cfg(feature = "command-capture-fixture")]
pub(crate) use capture_fixture::{capture_lifecycle_driver, CaptureLifecycleParts};
#[cfg(any(test, feature = "command-capture-fixture"))]
pub(crate) use handle::detached_audio_thread_handle;
#[cfg(test)]
pub(crate) use handle::observed_audio_thread_handle;
pub(crate) use handle::{
    new_capture_refusal_slot, new_input_latency_slot, new_output_buffer_frames_slot,
    new_output_path_frames_slot, new_output_stream_fault_slot, spawn_audio_thread_with_diagnostics,
    SpawnedAudioThread,
};
pub(crate) use liveness::{
    new_render_liveness, RenderLiveness, RenderLivenessPolicy, RenderStallWatch,
    RENDER_LIVENESS_POLICY,
};
pub(crate) use render::DeviceRenderer;
pub(crate) use stream::PREFERRED_BUFFER_FRAMES;
#[cfg(any(not(windows), test))]
pub(crate) use stream::{effective_buffer_size, negotiated_buffer_size};

/// The callback-deadline contract read through [`crate::EngineHandle`]'s own
/// public surface, which is what `cargo test -p daw-engine audio_deadline`
/// names.
///
/// The sibling `capture_seam_tests` assert the same recording rule by
/// loading the atomic slot directly. That oracle cannot fail if the accessor
/// above it stops reading the slot the engine was built with, so these drive
/// the sink and read [`crate::EngineHandle::output_stream_fault`], the figure a
/// caller actually reaches.
#[cfg(test)]
#[path = "tests/audio_deadline.rs"]
mod audio_deadline;
/// The native input path, driven through the production render callback.
///
/// [`DeviceRenderer::render`] is where a capture ring becomes a block on the
/// scheduler's input bus, so these drive that method with a device buffer of
/// their own and a feed handed over exactly as the capture side hands one over.
#[cfg(test)]
#[path = "tests/capture_render_tests/mod.rs"]
mod capture_render_tests;
#[cfg(test)]
#[path = "tests/capture_seam_tests/mod.rs"]
mod capture_seam_tests;
/// Compensation's real-time contract, driven through the production render
/// callback.
///
/// Every delay line the graph runs is built control-side and reaches the
/// callback owning its buffers, and a line the callback replaces or gives up
/// leaves over the ADR 0020 retirement route. Both halves are one property of
/// this callback: an allocation and a free are equally fatal on the audio
/// thread, and `assert_no_alloc` catches both.
///
/// The interceptor is installed as the test binary's global allocator by the
/// scheduler's own guards and exists only in debug builds
/// (`assert_no_alloc`'s `disable_release` feature is on by default), which is
/// why this module is `#[cfg(all(test, debug_assertions))]`.
#[cfg(all(test, debug_assertions))]
#[path = "tests/compensation_render_alloc_guards.rs"]
mod compensation_render_alloc_guards;
/// What the device is handed, driven through the production render callback.
///
/// [`DeviceRenderer::render`] is the callback the device seam carries. The
/// shadow gate is applied there and nowhere else, and the master meter
/// measures the same buffer that gate decides the contents of, so both are
/// properties of this one method — these drive it directly with a device
/// buffer of their own rather than a device.
#[cfg(test)]
#[path = "tests/device_output_tests.rs"]
mod device_output_tests;
#[cfg(test)]
#[path = "tests/tests/mod.rs"]
mod tests;
