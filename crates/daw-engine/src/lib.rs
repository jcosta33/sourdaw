#![cfg_attr(
    test,
    allow(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::panic,
        reason = "tests assert by unwrapping and fail by panicking"
    )
)]

pub mod audio_thread;
pub mod capture;
mod capture_clock;
mod engine_handle;
mod project_take;
#[cfg(feature = "command-capture-fixture")]
pub use audio_thread::CaptureLifecycleDriver;
pub use audio_thread::{
    CaptureCompletionService, CaptureFirstInput, CapturePeriodObservation, CapturePeriodSnapshot,
    CaptureServiceProgress,
};
pub use capture_clock::{CaptureClockQuality, CaptureClockSnapshot};
pub(crate) mod device;
pub mod retrospective;
/// Why an engine has no capture side. The device seam itself stays internal;
/// its refusal is the one part of it a host has to be able to name.
pub use device::{
    assess_clock_drift_warning, assess_clock_drift_warning_for_platform, enumerate_audio_devices,
    AudioDeviceDescriptor, AudioDeviceInventory, BufferSizeRange, InputOpenRefusal,
    InputOutputClockWarning, OutputDeviceFallbackNotice, OutputFallbackReason,
    RequestedAudioDevice, MACOS_AGGREGATE_DEVICE_HINT,
};
pub mod engine_events;
mod float_mode;
pub mod hosted_touch;
mod meter;
pub mod midi;
pub mod midi_fx;
pub mod offline;
pub mod pdc;
pub mod playback_windows;
pub mod plugin_slot;
pub mod scheduler;
mod stock_bitcrusher;
mod stock_delay;
mod stock_eq;
mod stock_filter;
mod stock_modulation;
pub mod timeline;
pub mod transport_map;

pub use audio_thread::AudioThreadError;

pub use engine_handle::CommandError;
pub use engine_handle::DefaultPeriodRetryError;
pub use engine_handle::EngineBootError;
pub use engine_handle::EngineOpenOptions;
pub use engine_handle::EngineStartError;
pub use engine_handle::GraphBatchError;
pub use engine_handle::GroupedProjectTake;
pub use engine_handle::GroupedProjectTakeRequest;
pub use engine_handle::GroupedProjectTakeRoute;
pub use engine_handle::GroupedProjectTakeTicket;
pub use engine_handle::GroupedProjectTakeTrack;
pub use engine_handle::PreparedCaptureRegistration;
pub use engine_handle::ProjectTake;
pub use engine_handle::ProjectTakeEndpoint;
pub use engine_handle::ProjectTakeError;
pub use engine_handle::ProjectTakeRequest;
pub use engine_handle::ProjectTakeSelection;
pub use engine_handle::ProjectTakeTicket;

#[cfg(any(test, feature = "command-capture-fixture"))]
pub use engine_handle::{engine_handle_for_command_capture, CommandCaptureFixture};

#[cfg(feature = "command-capture-fixture")]
pub use engine_handle::{capture_lifecycle_fixture, capture_lifecycle_fixture_at_rate};

#[cfg(test)]
pub(crate) use engine_handle::engine_handle_fixture;

/// The command ring a started engine boots with. A channel swap only ever
/// grows the ring, so every live engine's ring holds at least this many.
pub const COMMAND_RING_CAPACITY: usize = 256;

/// Capacity per channel of the non-shadowed master PCM analysis rings. Fixed at
/// compile time (about 1.36 s at 48 kHz) so the rings can be allocated before
/// the device stream negotiates its sample rate.
pub const MASTER_PCM_RING_CAPACITY: usize = 65_536;

use audio_thread::AudioThreadHandle;
use engine_events::EngineEvent;
use midi::diagnostics::ActiveMidiRtDiagnosticsReader;
use rtrb::{Consumer, Producer};
use scheduler::GraphCommand;
use scheduler::GraphProgressReader;
use scheduler::MeterReader;
use scheduler::RetiredGraphObjects;
use scheduler::TransportPositionReader;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize};
use std::sync::mpsc::Sender;
use std::sync::Arc;
use timeline::TimelineRtDiagnosticsReader;

const PROJECT_TAKE_MAX_ENDPOINTS: usize = 2;
const GROUPED_TAKE_MAX_CHANNELS: usize = 32;
const PROJECT_TAKE_MAX_FRAMES: u32 = 65_536;
const MAX_SAFE_JS_INTEGER: u64 = 9_007_199_254_740_991;

fn validate_project_take_window(
    first_frame: u64,
    frame_count: u32,
) -> Result<(), ProjectTakeError> {
    if frame_count == 0
        || frame_count > PROJECT_TAKE_MAX_FRAMES
        || first_frame
            .checked_add(u64::from(frame_count))
            .is_none_or(|end| end > MAX_SAFE_JS_INTEGER)
    {
        return Err(ProjectTakeError::InvalidRequest);
    }
    Ok(())
}

fn validate_project_take(request: &ProjectTakeRequest) -> Result<(), ProjectTakeError> {
    validate_project_take_window(request.first_frame, request.frame_count)?;
    if request.endpoints.is_empty() || request.endpoints.len() > PROJECT_TAKE_MAX_ENDPOINTS {
        return Err(ProjectTakeError::InvalidRequest);
    }
    for (index, endpoint) in request.endpoints.iter().enumerate() {
        if endpoint.endpoint.is_empty()
            || endpoint.left == endpoint.right
            || request.endpoints[..index]
                .iter()
                .any(|previous| previous.endpoint == endpoint.endpoint)
        {
            return Err(ProjectTakeError::InvalidRequest);
        }
    }
    Ok(())
}

pub struct EngineHandle {
    instance_id: u64,
    command_tx: Producer<GraphCommand>,
    /// Hands freshly provisioned retirement consumers to the reclaimer thread
    /// when the command channel is reallocated for a large batch.
    retired_adoption_tx: Sender<Consumer<RetiredGraphObjects>>,
    audio_thread: AudioThreadHandle,
    next_plugin_id: usize,
    /// How many effect-table slots this handle has sent registrations for and
    /// not yet sent retirements for.
    ///
    /// The scheduler holds one effect table and three producers fill it: graph
    /// devices, engine-owned plugin instances, and the crumbs capture slot.
    /// This is the count of that whole population, and it is authoritative for
    /// what has been *sent* — which is the number that decides a refusal,
    /// because the callback refuses exactly what exceeds capacity, counts it,
    /// and cannot report it to the caller who asked. Every registration and
    /// every retirement crosses the ring through [`EngineHandle::push`], so
    /// the ledger is maintained in one place and no producer can bypass it;
    /// what each command does to the table is
    /// [`GraphCommand::effect_table_delta`], which is exhaustive over the
    /// vocabulary so a new registering command cannot be added without saying
    /// so.
    ///
    /// A prediction, reconciled against the callback's own refusal record:
    /// the callback refuses a colliding id before the table takes the
    /// instance, so that registration's slot comes back here when
    /// [`Self::midi_rt_diagnostics_snapshot`] observes the collision the
    /// callback counted. Until that observation the ledger over-counts and
    /// admission refuses early — the safe side of a prediction, never
    /// headroom the table does not have.
    effect_registrations: usize,
    /// The cumulative `effect_id_collisions` and `unsupported_effect_additions`
    /// count, summed, whose slots the ledger has already returned. Both
    /// counters are cumulative refusals the callback counts after this
    /// ledger incremented — a colliding id and a note-sink built-in refused
    /// onto the master chain alike — and both never reset, so slots are
    /// returned by diffing their sum against this baseline rather than by
    /// consuming the raw snapshot. Cumulative counters sum to a cumulative
    /// counter, so summing them and diffing once is exact.
    reconciled_effect_refusals: u64,
    /// Plugin ids this handle has put on the scheduler's input tap and not
    /// taken off again.
    ///
    /// The same shape of ledger as [`Self::effect_registrations`] and for the
    /// same reason: the callback's own refusal is a counter it cannot return
    /// to the caller who asked, so the ceiling is enforced where an `Err`
    /// reaches that caller and the callback's refusal stays the last line.
    ///
    /// Maintained in [`Self::push`] alone, for every command that reaches the
    /// ring by any route, because the typed methods are not the only door: a
    /// public [`GraphCommand`] batch registers consumers too. An id joins on a
    /// registration, and leaves on an unregistration or on any command that
    /// finally drops its effect — exactly the set [`crate::engine_handle::commands::final_dropped_effect_id`]
    /// names, which is `RemovePlugin` together with the retired
    /// track- and bus-device variants, not plugin removals alone. That mirrors
    /// the callback, which prunes the bus inside its own final drop.
    ///
    /// The same sender precondition the effect ledger rests on holds here: a
    /// retirement is only ever sent for a target already resolved against the
    /// project the sender holds. A mis-targeted one drifts this ledger exactly
    /// as it drifts [`Self::effect_registrations`] — freeing a slot the
    /// callback still holds, so the next registration is admitted here and
    /// then refused where nobody can hear it.
    capture_consumers: Vec<usize>,
    timeline_monitors_input: bool,
    /// One attempt per nonempty input-holder period, including a refused open.
    capture_period_requested: bool,
    capture_period_used: bool,
    /// Revoked once by the control side; reopening uses a different slot.
    capture_period_revoked: Arc<AtomicBool>,
    capture_period: CapturePeriodObservation,
    retired_capture_events: Vec<(Consumer<EngineEvent>, Arc<AtomicU8>)>,
    midi_rt_diagnostics: ActiveMidiRtDiagnosticsReader,
    timeline_rt_diagnostics: TimelineRtDiagnosticsReader,
    graph_progress: GraphProgressReader,
    transport_position: TransportPositionReader,
    meter: MeterReader,
    /// Stream errors the engine's output device reported.
    engine_events: Consumer<EngineEvent>,
    /// Stream errors the engine's input device reported.
    ///
    /// Its own ring rather than a shared one: the two backends run their
    /// error callbacks on different threads, and `EngineEvent`'s ring is
    /// SPSC, so one `Producer` cannot serve both sides (see
    /// `audio_thread::PendingCapture`). [`Self::drain_engine_events`] merges
    /// the two into one ordered `Vec`, output first.
    capture_events: Consumer<EngineEvent>,
    /// The rate the stream actually opened at. Every command that names a time
    /// in seconds is converted to frames against this and nothing else.
    sample_rate: f32,
    capture_clock: capture_clock::CaptureClock,
    /// What the capture ring published as its settled latency, in frames, or
    /// zero while it is not serving. Written by the audio thread, read here.
    input_latency_frames: Arc<AtomicUsize>,
    /// The kind of the capture-side refusal `capture_side` last stored, or
    /// zero for none, encoded as `kind.to_slot()`.
    ///
    /// A refusal cannot cross the capture ring the way a mid-stream error
    /// does: whichever route produced it — a refused open, or a refused
    /// start, which by then has already handed the ring's producer to a
    /// backend that dropped it — the producer may already be gone by the
    /// time the refusal is known. This slot needs no producer, so it is
    /// always available to store into (see `audio_thread::capture_side`).
    /// [`Self::drain_engine_events`] swaps it back to zero on every drain and
    /// turns a non-zero read into one `EngineEvent::StreamError`.
    capture_refusal: Arc<AtomicU8>,
    /// Whether the output stream's render callback is still being called,
    /// as decided by the audio thread's watchdog — see
    /// `audio_thread::RenderLiveness`. This is the verdict
    /// [`Self::is_rendering`] reads; a handle existing is not the same
    /// thing, because a fatal output-stream error leaves this slot filled
    /// with a handle whose callback stopped.
    liveness: audio_thread::RenderLiveness,
    /// The kind of the last non-xrun error the output stream reported, or
    /// zero for none, encoded as `kind.to_slot()`.
    ///
    /// Detail beside `rendering`, not the verdict itself: it may be `Some`
    /// while `rendering` is still `true` (a survived `DeviceChanged` reroute,
    /// or a recovered WASAPI invalidation), and it is never cleared back to
    /// zero, so [`Self::output_stream_fault`] always reports the newest
    /// report the stream made. See `audio_thread::new_output_stream_fault_slot`.
    output_stream_fault: Arc<AtomicU8>,
    /// The frames the output device's last callback asked for, published by
    /// the audio thread — see `audio_thread::new_output_buffer_frames_slot`
    /// and [`Self::output_buffer_frames`].
    output_buffer_frames: Arc<AtomicUsize>,
    /// The backend's whole output-path figure, published by the audio thread
    /// only once two consecutive callbacks agree — see
    /// `audio_thread::new_output_path_frames_slot` and
    /// [`Self::output_path_frames`].
    output_path_frames: Arc<AtomicUsize>,
    /// Control half of the retrospective ring. The matching writer lives in
    /// the capture callback and retains input only while this side is armed.
    retrospective: crate::retrospective::RetrospectiveControl,
    /// Non-shadowed master stereo PCM from the render callback, tapped after the
    /// master insert chain and fader for display analysis. Two mono SPSC rings
    /// read together by [`Self::read_master_pcm`]; shadowed callbacks push
    /// nothing, so what crosses is what the device was actually handed.
    master_pcm_left_rx: Consumer<f32>,
    master_pcm_right_rx: Consumer<f32>,
    requested_buffer_frames: Option<usize>,
    negotiated_buffer_frames: Option<usize>,
    supported_buffer_size_range: Option<BufferSizeRange>,
    requested_output_device: Option<RequestedAudioDevice>,
    granted_output_device_id: Option<String>,
    granted_output_device_name: Option<String>,
    output_fallback_notice: Option<OutputDeviceFallbackNotice>,
    requested_input_device: Option<RequestedAudioDevice>,
    requested_sample_rate: Option<u32>,
    supported_sample_rates: Vec<u32>,
    active_project_takes: Vec<Arc<AtomicBool>>,
}
