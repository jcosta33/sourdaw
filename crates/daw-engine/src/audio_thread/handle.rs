#[cfg(any(test, feature = "command-capture-fixture"))]
use super::capture::spawn_capture_feed_reclaimer;
use super::capture::{
    CaptureCompletionService, CapturePeriod, CapturePeriodObservation, CaptureServiceAdoption,
};
use super::liveness::spawn_render_stall_watch;
use super::stream::{
    answer_project_or_capture, build_audio_stream, OwnedDeviceStreams, StreamWithReclaimerShutdown,
};
use super::{
    new_render_liveness, reclaim_retired, spawn_worker_error, AudioThreadError, AudioWorker,
    OwnerCommand, RenderLiveness, RenderLivenessPolicy, RENDER_LIVENESS_POLICY,
    RETIREMENT_RECLAIMER_POLL_INTERVAL,
};
use crate::capture_clock::CaptureClock;
use crate::device::{
    BufferSizeRange, NegotiatedOutput, OutputDeviceFallbackNotice, PlatformInputBackend,
};
use crate::engine_events::{engine_event_channel, EngineEvent};
use crate::midi::diagnostics::{
    active_midi_rt_diagnostics_channel, ActiveMidiRtDiagnosticsSnapshot,
};
use crate::scheduler::{
    graph_progress_channel, meter_channel, transport_position_channel, GraphCommand,
    GraphProgressSnapshot, MeterSnapshot, RetiredGraphObjects, TransportPositionSnapshot,
    RETIREMENT_QUEUE_CAPACITY,
};
use crate::timeline::{timeline_rt_diagnostics_channel, TimelineRtDiagnosticsSnapshot};
use rtrb::{Consumer, Producer, RingBuffer};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, OnceLock};
use std::thread;
use std::time::Duration;
use triple_buffer::Input;

const AUDIO_STREAM_STARTUP_TIMEOUT: Duration = Duration::from_secs(5);
pub(super) const AUDIO_STREAM_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(100);

pub struct AudioThreadHandle {
    pub(super) owner_tx: Sender<OwnerCommand>,
    /// Held for its drop alone and never sent on: disconnecting it is what
    /// ends the liveness thread, so that thread outlives the owner thread and
    /// answers for a stream the owner thread stopped watching. See
    /// [`spawn_render_stall_watch`].
    pub(super) _watch_stop_tx: Sender<()>,
    pub(super) shutdown_complete_rx: Receiver<()>,
    pub(super) capture_services: OnceLock<CaptureServiceAdoption>,
}

impl AudioThreadHandle {
    pub(crate) fn adopt_capture_completion_service(
        &self,
        service: Box<dyn CaptureCompletionService>,
    ) -> Result<(), AudioThreadError> {
        #[cfg(any(test, feature = "command-capture-fixture"))]
        if self.capture_services.get().is_none() {
            let (_retired_tx, retired_rx) = RingBuffer::new(1);
            let (shutdown, sender) = spawn_capture_feed_reclaimer(retired_rx)?;
            let _ = self.capture_services.set(CaptureServiceAdoption {
                sender,
                detached_shutdown: Some(shutdown),
            });
        }
        self.capture_services
            .get()
            .ok_or(AudioThreadError::CaptureWorkerUnavailable)?
            .sender
            .send(service)
            .map_err(|_| AudioThreadError::CaptureWorkerStopped)
    }

    pub(crate) fn request_project_take(
        &self,
        pending: crate::project_take::PendingProjectTake,
    ) -> Result<(), crate::ProjectTakeError> {
        self.owner_tx
            .send(OwnerCommand::StartProjectTake(pending))
            .map_err(|_| crate::ProjectTakeError::Interrupted)
    }

    pub(crate) fn prepare_capture(&self, period: CapturePeriod) {
        let _ = self.owner_tx.send(OwnerCommand::PrepareCapture(period));
    }

    pub(crate) fn request_capture_close(&self) {
        let _ = self.owner_tx.send(OwnerCommand::CloseCapture);
    }

    /// Ask the owner thread to open the default input device.
    ///
    /// A disconnected send is dropped rather than reported: an owner thread
    /// that is gone is an engine whose liveness already reads not rendering,
    /// and the request has nothing left to open.
    ///
    /// The open runs on the owner thread, so a backend that hangs inside
    /// `open_default_input` blocks this loop: a `Shutdown` queued behind the
    /// request waits until [`AUDIO_STREAM_SHUTDOWN_TIMEOUT`] gives up on it,
    /// exactly as a stranded factory did before. Neither the render callback
    /// nor the liveness verdict is affected — the output stream is already
    /// started and the owner thread is in neither path (see
    /// [`spawn_render_stall_watch`]).
    pub(crate) fn request_capture_open(&self) {
        let _ = self.owner_tx.send(OwnerCommand::OpenCapture);
    }
}

/// A handle that owns no audio stream, for tests that drive an [`crate::EngineHandle`]
/// command ring without a device.
///
/// Both ends of the shutdown exchange are dropped here, so `Drop` finds the
/// channel disconnected on its first send and returns without waiting.
#[cfg(any(test, feature = "command-capture-fixture"))]
pub(crate) fn detached_audio_thread_handle() -> AudioThreadHandle {
    let (owner_tx, _) = mpsc::channel();
    let (watch_stop_tx, _) = mpsc::channel();
    let (_, shutdown_complete_rx) = mpsc::channel();
    AudioThreadHandle {
        owner_tx,
        _watch_stop_tx: watch_stop_tx,
        shutdown_complete_rx,
        capture_services: OnceLock::new(),
    }
}

/// The same handle with its owner channel held open, so a test can observe
/// what a control-side call asked the owner thread to do.
///
/// The completion end is dropped as it is above, so dropping the handle
/// returns without waiting.
#[cfg(test)]
pub(crate) fn observed_audio_thread_handle() -> (AudioThreadHandle, Receiver<OwnerCommand>) {
    let (owner_tx, owner_rx) = mpsc::channel();
    let (watch_stop_tx, _) = mpsc::channel();
    let (_, shutdown_complete_rx) = mpsc::channel();
    (
        AudioThreadHandle {
            owner_tx,
            _watch_stop_tx: watch_stop_tx,
            shutdown_complete_rx,
            capture_services: OnceLock::new(),
        },
        owner_rx,
    )
}

impl Drop for AudioThreadHandle {
    fn drop(&mut self) {
        if self.owner_tx.send(OwnerCommand::Shutdown).is_err() {
            return;
        }

        match self
            .shutdown_complete_rx
            .recv_timeout(AUDIO_STREAM_SHUTDOWN_TIMEOUT)
        {
            Ok(()) | Err(RecvTimeoutError::Disconnected) => {}
            Err(RecvTimeoutError::Timeout) => {
                eprintln!("[Engine] Timed out waiting for audio stream shutdown");
            }
        }
    }
}

pub(super) fn spawn_owned_audio_stream<Stream, Factory, OnCapture>(
    factory: Factory,
    on_capture: OnCapture,
    liveness: RenderLiveness,
) -> Result<AudioThreadHandle, AudioThreadError>
where
    Stream: 'static,
    Factory: FnOnce() -> Result<Stream, AudioThreadError> + Send + 'static,
    OnCapture: FnMut(&mut Stream, OwnerCommand) + Send + 'static,
{
    spawn_owned_audio_stream_with_timeout(
        factory,
        on_capture,
        AUDIO_STREAM_STARTUP_TIMEOUT,
        liveness,
        RENDER_LIVENESS_POLICY,
    )
}

/// `on_capture` runs on the owner thread, against the stream it owns, every
/// time a capture open is requested. It is the only work that loop does:
/// the render counter is watched from a thread of its own
/// ([`spawn_render_stall_watch`]).
pub(super) fn spawn_owned_audio_stream_with_timeout<Stream, Factory, OnCapture>(
    factory: Factory,
    mut on_capture: OnCapture,
    startup_timeout: Duration,
    liveness: RenderLiveness,
    policy: RenderLivenessPolicy,
) -> Result<AudioThreadHandle, AudioThreadError>
where
    Stream: 'static,
    Factory: FnOnce() -> Result<Stream, AudioThreadError> + Send + 'static,
    OnCapture: FnMut(&mut Stream, OwnerCommand) + Send + 'static,
{
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let (owner_tx, owner_rx) = mpsc::channel();
    let (watch_stop_tx, watch_stop_rx) = mpsc::channel();
    let (shutdown_complete_tx, shutdown_complete_rx) = mpsc::channel();
    let _owner_thread = thread::Builder::new()
        .name("sourdaw-audio-owner".to_string())
        .spawn(move || match factory() {
            Ok(mut stream) => {
                // Started here rather than before the factory ran, because a
                // stream that never opened has no callback to stall and no
                // verdict to publish about. The same `Ok` is what makes the
                // capture open reachable solely from a started output. See
                // [`open_pending_capture`].
                match spawn_render_stall_watch(liveness, policy, watch_stop_rx) {
                    Ok(()) => {
                        if ready_tx.send(Ok(())).is_ok() {
                            answer_owner_commands(&owner_rx, &mut on_capture, &mut stream);
                        }
                    }
                    // An engine whose liveness nobody publishes reads as
                    // rendering for as long as it exists, which is worse than
                    // failing to start.
                    Err(error) => {
                        let _ = ready_tx.send(Err(error));
                    }
                }
                drop(stream);
                let _ = shutdown_complete_tx.send(());
            }
            Err(error) => {
                let _ = ready_tx.send(Err(error));
            }
        })
        .map_err(spawn_worker_error(AudioWorker::Owner))?;

    match ready_rx.recv_timeout(startup_timeout) {
        Ok(Ok(())) => Ok(AudioThreadHandle {
            owner_tx,
            _watch_stop_tx: watch_stop_tx,
            shutdown_complete_rx,
            capture_services: OnceLock::new(),
        }),
        Ok(Err(error)) => Err(error),
        Err(RecvTimeoutError::Timeout) => Err(AudioThreadError::StartupTimedOut),
        Err(RecvTimeoutError::Disconnected) => Err(AudioThreadError::OwnerExitedDuringStartup),
    }
}

/// Answer owner commands until a shutdown arrives or the control side goes.
///
/// Idle waits block; an active project take receives bounded drain ticks.
/// Render liveness is published independently by [`spawn_render_stall_watch`].
fn answer_owner_commands<Stream, OnCapture>(
    owner_rx: &Receiver<OwnerCommand>,
    on_capture: &mut OnCapture,
    stream: &mut Stream,
) where
    OnCapture: FnMut(&mut Stream, OwnerCommand),
{
    let mut active: Option<Arc<AtomicBool>> = None;
    let mut queued = None;
    loop {
        if active.as_ref().is_some_and(|v| !v.load(Ordering::Acquire)) {
            active = None;
        }
        let command = if let Some(command) = queued.take() {
            command
        } else if active.as_ref().is_some_and(|v| v.load(Ordering::Acquire)) {
            match owner_rx.recv_timeout(Duration::from_millis(2)) {
                Ok(command) => command,
                Err(RecvTimeoutError::Timeout) => OwnerCommand::ProjectTakeTick,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        } else {
            active = None;
            match owner_rx.recv() {
                Ok(command) => command,
                Err(_) => return,
            }
        };
        if let OwnerCommand::StartProjectTake(ref request) = command {
            if active.is_none() {
                active = Some(Arc::clone(&request.active));
            }
        }
        match command {
            OwnerCommand::Shutdown => return,
            #[cfg(test)]
            OwnerCommand::Barrier(done) => {
                let _ = done.send(());
            }
            // The capture open is the first foreign device code this thread
            // has ever run. `open_requested_capture` already catches a panic
            // from the open itself, so this catch is the backstop for
            // anything else in `on_capture` that unwinds: an uncaught unwind
            // here would drop the stream mid-session and no shutdown would
            // ever be answered, leaving every `AudioThreadHandle::drop` to
            // wait out its timeout — the same hazard `reclaim_retired`
            // guards against on the reclaimer thread.
            command @ (OwnerCommand::OpenCapture
            | OwnerCommand::CloseCapture
            | OwnerCommand::PrepareCapture(_)
            | OwnerCommand::StartProjectTake(_)
            | OwnerCommand::ProjectTakeTick) => {
                if catch_unwind(AssertUnwindSafe(|| on_capture(stream, command))).is_err() {
                    eprintln!("[Engine] Audio capture command panicked");
                }
            }
        }
        if active.as_ref().is_some_and(|v| v.load(Ordering::Acquire)) {
            match owner_rx.try_recv() {
                Ok(OwnerCommand::Shutdown) => return,
                Ok(command) => queued = Some(command),
                Err(mpsc::TryRecvError::Disconnected) => return,
                Err(mpsc::TryRecvError::Empty) => {}
            }
            if catch_unwind(AssertUnwindSafe(|| {
                on_capture(stream, OwnerCommand::ProjectTakeTick)
            }))
            .is_err()
            {
                if let Some(active) = &active {
                    active.store(false, Ordering::Release);
                }
            }
        }
    }
}

/// Spawn the thread that frees everything the audio thread hands back.
///
/// Returns the shutdown sender and an adoption sender: a control-side ring
/// reallocation ([`crate::EngineHandle`] growing the command channel) creates
/// a fresh retirement ring, and its consumer must reach this thread or the
/// swapped-in ring would never drain. A ring whose producer is gone and whose
/// leftovers are drained is dropped here, which keeps the old ring's free off
/// the audio thread.
pub(super) fn spawn_retirement_reclaimer<T: Send + 'static>(
    retired_rx: Consumer<T>,
) -> Result<(Sender<()>, Sender<Consumer<T>>), AudioThreadError> {
    let (shutdown_tx, shutdown_rx) = mpsc::channel();
    let (adopt_tx, adopt_rx) = mpsc::channel::<Consumer<T>>();
    thread::Builder::new()
        .name("sourdaw-plugin-reclaimer".to_string())
        .spawn(move || {
            let mut rings = vec![retired_rx];
            loop {
                while let Ok(adopted) = adopt_rx.try_recv() {
                    rings.push(adopted);
                }
                for ring in &mut rings {
                    while let Ok(retired) = ring.pop() {
                        reclaim_retired(retired);
                    }
                }
                // Abandonment is checked before emptiness: once the producer
                // is gone nothing can push again, so an abandoned-and-empty
                // ring is done for good.
                rings.retain(|ring| !ring.is_abandoned() || ring.slots() > 0);

                match shutdown_rx.recv_timeout(RETIREMENT_RECLAIMER_POLL_INTERVAL) {
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => {
                        while let Ok(adopted) = adopt_rx.try_recv() {
                            rings.push(adopted);
                        }
                        for ring in &mut rings {
                            while let Ok(retired) = ring.pop() {
                                reclaim_retired(retired);
                            }
                        }
                        break;
                    }
                    Err(RecvTimeoutError::Timeout) => {}
                }
            }
        })
        .map_err(spawn_worker_error(AudioWorker::PluginReclaimer))?;

    Ok((shutdown_tx, adopt_tx))
}

/// Spawn the audio thread against a command ring the caller already owns.
///
/// A single attempt, unlike `EngineHandle::new`, and deliberately so: a failed
/// stream build consumes the command consumer along with the callbacks it was
/// moved into, so a second attempt needs a *fresh* consumer, and only a caller
/// holding both ends of the ring can make one. Retrying here against a ring the
/// caller does not hold would hand back a running engine that ignores every
/// command pushed into the caller's producer — a worse outcome than the honest
/// failure. Callers that want the fallback build should use `EngineHandle::new`,
/// which owns both ends and retries with the device default period.
pub fn spawn_audio_thread(
    command_rx: Consumer<GraphCommand>,
) -> Result<AudioThreadHandle, AudioThreadError> {
    let (diagnostics_tx, _diagnostics_reader) = active_midi_rt_diagnostics_channel();
    let (timeline_diagnostics_tx, _timeline_diagnostics_reader) = timeline_rt_diagnostics_channel();
    let (graph_progress_tx, _graph_progress_reader) = graph_progress_channel();
    let (transport_position_tx, _transport_position_reader) = transport_position_channel();
    let (meter_tx, _meter_reader) = meter_channel();
    let (engine_event_tx, _engine_event_rx) = engine_event_channel();
    spawn_audio_thread_with_diagnostics(
        command_rx,
        diagnostics_tx,
        timeline_diagnostics_tx,
        graph_progress_tx,
        transport_position_tx,
        meter_tx,
        engine_event_tx,
        None,
        super::AudioThreadOpenConfig::default(),
    )
    .map(|spawned| spawned.handle)
}

/// What a successful spawn hands back to the control side.
pub(crate) struct SpawnedAudioThread {
    pub handle: AudioThreadHandle,
    pub capture_period_revoked: Arc<AtomicBool>,
    pub capture_clock: CaptureClock,
    /// The rate the stream actually opened at.
    pub sample_rate: f32,
    pub supported_sample_rates: Vec<u32>,
    pub negotiated_buffer_frames: Option<usize>,
    pub supported_buffer_size_range: Option<BufferSizeRange>,
    pub output_device_id: Option<String>,
    pub output_device_name: Option<String>,
    pub output_fallback_notice: Option<OutputDeviceFallbackNotice>,
    /// What the capture side published as its settled latency, or zero when
    /// no input stream was opened.
    pub input_latency_frames: Arc<AtomicUsize>,
    /// The frames the render callback is currently asked for per call. See
    /// [`new_output_buffer_frames_slot`].
    pub output_buffer_frames: Arc<AtomicUsize>,
    /// The backend's raw output-path figure, published only once two
    /// consecutive callbacks agree — never a figure decided once at open.
    /// See [`new_output_path_frames_slot`].
    pub output_path_frames: Arc<AtomicUsize>,
    /// The slot a refused capture open or start stores its kind into. See
    /// [`new_capture_refusal_slot`].
    pub capture_refusal: Arc<AtomicU8>,
    /// Whether the output stream's render callback is still being called,
    /// and the counter it advances. See [`RenderLiveness`].
    pub liveness: RenderLiveness,
    /// The slot the last non-xrun error the output stream reported stores
    /// its kind into — detail beside `liveness.rendering`, not the verdict
    /// itself. See [`new_output_stream_fault_slot`].
    pub output_stream_fault: Arc<AtomicU8>,
    pub retired_adoption_tx: Sender<Consumer<RetiredGraphObjects>>,
    /// Control half of the retrospective ring whose writer sits in the
    /// capture callback. Arms and disarms retention from the control thread.
    pub retrospective: crate::retrospective::RetrospectiveControl,
    pub capture_period: CapturePeriodObservation,
    /// Control-side read ends of the non-shadowed master PCM taps, paired with
    /// the producers `build_audio_stream` hands to `DeviceRenderer`.
    pub master_pcm_left_rx: Consumer<f32>,
    pub master_pcm_right_rx: Consumer<f32>,
}

/// Spawn the audio thread and report the sample rate the stream actually
/// opened at.
///
/// The rate is decided inside the stream build — it is the device's own
/// default configuration, queried on the owner thread — so it travels back
/// through a cell the factory fills before the ready handshake. The caller
/// needs it because every graph command that names a time in seconds has to be
/// converted to frames on *this* clock, and any other rate is a guess.
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_audio_thread_with_diagnostics(
    command_rx: Consumer<GraphCommand>,
    midi_rt_diagnostics_tx: Input<ActiveMidiRtDiagnosticsSnapshot>,
    timeline_rt_diagnostics_tx: Input<TimelineRtDiagnosticsSnapshot>,
    graph_progress_tx: Input<GraphProgressSnapshot>,
    transport_position_tx: Input<TransportPositionSnapshot>,
    meter_tx: Input<MeterSnapshot>,
    engine_event_tx: Producer<EngineEvent>,
    capture_event_tx: Option<Producer<EngineEvent>>,
    device_config: super::AudioThreadOpenConfig,
) -> Result<super::SpawnedAudioThread, AudioThreadError> {
    let capture_clock = CaptureClock::new();
    let (retired_tx, retired_rx) = RingBuffer::new(RETIREMENT_QUEUE_CAPACITY);
    let (reclaimer_shutdown_tx, retired_adoption_tx) = spawn_retirement_reclaimer(retired_rx)?;
    let negotiated_cell: Arc<OnceLock<NegotiatedOutput>> = Arc::new(OnceLock::new());
    let negotiated_slot = Arc::clone(&negotiated_cell);
    let input_latency_frames = new_input_latency_slot();
    let input_latency_slot = Arc::clone(&input_latency_frames);
    let output_buffer_frames = super::new_output_buffer_frames_slot();
    let output_buffer_frames_slot = Arc::clone(&output_buffer_frames);
    let output_path_frames = super::new_output_path_frames_slot();
    let output_path_frames_slot = Arc::clone(&output_path_frames);
    let capture_refusal = new_capture_refusal_slot();
    let capture_refusal_slot = Arc::clone(&capture_refusal);
    let capture_period_revoked = Arc::new(AtomicBool::new(false));
    let capture_period_revoked_slot = Arc::clone(&capture_period_revoked);
    let output_stream_fault = super::new_output_stream_fault_slot();
    let output_stream_fault_slot = Arc::clone(&output_stream_fault);
    let liveness = new_render_liveness();
    let build_liveness = liveness.clone();
    let owner_liveness = liveness.clone();
    let (retrospective_control, retrospective_writer) =
        crate::retrospective::retrospective_capture();

    let capture_period = CapturePeriodObservation::new();
    let initial_period = capture_period.clone();
    let service_adoption = Arc::new(OnceLock::new());
    let build_service_adoption = Arc::clone(&service_adoption);
    let (master_pcm_left_tx, master_pcm_left_rx) = RingBuffer::new(crate::MASTER_PCM_RING_CAPACITY);
    let (master_pcm_right_tx, master_pcm_right_rx) =
        RingBuffer::new(crate::MASTER_PCM_RING_CAPACITY);
    let handle = spawn_owned_audio_stream(
        move || match build_audio_stream(
            command_rx,
            retired_tx,
            midi_rt_diagnostics_tx,
            timeline_rt_diagnostics_tx,
            graph_progress_tx,
            transport_position_tx,
            meter_tx,
            engine_event_tx,
            capture_event_tx,
            device_config,
            &negotiated_slot,
            &input_latency_slot,
            &output_buffer_frames_slot,
            &output_path_frames_slot,
            &capture_refusal_slot,
            &capture_period_revoked_slot,
            &output_stream_fault_slot,
            &build_liveness,
            retrospective_writer,
            capture_clock,
            initial_period,
            &build_service_adoption,
            master_pcm_left_tx,
            master_pcm_right_tx,
        ) {
            Ok(streams) => Ok(StreamWithReclaimerShutdown(
                Some(streams),
                reclaimer_shutdown_tx,
            )),
            Err(error) => {
                let _ = reclaimer_shutdown_tx.send(());
                Err(error)
            }
        },
        |owned: &mut StreamWithReclaimerShutdown<OwnedDeviceStreams>, command| {
            if let Some(streams) = owned.0.as_mut() {
                answer_project_or_capture::<PlatformInputBackend>(
                    &mut streams.project_take,
                    streams.sample_rate,
                    None,
                    &mut streams.capture,
                    &mut streams.pending_capture,
                    command,
                );
            }
        },
        owner_liveness,
    )?;

    let sender = service_adoption
        .get()
        .ok_or(AudioThreadError::StartedWithoutCaptureWorker)?
        .clone();
    let _ = handle.capture_services.set(CaptureServiceAdoption {
        sender,
        detached_shutdown: None,
    });

    // The factory fills the cell before the stream is built, and the ready
    // handshake the spawn waited on happens after the factory returned, so a
    // successful spawn implies a filled cell.
    let negotiated = negotiated_cell
        .get()
        .cloned()
        .ok_or(AudioThreadError::StartedWithoutSampleRate)?;
    Ok(SpawnedAudioThread {
        handle,
        capture_period_revoked,
        capture_clock,
        sample_rate: negotiated.sample_rate,
        supported_sample_rates: negotiated.supported_sample_rates,
        negotiated_buffer_frames: negotiated.granted_buffer_frames,
        supported_buffer_size_range: negotiated.supported_buffer_size_range,
        output_device_id: negotiated.device_id,
        output_device_name: negotiated.device_name,
        output_fallback_notice: negotiated.fallback_notice,
        input_latency_frames,
        output_buffer_frames,
        output_path_frames,
        capture_refusal,
        liveness,
        output_stream_fault,
        retired_adoption_tx,
        retrospective: retrospective_control,
        capture_period,
        master_pcm_left_rx,
        master_pcm_right_rx,
    })
}

/// The slot the capture ring publishes its settled latency into.
///
/// Zero means the ring is not serving: no input stream was opened, or one was
/// and has not filled to its settled depth yet, or a stall dropped it back to
/// filling. The figure cannot be known at open — it depends on the block the
/// device turns out to deliver and the slice the render callback turns out to
/// ask for — so the reader writes it from the audio thread the moment it
/// settles, and retracts it when it stops serving.
pub(crate) fn new_input_latency_slot() -> Arc<AtomicUsize> {
    Arc::new(AtomicUsize::new(0))
}

/// The slot the render callback publishes the frames it is asked for, per
/// call.
///
/// Zero until the first callback: the figure is settled by whatever period
/// the device actually runs, which is not known until the callback is
/// called, and a recovery that resumes the stream on a different period
/// re-settles it from the callback that reflects that change. The control
/// side subtracts this from the backend's whole output-path figure
/// ([`new_output_path_frames_slot`]) to describe what the device adds beyond
/// it.
pub(crate) fn new_output_buffer_frames_slot() -> Arc<AtomicUsize> {
    Arc::new(AtomicUsize::new(0))
}

/// The slot the render callback publishes the backend's whole output-path
/// figure into ([`RenderFn`]): the frames from a callback's invocation to
/// its first sample reaching the device, as the backend reports it.
///
/// Zero until the first callback, and zero means no figure rather than no
/// delay — the same reading rule [`new_input_latency_slot`] documents for the
/// capture side. Published only once two consecutive callbacks agree on the
/// same reading: cpal's `monotonic_output_callback` clamps the playback
/// timestamp this is derived from so it never regresses, so after a reroute
/// to a lower-latency device the figure it reports decays one period per
/// callback rather than switching straight to the new value, and publishing
/// an unsettled reading would surface that decay to a poll. The control side
/// subtracts the buffer figure ([`new_output_buffer_frames_slot`]) from this
/// one to describe what the device adds beyond it.
pub(crate) fn new_output_path_frames_slot() -> Arc<AtomicUsize> {
    Arc::new(AtomicUsize::new(0))
}

/// The slot a refused capture publishes into, in place of the ring a refusal
/// cannot cross.
///
/// Both of `capture_side`'s failure branches run synchronously on the owner
/// thread, after whatever became of the `on_error` callback the open or start
/// attempt was handed — recovered, consumed by a stream that is about to be
/// dropped, or never handed anywhere at all. This slot does not depend on any
/// of that: it is a plain reference threaded in beside `input_latency_slot`,
/// written the same way at the same points.
///
/// Zero means "no refusal" and is never a valid encoding of a kind: a
/// refusal stores `kind.to_slot()`, so the reader — `drain_engine_events`,
/// via [`crate::engine_events::StreamErrorKind::from_slot`] — can tell an
/// unwritten slot from a stored `DeviceNotAvailable` (which is `0 + 1`).
/// `drain_engine_events` swaps this back to zero on every read, so a refusal
/// is reported exactly once, on the first drain after it is stored.
pub(crate) fn new_capture_refusal_slot() -> Arc<AtomicU8> {
    Arc::new(AtomicU8::new(0))
}

/// The slot the last non-xrun error the output stream reported publishes
/// into — detail beside [`RenderLiveness::rendering`], not the verdict on
/// whether the stream is still rendering.
///
/// Zero means "nothing stored" and is never a valid encoding of a kind: a
/// fault stores `kind.to_slot()`, the same encoding [`new_capture_refusal_slot`]
/// uses and [`crate::engine_events::StreamErrorKind::from_slot`] decodes.
/// Unlike the capture refusal slot this one is never swapped back to zero:
/// once the stream has reported a fault, every read keeps seeing it until a
/// newer one replaces it. `stream_error_sink` stores into it with a plain
/// `store`, last-wins, rather than a compare-exchange: WASAPI reports
/// `DeviceNotAvailable` and then `DeviceChanged` on a recovery, and the
/// newest report is the one that describes the stream as it now exists.
pub(crate) fn new_output_stream_fault_slot() -> Arc<AtomicU8> {
    Arc::new(AtomicU8::new(0))
}
