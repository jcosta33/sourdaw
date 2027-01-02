use super::startup::{reserve_engine_instance_id, EngineStartError, NEXT_ENGINE_INSTANCE};
use crate::audio_thread::{self, CapturePeriodObservation};
use crate::capture_clock;
use crate::engine_events::{engine_event_channel, EngineEvent};
use crate::midi::diagnostics::active_midi_rt_diagnostics_channel;
use crate::midi::diagnostics::ActiveMidiRtDiagnosticsReader;
use crate::scheduler::{
    graph_progress_channel, meter_channel, transport_position_channel, GraphCommand,
    GraphProgressReader, MeterReader, RetiredGraphObjects, TransportPositionReader,
    CRUMBS_CAPTURE_RESERVE,
};
use crate::timeline::{timeline_rt_diagnostics_channel, TimelineRtDiagnosticsReader};
use crate::EngineHandle;
use crate::MASTER_PCM_RING_CAPACITY;
use rtrb::{Consumer, Producer, RingBuffer};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::mpsc::Sender;
use std::sync::Arc;

/// Assemble a fixture `EngineHandle` around channel ends a caller already
/// built.
///
/// The test constructors below — this module's and `mod tests`'s — differ
/// only in which ends of which channels they keep live and which they let
/// drop; the struct literal itself never varies, so it is written once here
/// rather than once per caller. Every reader and consumer is required rather
/// than defaulted, so a caller wanting one dropped still has to build the
/// pair and drop its other half explicitly — the same
/// `let (_tx, rx) = channel();` pattern every call site already used before
/// this was extracted. `capture_refusal` is likewise taken as a parameter
/// rather than built internally: a caller driving `drain_engine_events`
/// against a preset refusal needs to hold the same slot this handle reads.
#[cfg(any(test, feature = "command-capture-fixture"))]
#[allow(clippy::too_many_arguments)]
pub(crate) fn engine_handle_fixture(
    command_tx: Producer<GraphCommand>,
    retired_adoption_tx: Sender<Consumer<RetiredGraphObjects>>,
    midi_rt_diagnostics: ActiveMidiRtDiagnosticsReader,
    timeline_rt_diagnostics: TimelineRtDiagnosticsReader,
    graph_progress: GraphProgressReader,
    transport_position: TransportPositionReader,
    meter: MeterReader,
    engine_events: Consumer<EngineEvent>,
    capture_events: Consumer<EngineEvent>,
    capture_refusal: Arc<AtomicU8>,
    liveness: audio_thread::RenderLiveness,
    output_stream_fault: Arc<AtomicU8>,
) -> Result<EngineHandle, EngineStartError> {
    let (_master_pcm_left_tx, master_pcm_left_rx) = RingBuffer::new(MASTER_PCM_RING_CAPACITY);
    let (_master_pcm_right_tx, master_pcm_right_rx) = RingBuffer::new(MASTER_PCM_RING_CAPACITY);
    Ok(EngineHandle {
        instance_id: reserve_engine_instance_id(&NEXT_ENGINE_INSTANCE)?,
        command_tx,
        retired_adoption_tx,
        audio_thread: audio_thread::detached_audio_thread_handle(),
        next_plugin_id: 1000,
        effect_registrations: 0,
        reconciled_effect_refusals: 0,
        capture_consumers: Vec::with_capacity(CRUMBS_CAPTURE_RESERVE),
        timeline_monitors_input: false,
        capture_period_requested: false,
        capture_period_used: false,
        capture_period_revoked: Arc::new(AtomicBool::new(false)),
        capture_period: CapturePeriodObservation::new(),
        retired_capture_events: Vec::new(),
        midi_rt_diagnostics,
        timeline_rt_diagnostics,
        graph_progress,
        transport_position,
        meter,
        engine_events,
        capture_events,
        sample_rate: 48_000.0,
        capture_clock: capture_clock::CaptureClock::new(),
        input_latency_frames: audio_thread::new_input_latency_slot(),
        capture_refusal,
        liveness,
        output_stream_fault,
        output_buffer_frames: audio_thread::new_output_buffer_frames_slot(),
        output_path_frames: audio_thread::new_output_path_frames_slot(),
        retrospective: crate::retrospective::retrospective_capture().0,
        master_pcm_left_rx,
        master_pcm_right_rx,
        requested_buffer_frames: None,
        negotiated_buffer_frames: None,
        supported_buffer_size_range: None,
        requested_output_device: None,
        granted_output_device_id: None,
        granted_output_device_name: None,
        output_fallback_notice: None,
        requested_input_device: None,
        requested_sample_rate: None,
        supported_sample_rates: Vec::new(),
        active_project_takes: Vec::new(),
    })
}

#[cfg(any(test, feature = "command-capture-fixture"))]
impl EngineHandle {
    pub fn set_negotiated_buffer_for_test(
        &mut self,
        requested: Option<usize>,
        negotiated: Option<usize>,
        supported: Option<crate::BufferSizeRange>,
    ) {
        self.requested_buffer_frames = requested;
        self.negotiated_buffer_frames = negotiated;
        self.supported_buffer_size_range = supported;
    }

    pub fn set_negotiated_devices_for_test(
        &mut self,
        requested_output_device: Option<crate::RequestedAudioDevice>,
        granted_output_device_id: Option<String>,
        granted_output_device_name: Option<String>,
        output_fallback_notice: Option<crate::OutputDeviceFallbackNotice>,
        requested_input_device: Option<crate::RequestedAudioDevice>,
    ) {
        self.requested_output_device = requested_output_device;
        self.granted_output_device_id = granted_output_device_id;
        self.granted_output_device_name = granted_output_device_name;
        self.output_fallback_notice = output_fallback_notice;
        self.requested_input_device = requested_input_device;
    }

    pub fn set_negotiated_sample_rate_for_test(
        &mut self,
        sample_rate: f32,
        requested_sample_rate: Option<u32>,
        supported_sample_rates: Vec<u32>,
    ) {
        self.sample_rate = sample_rate;
        self.requested_sample_rate = requested_sample_rate;
        self.supported_sample_rates = supported_sample_rates;
    }

    pub fn push_active_project_take_for_test(&mut self, active: Arc<AtomicBool>) {
        self.active_project_takes
            .retain(|flag| flag.load(Ordering::Acquire));
        self.active_project_takes.push(active);
    }
}

/// A command-capture handle, the consumer its commands land in, and the
/// receiver its retirement-consumer adoptions land in.
#[cfg(any(test, feature = "command-capture-fixture"))]
pub type CommandCaptureFixture = (
    EngineHandle,
    Consumer<GraphCommand>,
    std::sync::mpsc::Receiver<Consumer<RetiredGraphObjects>>,
);

/// Build a handle whose commands land in the returned consumer. Fails only
/// when the process has exhausted engine instance identities.
///
/// The audio thread is the only thing an `EngineHandle` cannot have in a test —
/// it needs a real output device — and it is also the only part a command test
/// does not exercise: a command's whole journey is the ring between this handle
/// and [`crate::scheduler::AudioScheduler`], which a test can drive directly.
#[cfg(any(test, feature = "command-capture-fixture"))]
pub fn engine_handle_for_command_capture(
    capacity: usize,
) -> Result<CommandCaptureFixture, EngineStartError> {
    let (command_tx, command_rx) = RingBuffer::new(capacity);
    let (_diagnostics_tx, diagnostics_reader) = active_midi_rt_diagnostics_channel();
    let (_timeline_diagnostics_tx, timeline_diagnostics_reader) = timeline_rt_diagnostics_channel();
    let (_graph_progress_tx, graph_progress_reader) = graph_progress_channel();
    let (_transport_position_tx, transport_position_reader) = transport_position_channel();
    let (_meter_tx, meter_reader) = meter_channel();
    let (_engine_event_tx, engine_event_rx) = engine_event_channel();
    let (_capture_event_tx, capture_event_rx) = engine_event_channel();
    let (retired_adoption_tx, retired_adoption_rx) = std::sync::mpsc::channel();

    Ok((
        engine_handle_fixture(
            command_tx,
            retired_adoption_tx,
            diagnostics_reader,
            timeline_diagnostics_reader,
            graph_progress_reader,
            transport_position_reader,
            meter_reader,
            engine_event_rx,
            capture_event_rx,
            audio_thread::new_capture_refusal_slot(),
            audio_thread::new_render_liveness(),
            audio_thread::new_output_stream_fault_slot(),
        )?,
        command_rx,
        retired_adoption_rx,
    ))
}

/// A controlled input/renderer driver for cross-crate native lifecycle tests.
/// Both actual capture delivery and rendering use the graph returned here.
#[cfg(feature = "command-capture-fixture")]
pub fn capture_lifecycle_fixture(
    capacity: usize,
    refuse_input: bool,
) -> Result<(EngineHandle, audio_thread::CaptureLifecycleDriver), EngineStartError> {
    capture_lifecycle_fixture_at_rate(capacity, refuse_input, 48_000.0)
}

#[cfg(feature = "command-capture-fixture")]
pub fn capture_lifecycle_fixture_at_rate(
    capacity: usize,
    refuse_input: bool,
    sample_rate: f32,
) -> Result<(EngineHandle, audio_thread::CaptureLifecycleDriver), EngineStartError> {
    let (command_tx, commands) = RingBuffer::new(capacity);
    let (retired_tx, retired_rx) = RingBuffer::new(crate::scheduler::RETIREMENT_QUEUE_CAPACITY);
    let (retired_adoption_tx, retired_adoptions) = std::sync::mpsc::channel();
    let (midi_tx, midi_reader) = active_midi_rt_diagnostics_channel();
    let (timeline_tx, timeline_reader) = timeline_rt_diagnostics_channel();
    let (progress_tx, progress_reader) = graph_progress_channel();
    let (position_tx, position_reader) = transport_position_channel();
    let (meter_tx, meter_reader) = meter_channel();
    let scheduler = crate::scheduler::AudioScheduler::with_rt_diagnostics(
        commands,
        retired_tx,
        sample_rate,
        midi_tx,
        timeline_tx,
        progress_tx,
        position_tx,
        meter_tx,
    );
    let capture_clock = capture_clock::CaptureClock::new();
    let parts = audio_thread::capture_lifecycle_driver(
        scheduler,
        retired_rx,
        retired_adoptions,
        refuse_input,
        capture_clock,
        sample_rate,
    )?;
    let (_output_events, output_events) = engine_event_channel();
    let mut engine = engine_handle_fixture(
        command_tx,
        retired_adoption_tx,
        midi_reader,
        timeline_reader,
        progress_reader,
        position_reader,
        meter_reader,
        output_events,
        parts.events,
        parts.refusal,
        audio_thread::new_render_liveness(),
        audio_thread::new_output_stream_fault_slot(),
    )?;
    engine.sample_rate = sample_rate;
    engine.capture_clock = capture_clock;
    engine.audio_thread = parts.handle;
    engine.capture_period = parts.period;
    engine.capture_period_revoked = parts.revoked;
    engine.input_latency_frames = parts.latency;
    engine.retrospective = parts.retrospective;
    let mut driver = parts.driver;
    driver.engine_clock = Some(crate::device::EngineClockObservation {
        domain_id: 1,
        domain_frame: 1000,
        engine_frame: 12,
        engine_epoch: engine.instance_id(),
        valid: true,
    });
    Ok((engine, driver))
}
