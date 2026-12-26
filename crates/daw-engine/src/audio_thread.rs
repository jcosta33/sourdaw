//! Native OS Audio Thread
//!
//! Owns the thread the stream lives on and the render callback the device
//! seam carries. Which platform API the stream runs through is the device
//! seam's decision (`crate::device`): cpal on macOS and Linux, the
//! IAudioClient3/WASAPI backend on Windows (ADR 0027).

use crate::capture::{capture_ring, CaptureRingReader, CaptureShape};
use crate::capture_clock::CaptureClock;
use crate::device::{
    CaptureFn, DeviceOpenRequest, InputBackend, InputOpenRefusal, InputOpenRequest, OpenInput,
    OpenOutput, OutputBackend, OutputDeviceError, OutputTiming, PlatformInputBackend,
    PlatformInputStream, PlatformOutputBackend, PlatformStream, RenderFn, StreamErrorFn,
};
use crate::engine_events::{engine_event_channel, EngineEvent, StreamErrorKind, StreamSide};
use crate::float_mode::FlushDenormals;
use crate::midi::diagnostics::{
    active_midi_rt_diagnostics_channel, ActiveMidiRtDiagnosticsSnapshot,
};
use crate::plugin_slot::CaptureInputBlock;
use crate::retrospective::RetrospectiveWriter;
use crate::scheduler::{
    graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler,
    GraphCommand, GraphProgressSnapshot, MeterSnapshot, RetiredGraphObjects,
    TransportPositionSnapshot, RETIREMENT_QUEUE_CAPACITY,
};
use crate::timeline::{
    timeline_rt_diagnostics_channel, MonitorInput, TimelineRtDiagnosticsSnapshot,
};
use rtrb::{Consumer, Producer, RingBuffer};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;
use triple_buffer::Input;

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
/// [`StreamErrorKind`] and never builds one of these.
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

/// Why a [`CaptureLifecycleDriver`] call could not drive the fixture.
#[cfg(feature = "command-capture-fixture")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureFixtureError {
    /// The fixture's input stream is not open.
    InputNotOpen,
    /// The requested render is empty or exceeds [`MAX_CALLBACK_FRAMES`].
    FramesOutsideCapacity,
    /// The fixture's output renderer has stopped.
    OutputStopped,
}

#[cfg(feature = "command-capture-fixture")]
impl core::fmt::Display for CaptureFixtureError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(match self {
            Self::InputNotOpen => "Fixture input is not open",
            Self::FramesOutsideCapacity => "Fixture render frames outside callback capacity",
            Self::OutputStopped => "Fixture output stopped",
        })
    }
}

#[cfg(feature = "command-capture-fixture")]
impl std::error::Error for CaptureFixtureError {}
/// The period the engine asks a device for when the device lets it choose.
/// 512 frames is the common professional default (Live, Logic, Reaper all ship
/// a buffer of this order): low enough for playable monitoring latency, high
/// enough that the graph is not woken more often than it can serve.
/// One constant for every backend: the cpal buffer-size negotiation and the
/// Windows shared-period negotiation must not drift apart on this number.
pub(crate) const PREFERRED_BUFFER_FRAMES: u32 = 512;
const AUDIO_STREAM_STARTUP_TIMEOUT: Duration = Duration::from_secs(5);
const AUDIO_STREAM_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(100);
const RETIREMENT_RECLAIMER_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Hands a take's completion service to the capture reclaimer worker.
type CaptureServiceSender = Sender<Box<dyn CaptureCompletionService>>;

/// Completion work for one native take, visited only off the audio callbacks.
/// Implementations retain pending work on contention and must never reenter the
/// engine from `engine_stopped`, which can run while its owner holds its lock.
pub trait CaptureCompletionService: Send {
    fn service(&mut self) -> CaptureServiceProgress;
    fn engine_stopped(&mut self);
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CaptureServiceProgress {
    Pending,
    Complete,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CaptureFirstInput {
    pub position_frames: u64,
    pub frames: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CapturePeriodSnapshot {
    pub opened: bool,
    pub first_served: Option<CaptureFirstInput>,
    pub failure: Option<StreamErrorKind>,
    pub closed: bool,
}

#[derive(Debug)]
struct CapturePeriodState {
    opened: AtomicBool,
    monitored: AtomicBool,
    first_position: AtomicU64,
    first_frames: AtomicUsize,
    owner_failure: AtomicU8,
    runtime_failure: AtomicU8,
    closed: AtomicBool,
}

/// Identity and independently published witnesses for one input open period.
/// Clones preserve identity; a reopened input receives a fresh observation.
#[derive(Clone, Debug)]
pub struct CapturePeriodObservation(Arc<CapturePeriodState>);

impl CapturePeriodObservation {
    pub(crate) fn new() -> Self {
        Self(Arc::new(CapturePeriodState {
            opened: AtomicBool::new(false),
            monitored: AtomicBool::new(false),
            first_position: AtomicU64::new(0),
            first_frames: AtomicUsize::new(0),
            owner_failure: AtomicU8::new(0),
            runtime_failure: AtomicU8::new(0),
            closed: AtomicBool::new(false),
        }))
    }

    pub(crate) fn same_period(&self, expected: &Self) -> bool {
        Arc::ptr_eq(&self.0, &expected.0)
    }

    pub(crate) fn monitor_ready(&self) -> bool {
        self.0.monitored.load(Ordering::Acquire)
    }

    /// Each field has its own producer and publication. This is a bounded
    /// observation, not an atomic transaction over the whole period.
    pub fn snapshot(&self) -> CapturePeriodSnapshot {
        let frames = self.0.first_frames.load(Ordering::Acquire);
        CapturePeriodSnapshot {
            opened: self.0.opened.load(Ordering::Acquire),
            first_served: (frames != 0).then(|| CaptureFirstInput {
                position_frames: self.0.first_position.load(Ordering::Relaxed),
                frames,
            }),
            failure: StreamErrorKind::from_slot(self.0.owner_failure.load(Ordering::Acquire))
                .or_else(|| {
                    StreamErrorKind::from_slot(self.0.runtime_failure.load(Ordering::Acquire))
                }),
            closed: self.0.closed.load(Ordering::Acquire),
        }
    }

    fn opened(&self) {
        self.0.opened.store(true, Ordering::Release);
    }

    fn refused(&self, kind: StreamErrorKind) {
        self.0
            .owner_failure
            .store(kind.to_slot(), Ordering::Release);
    }

    fn runtime_failed(&self, kind: StreamErrorKind) {
        if !matches!(kind, StreamErrorKind::Xrun | StreamErrorKind::DeviceChanged) {
            self.0
                .runtime_failure
                .store(kind.to_slot(), Ordering::Release);
        }
    }

    fn first_served(&self, position_frames: u64, frames: usize) {
        // Only the one renderer writes this period's first-input witness.
        if frames != 0 && self.0.first_frames.load(Ordering::Relaxed) == 0 {
            self.0
                .first_position
                .store(position_frames, Ordering::Relaxed);
            self.0.first_frames.store(frames, Ordering::Release);
        }
    }

    fn closed(&self) {
        self.0.closed.store(true, Ordering::Release);
    }
}

struct CaptureServiceAdoption {
    sender: CaptureServiceSender,
    // Device-backed workers stop with the output callback. A detached fixture
    // has no callback and owns its worker shutdown here instead.
    detached_shutdown: Option<Sender<()>>,
}

impl Drop for CaptureServiceAdoption {
    fn drop(&mut self) {
        if let Some(shutdown) = self.detached_shutdown.take() {
            let _ = shutdown.send(());
        }
    }
}

/// Whether the output stream's render callback is still being called, plus
/// the counter the owner thread watches to decide that.
///
/// This engine used to infer that from the *kind* of the last error the
/// backend reported, but cpal's own docs say `DeviceChanged` is a stream the
/// OS rerouted and kept running — and the WASAPI backend fires it after a
/// successful reopen, with the stream still rendering — so a kind alone
/// cannot say whether callbacks continued. The render callback itself is the
/// only honest witness: [`DeviceRenderer::render`] advances
/// `callbacks_rendered` on every call, and the liveness thread
/// ([`spawn_render_stall_watch`]) is what turns a stalled counter into
/// `rendering: false`.
type RecoveryObserver = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub(crate) struct RenderLiveness {
    /// Advanced by [`DeviceRenderer::render`] on every callback, whatever the
    /// channel count — a zero-channel callback is still a callback.
    pub callbacks_rendered: Arc<AtomicU64>,
    /// Whether the stream is presently believed to be rendering. Starts
    /// `true`: the stream has just been opened, and only the liveness
    /// thread may clear it once a stall is observed.
    pub rendering: Arc<AtomicBool>,
    /// Optional control-side hook invoked on a `false -> true` rendering
    /// transition, outside the mutex.
    on_recovered: Arc<Mutex<Option<RecoveryObserver>>>,
}

impl RenderLiveness {
    pub(crate) fn is_rendering(&self) -> bool {
        self.rendering.load(Ordering::Acquire)
    }

    pub(crate) fn set_rendering(&self, rendering: bool) {
        let was_rendering = self.rendering.swap(rendering, Ordering::AcqRel);
        if !was_rendering && rendering {
            let observer = self
                .on_recovered
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone();
            if let Some(on_recovered) = observer {
                on_recovered();
            }
        }
    }

    /// Store `observer` and return the current rendering verdict.
    ///
    /// Sharing `on_recovered` with [`Self::set_rendering`] orders a concurrent
    /// `false -> true` transition either after this store (invoking
    /// `observer`) or before the `Acquire` load below (returning `true`).
    pub(crate) fn install_recovery_observer(&self, observer: RecoveryObserver) -> bool {
        let mut slot = self
            .on_recovered
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *slot = Some(observer);
        drop(slot);
        self.rendering.load(Ordering::Acquire)
    }

    pub(crate) fn clear_recovery_observer(&self) {
        *self
            .on_recovered
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }
}

/// Build a fresh liveness pair for a stream that is about to start.
pub(crate) fn new_render_liveness() -> RenderLiveness {
    RenderLiveness {
        callbacks_rendered: Arc::new(AtomicU64::new(0)),
        rendering: Arc::new(AtomicBool::new(true)),
        on_recovered: Arc::new(Mutex::new(None)),
    }
}

/// A pure stall detector: has the render counter advanced since the last
/// poll, and if not, for how many consecutive polls running.
///
/// Kept free of `Duration` and atomics so the decision itself — advance
/// clears the idle count, no advance grows it, and the stream is rendering
/// only below the configured threshold — is provable without a thread or a
/// clock.
#[derive(Default)]
pub(crate) struct RenderStallWatch {
    last_seen: u64,
    idle_polls: u32,
}

impl RenderStallWatch {
    /// Observe the current counter reading and report whether the stream
    /// should still be considered rendering.
    pub(crate) fn observe(&mut self, callbacks_rendered: u64, stall_after_polls: u32) -> bool {
        if callbacks_rendered != self.last_seen {
            self.last_seen = callbacks_rendered;
            self.idle_polls = 0;
            return true;
        }

        self.idle_polls = self.idle_polls.saturating_add(1);
        self.idle_polls < stall_after_polls
    }
}

/// How often the liveness thread polls the render counter, and how many
/// consecutive idle polls declare a stall.
pub(crate) struct RenderLivenessPolicy {
    pub poll: Duration,
    pub stall_after_polls: u32,
}

/// A one-second stall window. It assumes no device period the engine ever
/// runs approaches `poll × stall_after_polls`, and both outcomes of
/// negotiation hold that assumption. A negotiated `Fixed` period
/// ([`negotiated_buffer_size`]) is clamped to at most `MAX_CALLBACK_FRAMES` —
/// 4096 frames, about 93 ms at 44.1 kHz — an order of magnitude short of the
/// window. A `Default` period is chosen by the device, and this engine does
/// not bound it — cpal itself imposes no ceiling on an advertised buffer
/// range — so the window is a judgement about the periods real devices run
/// rather than a limit derived from the code: the longest in common use are
/// tens of milliseconds, still well short of a second. WASAPI's own reopen
/// campaign for a device-invalidation recovery (`device::wasapi::backend`)
/// budgets 20 attempts at 250 ms apart — 5 s total — so a recovered
/// invalidation reads as a stall that clears itself once callbacks resume —
/// which is the truth: the stream really did stop rendering for that long.
pub(crate) const RENDER_LIVENESS_POLICY: RenderLivenessPolicy = RenderLivenessPolicy {
    poll: Duration::from_millis(250),
    stall_after_polls: 4,
};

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

pub(crate) struct CapturePeriod {
    pub events: Producer<EngineEvent>,
    pub latency: Arc<AtomicUsize>,
    pub refusal: Arc<AtomicU8>,
    pub retrospective: RetrospectiveWriter,
    pub revoked: Arc<AtomicBool>,
    pub observation: CapturePeriodObservation,
}

pub struct AudioThreadHandle {
    owner_tx: Sender<OwnerCommand>,
    /// Held for its drop alone and never sent on: disconnecting it is what
    /// ends the liveness thread, so that thread outlives the owner thread and
    /// answers for a stream the owner thread stopped watching. See
    /// [`spawn_render_stall_watch`].
    _watch_stop_tx: Sender<()>,
    shutdown_complete_rx: Receiver<()>,
    capture_services: OnceLock<CaptureServiceAdoption>,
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

struct StreamWithReclaimerShutdown<Stream>(Option<Stream>, Sender<()>);

impl<Stream> Drop for StreamWithReclaimerShutdown<Stream> {
    fn drop(&mut self) {
        drop(self.0.take());
        let _ = self.1.send(());
    }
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

fn spawn_owned_audio_stream<Stream, Factory, OnCapture>(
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
fn spawn_owned_audio_stream_with_timeout<Stream, Factory, OnCapture>(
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

/// Spawn the thread that publishes [`RenderLiveness::rendering`].
///
/// Its own thread, and not the owner thread's loop, because the owner thread
/// runs device code: a capture open is itself what can kill the output stream
/// on a Bluetooth headset, and a watchdog that stopped observing for the
/// length of that open — or forever, if the backend hung inside it — would
/// hold `rendering` at the last thing it saw and never abandon a stream that
/// really had stopped. Nothing here touches a device, a stream, or a handler.
///
/// It ends only when `stop_rx`'s sender is dropped, which is the
/// [`AudioThreadHandle`] going. The owner thread exiting deliberately does
/// not end it: a dead owner thread is a dropped stream, and the verdict then
/// owed is `rendering: false` rather than whatever the last poll saw.
fn spawn_render_stall_watch(
    liveness: RenderLiveness,
    policy: RenderLivenessPolicy,
    stop_rx: Receiver<()>,
) -> Result<(), AudioThreadError> {
    thread::Builder::new()
        .name("sourdaw-audio-liveness".to_string())
        .spawn(move || {
            let mut watch = RenderStallWatch::default();
            loop {
                match stop_rx.recv_timeout(policy.poll) {
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => break,
                    Err(RecvTimeoutError::Timeout) => {
                        let rendering = watch.observe(
                            liveness.callbacks_rendered.load(Ordering::Relaxed),
                            policy.stall_after_polls,
                        );
                        liveness.set_rendering(rendering);
                    }
                }
            }
        })
        .map(|_| ())
        .map_err(spawn_worker_error(AudioWorker::Liveness))
}

/// Spawn the thread that frees everything the audio thread hands back.
///
/// Returns the shutdown sender and an adoption sender: a control-side ring
/// reallocation ([`crate::EngineHandle`] growing the command channel) creates
/// a fresh retirement ring, and its consumer must reach this thread or the
/// swapped-in ring would never drain. A ring whose producer is gone and whose
/// leftovers are drained is dropped here, which keeps the old ring's free off
/// the audio thread.
fn spawn_retirement_reclaimer<T: Send + 'static>(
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

/// This worker owns only capture buffers and bounded native take services.
/// Plugin destructors remain on their separate reclaimer, so one cannot stall
/// capture completion. Adoption occurs on the control thread, never on RT.
fn spawn_capture_feed_reclaimer(
    mut retired: Consumer<CaptureFeed>,
) -> Result<(Sender<()>, CaptureServiceSender), AudioThreadError> {
    let (shutdown_tx, shutdown_rx) = mpsc::channel();
    let (adopt_tx, adopt_rx) = mpsc::channel::<Box<dyn CaptureCompletionService>>();
    thread::Builder::new()
        .name("sourdaw-capture-reclaimer".to_string())
        .spawn(move || {
            let mut services: Vec<Box<dyn CaptureCompletionService>> = Vec::new();
            loop {
                services.extend(adopt_rx.try_iter());
                while let Ok(feed) = retired.pop() {
                    reclaim_retired(feed);
                }
                let mut index = 0;
                while index < services.len() {
                    let result = catch_unwind(AssertUnwindSafe(|| services[index].service()));
                    match result {
                        Ok(CaptureServiceProgress::Pending) => index += 1,
                        Ok(CaptureServiceProgress::Complete) => {
                            reclaim_retired(services.swap_remove(index));
                        }
                        Err(_) => {
                            let mut service = services.swap_remove(index);
                            let _ = catch_unwind(AssertUnwindSafe(|| service.engine_stopped()));
                            reclaim_retired(service);
                        }
                    }
                }
                match shutdown_rx.recv_timeout(RETIREMENT_RECLAIMER_POLL_INTERVAL) {
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => {
                        services.extend(adopt_rx.try_iter());
                        for mut service in services {
                            let _ = catch_unwind(AssertUnwindSafe(|| service.engine_stopped()));
                            reclaim_retired(service);
                        }
                        while let Ok(feed) = retired.pop() {
                            reclaim_retired(feed);
                        }
                        break;
                    }
                    Err(RecvTimeoutError::Timeout) => {}
                }
            }
        })
        .map_err(spawn_worker_error(AudioWorker::CaptureReclaimer))?;
    Ok((shutdown_tx, adopt_tx))
}

fn reclaim_retired<T>(retired: T) {
    if catch_unwind(AssertUnwindSafe(|| drop(retired))).is_err() {
        eprintln!("[Engine] Plugin destructor panicked during retirement");
    }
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
        false,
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
    force_default_buffer: bool,
) -> Result<SpawnedAudioThread, AudioThreadError> {
    let capture_clock = CaptureClock::new();
    let (retired_tx, retired_rx) = RingBuffer::new(RETIREMENT_QUEUE_CAPACITY);
    let (reclaimer_shutdown_tx, retired_adoption_tx) = spawn_retirement_reclaimer(retired_rx)?;
    let sample_rate_cell = Arc::new(OnceLock::new());
    let sample_rate_slot = Arc::clone(&sample_rate_cell);
    let input_latency_frames = new_input_latency_slot();
    let input_latency_slot = Arc::clone(&input_latency_frames);
    let output_buffer_frames = new_output_buffer_frames_slot();
    let output_buffer_frames_slot = Arc::clone(&output_buffer_frames);
    let output_path_frames = new_output_path_frames_slot();
    let output_path_frames_slot = Arc::clone(&output_path_frames);
    let capture_refusal = new_capture_refusal_slot();
    let capture_refusal_slot = Arc::clone(&capture_refusal);
    let capture_period_revoked = Arc::new(AtomicBool::new(false));
    let capture_period_revoked_slot = Arc::clone(&capture_period_revoked);
    let output_stream_fault = new_output_stream_fault_slot();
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
            force_default_buffer,
            &sample_rate_slot,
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
    let sample_rate = *sample_rate_cell
        .get()
        .ok_or(AudioThreadError::StartedWithoutSampleRate)?;
    Ok(SpawnedAudioThread {
        handle,
        capture_period_revoked,
        capture_clock,
        sample_rate,
        input_latency_frames,
        output_buffer_frames,
        output_path_frames,
        capture_refusal,
        liveness,
        output_stream_fault,
        retired_adoption_tx,
        retrospective: retrospective_control,
        capture_period,
    })
}

/// Write the engine's internal stereo pair (`left`/`right`, always rendered
/// by `AudioScheduler::process_block`) into a device-interleaved output
/// chunk, adapting to whatever channel count the device actually exposes.
///
/// No shipping DAW refuses to open on a non-stereo device: Reaper lets the
/// output channel range be set to whatever the device exposes, and Logic
/// Pro takes the Core Audio default and routes to any available channel,
/// including a mono target. A mono device downmixes as the average of both
/// channels (the conventional stereo-to-mono fold); a device reporting more
/// than two channels gets the stereo pair on channels 0/1 with the rest
/// left silent, rather than the caller being refused a stream outright.
#[inline]
fn write_interleaved(
    chunk: &mut [f32],
    left: &[f32],
    right: &[f32],
    channels: usize,
    frames: usize,
) {
    if channels == 1 {
        for (i, sample) in chunk.iter_mut().enumerate() {
            if i < frames {
                *sample = (left[i] + right[i]) * 0.5;
            }
        }
        return;
    }

    for (i, frame) in chunk.chunks_exact_mut(channels).enumerate() {
        if i < frames {
            frame[0] = left[i];
            frame[1] = right[i];
            for sample in frame.iter_mut().skip(2) {
                *sample = 0.0;
            }
        }
    }
}

/// Pick the period the engine asks the device for, intervening as rarely as it
/// can get away with.
///
/// Asking for a period is not free and not local. On CoreAudio a `Fixed`
/// request writes `kAudioDevicePropertyBufferFrameSize`, which is device-global:
/// it changes the period for every client of that device, it is the same value
/// the user set in Audio MIDI Setup or another DAW, and nothing here restores it
/// afterwards. A DAW that silently rewrites a user-facing device preference has
/// to be paying for it.
///
/// What it buys is bounded. A period above `MAX_CALLBACK_FRAMES` does not
/// overrun anything: the callback chunks its fixed scratch and renders the
/// period in as many chunks as it takes.
///
/// So the engine intervenes on exactly one shape of device: one whose advertised
/// range reaches above the callback's limit *and* can be asked for something at
/// or below it. A device that cannot exceed the limit keeps its preference
/// untouched; a device whose whole range sits above the limit cannot be helped
/// and keeps it too.
#[cfg(any(not(windows), test))]
pub(crate) fn negotiated_buffer_size(supported: &cpal::SupportedBufferSize) -> cpal::BufferSize {
    let cpal::SupportedBufferSize::Range { min, max } = *supported else {
        return cpal::BufferSize::Default;
    };

    let limit = MAX_CALLBACK_FRAMES as cpal::FrameCount;
    if max <= limit || min > limit {
        return cpal::BufferSize::Default;
    }

    cpal::BufferSize::Fixed(PREFERRED_BUFFER_FRAMES.clamp(min.max(1), limit))
}

/// The period actually requested for a given stream build.
///
/// `force_default` is the retry path's lever: a `Fixed` request reaches backend
/// code a `Default` request never runs, so a build can fail for the negotiated
/// period alone. `EngineHandle::new` then rebuilds with this set, trading the
/// negotiation for an engine that starts.
#[cfg(any(not(windows), test))]
pub(crate) fn effective_buffer_size(
    supported: &cpal::SupportedBufferSize,
    force_default: bool,
) -> cpal::BufferSize {
    if force_default {
        return cpal::BufferSize::Default;
    }

    negotiated_buffer_size(supported)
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

/// The capture ring's reader plus every buffer the render callback needs to
/// turn a device's interleaved block into the engine's stereo pair.
///
/// It exists as one value because it travels as one: the reader has to reach
/// a renderer the output stream already owns, and a lock is not open to the
/// callback, so the whole feed crosses ownership slots in a triple buffer. Every
/// buffer here is allocated where the feed is built — on the thread that opens
/// the stream — because the callback that uses them may allocate nothing.
pub(crate) struct CaptureFeed {
    reader: CaptureRingReader,
    monitor_reader: Option<CaptureRingReader>,
    /// One render chunk of the device's own interleaved layout.
    interleaved: Box<[f32]>,
    left: Box<[f32; MAX_CALLBACK_FRAMES]>,
    right: Box<[f32; MAX_CALLBACK_FRAMES]>,
    /// The input device's channel count, which is not the output device's.
    channels: usize,
    active: Option<Arc<AtomicBool>>,
    /// Independent of owner readiness: a delayed open cannot undo revocation.
    revoked: Option<Arc<AtomicBool>>,
    period: Option<CapturePeriodObservation>,
    #[cfg(test)]
    publication_gate: Option<FeedPublicationGate>,
    #[cfg(test)]
    drop_notice: Option<CaptureFeedDropNotice>,
}

#[cfg(test)]
struct FeedPublicationGate {
    reached: Sender<()>,
    proceed: Receiver<()>,
}

#[cfg(test)]
struct CaptureFeedDropNotice(Sender<thread::ThreadId>);

#[cfg(test)]
impl Drop for CaptureFeedDropNotice {
    fn drop(&mut self) {
        let _ = self.0.send(thread::current().id());
    }
}

impl CaptureFeed {
    fn new(reader: CaptureRingReader, channels: usize) -> Self {
        // Stood up the way `CaptureShape` stands its own lanes up, so a
        // defensive zero cannot reach the deinterleave as a division by zero.
        let channels = channels.max(1);
        Self {
            reader,
            monitor_reader: None,
            interleaved: vec![0.0f32; MAX_CALLBACK_FRAMES * channels].into_boxed_slice(),
            left: Box::new([0.0f32; MAX_CALLBACK_FRAMES]),
            right: Box::new([0.0f32; MAX_CALLBACK_FRAMES]),
            channels,
            active: None,
            revoked: None,
            period: None,
            #[cfg(test)]
            publication_gate: None,
            #[cfg(test)]
            drop_notice: None,
        }
    }

    /// Serve `frames` of captured audio into the deinterleaved pair, or leave
    /// both silent and report that this chunk has none.
    ///
    /// A mono device duplicates its one channel into both sides — the
    /// conventional treatment of a mono source on a stereo recorder, and what
    /// keeps a single-input interface from recording a take that only exists
    /// on the left. A device carrying more than two channels contributes its
    /// first two: the engine opens the default input, and its stereo front is
    /// what a record feed means.
    #[inline]
    fn serve(&mut self, frames: usize) -> bool {
        if !self
            .reader
            .read_into(&mut self.interleaved[..frames * self.channels])
        {
            self.left[..frames].fill(0.0);
            self.right[..frames].fill(0.0);
            return false;
        }
        self.deinterleave(frames);
        true
    }

    fn serve_monitor(&mut self, frames: usize) -> bool {
        let Some(reader) = &mut self.monitor_reader else {
            return false;
        };
        if !reader.read_monitor_into(&mut self.interleaved[..frames * self.channels]) {
            return false;
        }
        self.deinterleave(frames);
        if let Some(period) = &self.period {
            period.0.monitored.store(true, Ordering::Release);
        }
        true
    }

    fn deinterleave(&mut self, frames: usize) {
        for (index, frame) in self.interleaved[..frames * self.channels]
            .chunks_exact(self.channels)
            .enumerate()
        {
            self.left[index] = frame[0];
            self.right[index] = if self.channels == 1 {
                frame[0]
            } else {
                frame[1]
            };
        }
    }
}

/// The render callback's state and body, as a value the device seam wraps.
///
/// Named rather than written inline as a closure because it is the only place
/// the engine's audio becomes the device's — the monitor gate included — and a
/// boundary that exists in exactly one place has to be drivable without a
/// device to be provable at all. The callback the backend carries is
/// [`Self::render`] and nothing else, so a test driving this drives the
/// production path: same command drain, same timeline render, same device
/// write.
///
/// Runs on the audio thread: no heap allocation, no locks, no IPC — scratch is
/// fixed-size and owned here, and every channel it publishes into is
/// wait-free.
pub(crate) struct DeviceRenderer {
    scheduler: AudioScheduler,
    capture_clock: CaptureClock,
    sample_rate: f64,
    left_scratch: Box<[f32; MAX_CALLBACK_FRAMES]>,
    right_scratch: Box<[f32; MAX_CALLBACK_FRAMES]>,
    /// The ownership handoff the capture side publishes its latest feed through. The
    /// renderer is already inside the output stream by then, so this is the
    /// only route to it that takes no lock.
    capture_rx: CaptureFeedReceiver,
    capture_feed: Option<CaptureFeed>,
    retired_capture_tx: Option<Producer<CaptureFeed>>,
    /// Capture frames this renderer has delivered, counted whether or not the
    /// ring served them. It is the monotonic timeline a consumer places a
    /// block on, and it belongs to the renderer because nothing else sees
    /// every chunk.
    capture_position_frames: u64,
    /// Advanced on every call to [`Self::render`]. The liveness thread polls
    /// this to decide [`RenderLiveness::rendering`] — see that type's doc for
    /// why the callback itself, not the error kind, is what has to answer
    /// whether the stream is still calling back.
    callbacks_rendered: Arc<AtomicU64>,
    /// The slot [`Self::render`] publishes this callback's frame count into.
    /// See [`new_output_buffer_frames_slot`].
    output_buffer_frames: Arc<AtomicUsize>,
    /// The slot [`Self::render`] publishes the backend's whole output-path
    /// figure into, once two consecutive callbacks agree. See
    /// [`new_output_path_frames_slot`].
    output_path_frames: Arc<AtomicUsize>,
    /// The output-path figure the previous callback reported, kept to detect
    /// two consecutive callbacks agreeing before `output_path_frames` above
    /// is published. Never published itself: a UI poll reads the atomic
    /// slot, never this.
    last_output_path_frames: usize,
}

impl DeviceRenderer {
    pub(crate) fn new(
        scheduler: AudioScheduler,
        capture_rx: CaptureFeedReceiver,
        callbacks_rendered: Arc<AtomicU64>,
        output_buffer_frames: Arc<AtomicUsize>,
        output_path_frames: Arc<AtomicUsize>,
        capture_clock: CaptureClock,
        sample_rate: f32,
    ) -> Self {
        Self {
            scheduler,
            capture_clock,
            sample_rate: f64::from(sample_rate),
            left_scratch: Box::new([0.0f32; MAX_CALLBACK_FRAMES]),
            right_scratch: Box::new([0.0f32; MAX_CALLBACK_FRAMES]),
            capture_rx,
            capture_feed: None,
            retired_capture_tx: None,
            capture_position_frames: 0,
            callbacks_rendered,
            output_buffer_frames,
            output_path_frames,
            last_output_path_frames: 0,
        }
    }

    /// Replace a feed only after reserving room to retire its boxed buffers.
    /// If the reclaimer is behind, leave both feeds in their existing owners.
    #[inline]
    fn adopt_capture_feed(&mut self) {
        if !self.capture_rx.updated() {
            return;
        }
        if self.capture_feed.is_some() {
            let Some(retired) = self.retired_capture_tx.as_mut() else {
                return;
            };
            if retired.slots() == 0 {
                return;
            }
            if let Some(old) = self.capture_feed.take() {
                if let Err(rtrb::PushError::Full(old)) = retired.push(old) {
                    self.capture_feed = Some(old);
                    return;
                }
            }
        }
        if let Some(feed) = take_capture_feed(&mut self.capture_rx) {
            self.capture_feed = Some(feed);
        }
    }

    /// Deliver one chunk of captured input to the scheduler's input bus.
    ///
    /// Without a feed nothing is delivered at all. An engine with no input
    /// device has no take to gap, and delivering silence would tell a recorder
    /// the microphone dropped out.
    #[inline]
    fn deliver_capture(&mut self, frames: usize) -> bool {
        let Some(feed) = self.capture_feed.as_mut() else {
            return false;
        };

        if feed
            .active
            .as_ref()
            .is_some_and(|active| !active.load(Ordering::Acquire))
            || feed
                .revoked
                .as_ref()
                .is_some_and(|revoked| revoked.load(Ordering::Acquire))
        {
            return false;
        }
        let served = feed.serve(frames);
        let position_frames = self.capture_position_frames;
        self.capture_position_frames = position_frames.wrapping_add(frames as u64);
        if served {
            if let Some(period) = &feed.period {
                period.first_served(position_frames, frames);
            }
        }
        self.scheduler.deliver_capture(CaptureInputBlock {
            left: &feed.left[..frames],
            right: &feed.right[..frames],
            frames,
            served,
            latency_frames: feed.reader.latency_frames(),
            position_frames,
        });
        feed.serve_monitor(frames)
    }

    /// Fill one device buffer: interleaved f32, a whole number of frames.
    ///
    /// `channels` arrives per call because a Windows device-invalidation
    /// recovery may resume this same callback on an endpoint with a different
    /// channel layout; the cpal backends pass a constant. `output_path_frames`
    /// is the backend's own figure for this callback — see [`RenderFn`] — and
    /// is never decided once: a default-output reroute cpal refreshes mid
    /// stream lands on the very next callback that carries it.
    #[cfg(any(test, feature = "command-capture-fixture"))]
    fn render(&mut self, data: &mut [f32], channels: usize, output_path_frames: usize) {
        self.render_with_timing(
            data,
            channels,
            OutputTiming {
                output_path_frames,
                presentation_end: None,
            },
        );
    }

    pub(crate) fn render_with_timing(
        &mut self,
        data: &mut [f32],
        channels: usize,
        timing: OutputTiming,
    ) {
        // Held for the whole callback: every device the graph reaches runs
        // with denormals flushed, and the thread gets its own mode back after.
        let _flush_denormals = FlushDenormals::engage();
        let output_path_frames = timing.output_path_frames;
        // One lock-free atomic increment, no allocation, no lock: this is the
        // one witness the liveness thread trusts to say the stream is still
        // calling back. Counted before the channel guard below — a
        // zero-channel callback is still a callback.
        self.callbacks_rendered.fetch_add(1, Ordering::Relaxed);

        if channels == 0 {
            return;
        }

        // 1. Process pending commands lock-free
        self.scheduler.update_graph();
        self.adopt_capture_feed();

        // The monitor gate, read once for this callback after the drain that
        // can set it, so a session's shadow lands on the same block boundary
        // as the topology it travelled with. A plain field read on a scheduler
        // this callback already owns: no atomic, no lock, no allocation.
        let shadowed = self.scheduler.monitor_shadowed();

        // The whole period this callback covers, taken before the chunk loop
        // splits it: the meter's hold window is measured in frames the device
        // consumed, not in the chunks the loop happened to render them in.
        let callback_frames = data.len() / channels;

        // Published only on change: one `load` every callback, and a `store`
        // only on the callback that actually moves the reading — a period
        // negotiation or a device-invalidation recovery, never every block.
        if self.output_buffer_frames.load(Ordering::Relaxed) != callback_frames {
            self.output_buffer_frames
                .store(callback_frames, Ordering::Relaxed);
        }

        // The backend's whole output-path figure, published only once two
        // consecutive callbacks agree on the same reading. cpal's
        // `monotonic_output_callback` clamps the playback timestamp this is
        // derived from so it never regresses, so after a reroute to a
        // lower-latency device the figure decays one period per callback
        // rather than switching straight to the new value — publishing an
        // unsettled reading would surface that decay to a poll. The control
        // side subtracts the buffer figure to describe what the device adds
        // beyond it.
        let settled = output_path_frames == self.last_output_path_frames;
        self.last_output_path_frames = output_path_frames;
        if settled && self.output_path_frames.load(Ordering::Relaxed) != output_path_frames {
            self.output_path_frames
                .store(output_path_frames, Ordering::Relaxed);
        }

        // What the device is actually handed this callback. A shadowed block
        // writes zeros and so contributes nothing, which is what keeps the
        // meter a statement about the output rather than about the render.
        let mut callback_peak = 0.0f32;

        // 2. Process the native effects chain (for standalone native rendering).
        // Scratch is fixed-size and owned here, so no heap allocation occurs
        // per buffer.
        for chunk in data.chunks_mut(MAX_CALLBACK_FRAMES * channels) {
            let frames = chunk.len() / channels;

            // Captured input is delivered per chunk, ahead of the block that
            // chunk renders, so a consumer's input and the graph's output
            // advance on the same boundaries. It runs whether or not the
            // monitor is shadowed: a shadowed session still records.
            let served = self.deliver_capture(frames);
            let monitor = self
                .capture_feed
                .as_ref()
                .filter(|_| served)
                .map(|feed| MonitorInput {
                    left: &feed.left[..frames],
                    right: &feed.right[..frames],
                });

            let left = &mut self.left_scratch[..frames];
            let right = &mut self.right_scratch[..frames];
            left.fill(0.0);
            right.fill(0.0);

            // The timeline renders here, into scratch the
            // callback owns: clips, track device chains, sends,
            // buses and the master sum, then the master insert
            // chain and the master fader. An engine with no
            // tracks renders silence, exactly as before the
            // timeline existed. process_block always renders a
            // stereo pair regardless of the device's channel
            // layout.
            //
            // It runs whether or not the monitor is shadowed: the gate
            // silences the output, never the clock, so the playhead advances
            // and a loop seam closes on its own sample either way.
            self.scheduler
                .process_block_with_monitor(left, right, frames, monitor);

            if shadowed {
                // True zeros rather than a small gain, so "silent" is a thing
                // a leak test can assert exactly and no residue can hide
                // under a threshold.
                chunk.fill(0.0);
                continue;
            }

            // Adapt the rendered stereo pair to the device's actual
            // channel count.
            write_interleaved(chunk, left, right, channels, frames);

            // Meter the buffer the device was actually handed, not the
            // stereo scratch that fed it: a mono device folds left/right
            // into one channel before this point, and a channel count
            // above two leaves the extra channels zero-filled, which folds
            // in harmlessly.
            callback_peak = callback_peak.max(block_peak(&chunk[..frames * channels]));
        }

        self.scheduler.publish_midi_rt_diagnostics();
        self.scheduler.publish_timeline_rt_diagnostics();
        // Published last, after every block of this callback:
        // the snapshot's happens-before (GraphProgressSnapshot)
        // holds because everything it vouches for has already
        // been drained, rendered and popped above.
        self.scheduler.publish_graph_progress();
        // The cursor's channel, published on the same edge and for the same
        // reason: one write per callback, after every block of it, so a reader
        // between callbacks sees a position the engine actually reached.
        self.scheduler.publish_transport_position(
            timing.presentation_end.and_then(|presentation| {
                self.capture_clock.snapshot(presentation, self.sample_rate)
            }),
        );
        // The meter's channel, on the same edge and for the same reason. It
        // carries the whole callback's frame count because the hold window is
        // measured in frames the device consumed, not in blocks this loop
        // happened to split them into.
        self.scheduler
            .publish_meters(callback_peak, callback_frames as u64);
    }
}

/// The loudest sample the interleaved buffer the device was just handed
/// holds, whatever its channel layout.
///
/// Runs inside the audio deadline: one pass over the slice the callback just
/// wrote and that is still in cache, no allocation and no branch on data.
#[inline]
fn block_peak(written: &[f32]) -> f32 {
    written
        .iter()
        .fold(0.0f32, |peak, sample| peak.max(sample.abs()))
}

type CaptureFeedSender = triple_buffer::Input<Option<CaptureFeed>>;
type CaptureFeedReceiver = triple_buffer::Output<Option<CaptureFeed>>;

fn capture_feed_channel() -> (CaptureFeedSender, CaptureFeedReceiver) {
    triple_buffer::TripleBuffer::<Option<CaptureFeed>>::default().split()
}

fn take_capture_feed(receiver: &mut CaptureFeedReceiver) -> Option<CaptureFeed> {
    receiver.update();
    receiver.output_buffer_mut().take()
}

/// Open the capture side and build the ring it feeds.
///
/// Generic over the backend for the reason the output seam is: the decisions
/// here — which bounds the ring takes, which refusals are named, what the
/// published latency is — have to be provable without a device attached.
///
/// Both figures the ring is built with are ceilings, and deliberately so. The
/// negotiated period is the largest block the device said it may hand back,
/// not the one it runs; the read ceiling is the largest callback the engine
/// accepts anywhere, because the period the render callback is handed belongs
/// to the output device and is not known here. The ring settles on the
/// cadence it observes at runtime, so a ceiling far above the running rate
/// costs capacity and nothing else — no depth, no latency, no shed quantum.
fn attach_capture<B: InputBackend>(
    engine_sample_rate: f32,
    on_error: StreamErrorFn,
    input_latency_slot: Arc<AtomicUsize>,
    mut retrospective: RetrospectiveWriter,
) -> Result<(<B::Open as OpenInput>::Stream, CaptureFeed), InputOpenRefusal> {
    // There is one refusal route and it is not the ring: `on_error` is
    // `FnMut`, so once it is handed to `open.start` below it may already be
    // consumed by the backend it was handed to — a stream that failed to
    // build or play drops it along with everything else the failed attempt
    // owned, with no way to call it back. An open refusal here holds the
    // callback un-consumed, and a start refusal never does, so calling
    // `on_error` from exactly one of those two places would report one
    // refusal shape and silently drop the other. Every refusal instead
    // crosses through `capture_side`'s capture-refusal slot, which needs no
    // callback at all: see its doc.
    let request = InputOpenRequest { engine_sample_rate };
    let open = crate::device::PreparedInput::new(B::open_default_input(request)?, request)?;
    let negotiated = open.negotiated();
    let shape = CaptureShape {
        input_block_ceiling: negotiated.period_frames,
        output_read_ceiling: MAX_CALLBACK_FRAMES,
        channels: negotiated.channels,
    };
    let (mut writer, reader) = capture_ring(shape, input_latency_slot);
    let (mut monitor, monitor_reader) = capture_ring(shape, Arc::new(AtomicUsize::new(0)));

    // The capture thread's whole job: copy the device's block into the device
    // FIFO and, when retrospective retention is armed, into that ring too.
    // No allocation, no lock, no logging.
    let capture: CaptureFn = Box::new(move |data: &[f32], channels: usize, _source| {
        writer.write_block(data, channels);
        monitor.write_monitor_block(data, channels);
        retrospective.write_block(data, channels);
    });

    // Built here, on the thread that opens the stream, because the render
    // callback that deinterleaves through it may not allocate.
    let mut feed = CaptureFeed::new(reader, negotiated.channels);
    feed.monitor_reader = Some(monitor_reader);

    open.start(capture, on_error).map(|stream| (stream, feed))
}

/// Accept a capture attempt and never fail the engine over it.
///
/// Capture is additive. An engine that refuses to start because the machine
/// has no input device — or because its input device runs at another rate —
/// leaves the musician with no playback either, which is strictly worse than
/// starting without a record feed. So a refusal is named on the way past, the
/// latency slot is left at zero (how the layer above reads "no capture"), and
/// the kind is stored into `capture_refusal_slot` as `kind.to_slot()` — the
/// encoding [`crate::engine_events::StreamErrorKind::from_slot`] decodes.
/// This runs synchronously on the owner thread in both of this function's
/// `Err` branches, which is what lets it report a refusal `attach_capture`
/// cannot: see its doc. [`crate::EngineHandle::drain_engine_events`] is what
/// turns a stored kind into the one `EngineEvent::StreamError` a host
/// observes — never here, and never more than once per refusal.
///
/// Backend start is published before the feed handoff. What the ring costs
/// depends on the block the device turns out to deliver and the slice the
/// render callback turns out to ask for, neither of which is known until
/// audio is flowing, so the reader publishes the figure itself once it
/// settles.
///
/// The feed handoff coalesces completed periods on owner-private storage;
/// it cannot refuse a device open because the renderer has not run yet.
fn capture_side<Stream>(
    attempt: Result<(Stream, CaptureFeed), InputOpenRefusal>,
    feed_tx: &mut CaptureFeedSender,
    input_latency_slot: &AtomicUsize,
    capture_refusal_slot: &AtomicU8,
) -> Option<Stream> {
    #[allow(unused_mut)]
    let (stream, mut feed) = match attempt {
        Ok(attached) => attached,
        Err(refusal) => {
            // The owner thread, not the audio thread: reporting costs a
            // stderr lock here and would be forbidden inside the callback.
            eprintln!("[Engine] Audio capture unavailable: {refusal:?}");
            input_latency_slot.store(0, Ordering::Relaxed);
            capture_refusal_slot.store(refusal.stream_error_kind().to_slot(), Ordering::Relaxed);
            return None;
        }
    };

    if let Some(period) = &feed.period {
        period.opened();
    }
    #[cfg(test)]
    if let Some(gate) = feed.publication_gate.take() {
        let _ = gate.reached.send(());
        let _ = gate.proceed.recv();
    }
    // Publishing replaces only an owner-private slot. Multiple completed
    // periods before a render coalesce to the latest feed; superseded boxed
    // buffers are freed by this owner, never by the render callback.
    feed_tx.write(Some(feed));

    Some(stream)
}

/// Everything an input open still needs once the output stream is running.
///
/// It is built while the output stream is, because these are the ends that
/// have nowhere else to live: the feed producer's consumer goes into the
/// renderer the output stream owns, and the event producer is this side's
/// half of an SPSC ring the two backends cannot share. The open itself waits
/// for a consumer to ask for it.
struct PendingCapture {
    capture_event_tx: Option<Producer<EngineEvent>>,
    sample_rate: f32,
    feed_tx: CaptureFeedSender,
    input_latency_slot: Arc<AtomicUsize>,
    capture_refusal_slot: Arc<AtomicU8>,
    output_stream_fault_slot: Arc<AtomicU8>,
    retrospective: Option<RetrospectiveWriter>,
    active: Arc<AtomicBool>,
    revoked: Arc<AtomicBool>,
    observation: CapturePeriodObservation,
    #[cfg(test)]
    publication_gate: Option<FeedPublicationGate>,
}

/// Open the capture side of an engine whose output stream is already running.
///
/// The order is load-bearing rather than incidental. An output that cannot
/// start is the engine failing, and opening an input device on the way to
/// that failure asks the OS — and on macOS the musician — for microphone
/// access a session that is about to die will never use. Nothing here has to
/// be trusted to keep that order: this runs only from the owner thread's
/// command loop, and that loop exists only once the stream factory returned
/// `Ok`, so an engine that never started has no thread to ask.
///
/// Capture is attempted at all only when the caller asked for it by handing
/// over an event ring of its own — a caller that handed none leaves no
/// [`PendingCapture`] to open.
fn open_pending_capture<B: InputBackend>(
    pending: &mut PendingCapture,
) -> Option<<B::Open as OpenInput>::Stream> {
    let events = pending.capture_event_tx.take()?;
    let retrospective = pending.retrospective.take()?;
    let period = pending.observation.clone();
    let mut report_error = stream_error_sink(
        StreamSide::Input,
        events,
        Arc::clone(&pending.output_stream_fault_slot),
    );
    let attempt = attach_capture::<B>(
        pending.sample_rate,
        Box::new(move |kind| {
            period.runtime_failed(kind);
            report_error(kind);
        }),
        Arc::clone(&pending.input_latency_slot),
        retrospective,
    )
    .map(|(stream, mut feed)| {
        feed.active = Some(Arc::clone(&pending.active));
        feed.revoked = Some(Arc::clone(&pending.revoked));
        feed.period = Some(pending.observation.clone());
        #[cfg(test)]
        {
            feed.publication_gate = pending.publication_gate.take();
        }
        (stream, feed)
    });
    if let Err(refusal) = &attempt {
        pending.observation.refused(refusal.stream_error_kind());
    }
    capture_side(
        attempt,
        &mut pending.feed_tx,
        &pending.input_latency_slot,
        &pending.capture_refusal_slot,
    )
}

/// Consume the period's attempt before entering foreign device code. Refusal
/// and panic do not retry until a later accepted period supplies fresh ends.
fn open_requested_capture<B: InputBackend>(
    capture: &mut Option<<B::Open as OpenInput>::Stream>,
    pending: &mut Option<PendingCapture>,
) {
    let Some(request) = pending.as_mut() else {
        return;
    };
    if request.capture_event_tx.is_none() {
        return;
    }
    request.active.store(true, Ordering::Release);
    match catch_unwind(AssertUnwindSafe(|| open_pending_capture::<B>(request))) {
        Ok(stream) => *capture = stream,
        Err(_) => {
            request
                .observation
                .refused(StreamErrorKind::BackendSpecific);
            request.capture_refusal_slot.store(
                StreamErrorKind::BackendSpecific.to_slot(),
                Ordering::Relaxed,
            );
            *capture = None;
        }
    }
}

fn answer_project_or_capture<B: InputBackend>(
    take: &mut Option<crate::project_take::ProjectTakeController<<B::Open as OpenInput>::Stream>>,
    sample_rate: f32,
    capture: &mut Option<<B::Open as OpenInput>::Stream>,
    pending_capture: &mut Option<PendingCapture>,
    command: OwnerCommand,
) {
    match command {
        OwnerCommand::StartProjectTake(pending) => {
            if take.is_some() {
                pending.active.store(false, Ordering::Release);
                let _ = pending.result.send(Err(crate::ProjectTakeError::Busy));
            } else {
                let active = Arc::clone(&pending.active);
                let reply = pending.result.clone();
                match catch_unwind(AssertUnwindSafe(|| {
                    crate::project_take::ProjectTakeController::start_from_request::<B>(
                        pending,
                        sample_rate,
                    )
                })) {
                    Ok(controller) => *take = controller,
                    Err(_) => {
                        active.store(false, Ordering::Release);
                        let _ = reply.send(Err(crate::ProjectTakeError::InputFailed));
                    }
                }
            }
        }
        OwnerCommand::ProjectTakeTick => {
            if let Some(controller) = take.take() {
                let (active, reply) = controller.panic_receipt();
                match catch_unwind(AssertUnwindSafe(|| controller.poll())) {
                    Ok(controller) => *take = controller,
                    Err(_) => {
                        active.store(false, Ordering::Release);
                        let _ = reply.send(Err(crate::ProjectTakeError::InputFailed));
                    }
                }
            }
        }
        other => answer_capture_command::<B>(capture, pending_capture, other),
    }
}

fn answer_capture_command<B: InputBackend>(
    capture: &mut Option<<B::Open as OpenInput>::Stream>,
    pending: &mut Option<PendingCapture>,
    command: OwnerCommand,
) {
    match command {
        OwnerCommand::OpenCapture => open_requested_capture::<B>(capture, pending),
        OwnerCommand::CloseCapture => {
            drop(capture.take());
            if let Some(request) = pending.as_mut() {
                request.active.store(false, Ordering::Release);
                request.observation.closed();
                request.input_latency_slot.store(0, Ordering::Relaxed);
            }
        }
        OwnerCommand::PrepareCapture(period) => {
            if let Some(request) = pending.as_mut() {
                request.capture_event_tx = Some(period.events);
                request.input_latency_slot = period.latency;
                request.capture_refusal_slot = period.refusal;
                request.retrospective = Some(period.retrospective);
                request.active = Arc::new(AtomicBool::new(false));
                request.revoked = period.revoked;
                request.observation = period.observation;
            }
        }
        _ => {}
    }
}

/// The wait-free error sink a backend's error callback is handed.
///
/// The backend may call it from the real-time thread — ALSA reports from its
/// xrun path and WASAPI from inside the output run loop — so it does the one
/// wait-free thing open to it and nothing else: push a fixed-size `Copy`
/// event into a preallocated ring. No formatting, no stderr lock, no
/// allocation, no wait; a full ring drops the report rather than stalling the
/// audio side. Reporting the error is the drain side's job
/// (`drain_engine_events`).
///
/// The side is bound here, where the stream it belongs to is known, because
/// nothing downstream can recover it: the event is drained long after the
/// callback that pushed it.
///
/// `output_stream_fault_slot` is threaded into both sides' sink rather than
/// only the output's, because `build_audio_stream` builds this closure from
/// one function for both streams. The input side is simply never the one
/// that writes it below — a lost capture stream costs the take being
/// recorded, not the engine's ability to render, so it stays on the ring
/// like any other input-side event. Giving the input sink a clone it never
/// writes is simpler than splitting this function in two for one `if`.
///
/// This slot is detail beside [`RenderLiveness::rendering`], not the verdict
/// on whether the stream renders: an xrun never lands here (it is a report
/// from a stream that keeps running), and every other kind overwrites
/// whatever the slot held, last-wins, with a plain `store`. WASAPI reports
/// `DeviceNotAvailable` and then `DeviceChanged` on a recovery, and the
/// newest report is the one that still describes the stream.
fn stream_error_sink(
    side: StreamSide,
    mut engine_event_tx: Producer<EngineEvent>,
    output_stream_fault_slot: Arc<AtomicU8>,
) -> StreamErrorFn {
    Box::new(move |kind: StreamErrorKind| {
        let _ = engine_event_tx.push(EngineEvent::StreamError { side, kind });

        if side == StreamSide::Output && kind != StreamErrorKind::Xrun {
            output_stream_fault_slot.store(kind.to_slot(), Ordering::Relaxed);
        }
    })
}

/// The device streams one engine owns for the life of its audio thread, plus
/// the ends an input it has not opened yet would need.
///
/// The capture side is declared first so it stops before the ring it writes
/// into is dropped, and the whole value is what the owner thread holds and
/// drops: teardown stays a single `drop`, whether or not capture was opened.
/// The ring's reader lives inside the renderer the output stream owns, so this
/// order is what keeps the capture callback from writing into a ring whose
/// consumer has already gone, and it puts the unused producer of an engine
/// that never opened an input down before that renderer too.
struct OwnedDeviceStreams {
    project_take: Option<crate::project_take::ProjectTakeController<PlatformInputStream>>,
    sample_rate: f32,
    capture: Option<PlatformInputStream>,
    pending_capture: Option<PendingCapture>,
    /// Held for its drop alone — stopping the output stream is dropping it —
    /// and declared last so the capture side above stops first.
    _output: StreamWithReclaimerShutdown<PlatformStream>,
}

impl Drop for OwnedDeviceStreams {
    fn drop(&mut self) {
        if let Some(take) = self.project_take.take() {
            take.interrupt();
        }
        self.capture = None;
        if let Some(pending) = &self.pending_capture {
            pending.active.store(false, Ordering::Release);
            pending.observation.closed();
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn build_audio_stream(
    command_rx: Consumer<GraphCommand>,
    retired_tx: rtrb::Producer<RetiredGraphObjects>,
    midi_rt_diagnostics_tx: Input<ActiveMidiRtDiagnosticsSnapshot>,
    timeline_rt_diagnostics_tx: Input<TimelineRtDiagnosticsSnapshot>,
    graph_progress_tx: Input<GraphProgressSnapshot>,
    transport_position_tx: Input<TransportPositionSnapshot>,
    meter_tx: Input<MeterSnapshot>,
    engine_event_tx: Producer<EngineEvent>,
    capture_event_tx: Option<Producer<EngineEvent>>,
    force_default_buffer: bool,
    sample_rate_out: &OnceLock<f32>,
    input_latency_slot: &Arc<AtomicUsize>,
    output_buffer_frames_slot: &Arc<AtomicUsize>,
    output_path_frames_slot: &Arc<AtomicUsize>,
    capture_refusal_slot: &Arc<AtomicU8>,
    capture_period_revoked: &Arc<AtomicBool>,
    output_stream_fault_slot: &Arc<AtomicU8>,
    liveness: &RenderLiveness,
    retrospective: RetrospectiveWriter,
    capture_clock: CaptureClock,
    capture_period: CapturePeriodObservation,
    capture_service_adoption: &OnceLock<Sender<Box<dyn CaptureCompletionService>>>,
) -> Result<OwnedDeviceStreams, AudioThreadError> {
    let open = PlatformOutputBackend::open_default_output(DeviceOpenRequest {
        force_default_period: force_default_buffer,
        // WASAPI Exclusive is an explicit user opt-in (ADR 0027). No engine
        // setting is wired to it yet, so every open today takes the shared
        // default; the flag exists on the seam so wiring the setting is a
        // one-line change here and nowhere else.
        exclusive: false,
    })?;

    let negotiated = open.negotiated();
    if negotiated.channels == 0 {
        return Err(AudioThreadError::ZeroOutputChannels);
    }

    let sample_rate = negotiated.sample_rate;
    let _ = sample_rate_out.set(sample_rate);
    let scheduler = AudioScheduler::with_rt_diagnostics(
        command_rx,
        retired_tx,
        sample_rate,
        midi_rt_diagnostics_tx,
        timeline_rt_diagnostics_tx,
        graph_progress_tx,
        transport_position_tx,
        meter_tx,
    );

    // Built before the renderer, because the renderer takes the consumer with
    // it into the output stream and nothing can reach it afterwards.
    let (capture_feed_tx, capture_feed_rx) = capture_feed_channel();
    let (retired_capture_tx, retired_capture_rx) = RingBuffer::new(1);
    let (capture_reclaimer_shutdown, capture_adoption) =
        spawn_capture_feed_reclaimer(retired_capture_rx)?;
    let _ = capture_service_adoption.set(capture_adoption);
    let mut renderer = DeviceRenderer::new(
        scheduler,
        capture_feed_rx,
        Arc::clone(&liveness.callbacks_rendered),
        Arc::clone(output_buffer_frames_slot),
        Arc::clone(output_path_frames_slot),
        capture_clock,
        sample_rate,
    );
    renderer.retired_capture_tx = Some(retired_capture_tx);
    let render: RenderFn = Box::new(
        move |data: &mut [f32], channels: usize, timing: OutputTiming| {
            renderer.render_with_timing(data, channels, timing);
        },
    );

    let output = open.start(
        render,
        stream_error_sink(
            StreamSide::Output,
            engine_event_tx,
            Arc::clone(output_stream_fault_slot),
        ),
    )?;

    Ok(OwnedDeviceStreams {
        project_take: None,
        sample_rate,
        capture: None,
        pending_capture: match capture_event_tx {
            Some(tx) => Some(PendingCapture {
                capture_event_tx: Some(tx),
                sample_rate,
                feed_tx: capture_feed_tx,
                input_latency_slot: Arc::clone(input_latency_slot),
                capture_refusal_slot: Arc::clone(capture_refusal_slot),
                output_stream_fault_slot: Arc::clone(output_stream_fault_slot),
                retrospective: Some(retrospective),
                active: Arc::new(AtomicBool::new(false)),
                revoked: Arc::clone(capture_period_revoked),
                observation: capture_period,
                #[cfg(test)]
                publication_gate: None,
            }),
            None => {
                drop(retrospective);
                None
            }
        },
        _output: StreamWithReclaimerShutdown(Some(output), capture_reclaimer_shutdown),
    })
}

/// Opt-in controlled device seam. Its renderer owns the same command ring
/// as the native caller's EngineHandle, so first-input evidence is produced
/// by the callback that actually delivers audio to that caller's slots.
#[cfg(feature = "command-capture-fixture")]
pub struct CaptureLifecycleDriver {
    renderer: Option<DeviceRenderer>,
    capture: Option<FixtureCaptureStream>,
    project_take: Option<crate::project_take::ProjectTakeController<FixtureCaptureStream>>,
    pending: Option<PendingCapture>,
    owner_commands: Receiver<OwnerCommand>,
    retired_graph: Vec<Consumer<RetiredGraphObjects>>,
    retired_adoptions: Receiver<Consumer<RetiredGraphObjects>>,
    output: Box<[f32; MAX_CALLBACK_FRAMES * 2]>,
    refuse_input: bool,
    sample_rate: f32,
    worker_shutdown: Sender<()>,
}

#[cfg(feature = "command-capture-fixture")]
pub struct ProjectFixtureStamp {
    pub source_frame: u64,
    pub engine_epoch: u64,
    pub stream_epoch: u64,
    pub domain_id: u64,
    pub valid: bool,
}

#[cfg(feature = "command-capture-fixture")]
struct FixtureCaptureStream {
    capture: CaptureFn,
    _errors: StreamErrorFn,
    qualification: Option<crate::device::SourceQualification>,
    channels: usize,
    sample_rate: f32,
}

#[cfg(feature = "command-capture-fixture")]
thread_local! {
    static FIXTURE_OPENS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static FIXTURE_STARTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(feature = "command-capture-fixture")]
struct FixtureInput;
#[cfg(feature = "command-capture-fixture")]
struct RefusedFixtureInput;
#[cfg(feature = "command-capture-fixture")]
struct FixtureOpenInput {
    rate: f32,
    channels: usize,
    qualification: Option<crate::device::SourceQualification>,
}

#[cfg(feature = "command-capture-fixture")]
impl InputBackend for FixtureInput {
    type Open = FixtureOpenInput;
    fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
        Ok(FixtureOpenInput {
            rate: request.engine_sample_rate,
            channels: 2,
            qualification: None,
        })
    }
    fn open_project_input(
        request: InputOpenRequest,
        endpoint: &str,
        engine_epoch: u64,
    ) -> Result<Self::Open, InputOpenRefusal> {
        static NEXT_STREAM: AtomicU64 = AtomicU64::new(1);
        let stream_epoch = NEXT_STREAM.fetch_add(1, Ordering::Relaxed);
        let anchor = match endpoint {
            "first" | "wide-first" => 100,
            "second" | "wide-second" | "missing" | "degraded" | "foreign" => 200,
            _ => return Err(InputOpenRefusal::UnqualifiedClock),
        };
        FIXTURE_OPENS.with(|count| count.set(count.get() + 1));
        Ok(FixtureOpenInput {
            rate: request.engine_sample_rate,
            channels: if endpoint.starts_with("wide-") {
                32
            } else if endpoint == "missing" {
                2
            } else {
                3
            },
            qualification: if endpoint == "missing" {
                None
            } else {
                Some(crate::device::SourceQualification {
                    domain_id: if endpoint == "foreign" { 2 } else { 1 },
                    engine_epoch,
                    stream_epoch,
                    source_anchor_frame: anchor,
                    engine_anchor_frame: 12,
                    valid: endpoint != "degraded",
                })
            },
        })
    }
}
#[cfg(feature = "command-capture-fixture")]
impl InputBackend for RefusedFixtureInput {
    type Open = FixtureOpenInput;
    fn open_default_input(_request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
        Err(InputOpenRefusal::NoDefaultInputDevice)
    }
}
#[cfg(feature = "command-capture-fixture")]
impl OpenInput for FixtureOpenInput {
    type Stream = FixtureCaptureStream;
    fn negotiated(&self) -> crate::device::NegotiatedInput {
        crate::device::NegotiatedInput {
            sample_rate: self.rate,
            channels: self.channels,
            period_frames: 512,
        }
    }
    fn qualification(&self) -> Option<crate::device::SourceQualification> {
        self.qualification
    }
    fn start(
        self,
        capture: CaptureFn,
        on_error: StreamErrorFn,
    ) -> Result<Self::Stream, InputOpenRefusal> {
        FIXTURE_STARTS.with(|count| count.set(count.get() + 1));
        Ok(FixtureCaptureStream {
            capture,
            _errors: on_error,
            qualification: self.qualification,
            channels: self.channels,
            sample_rate: self.rate,
        })
    }
}

#[cfg(feature = "command-capture-fixture")]
impl CaptureLifecycleDriver {
    pub fn service_owner_commands(&mut self) {
        self.retired_graph.extend(self.retired_adoptions.try_iter());
        for retired in &mut self.retired_graph {
            while let Ok(objects) = retired.pop() {
                reclaim_retired(objects);
            }
        }
        while let Ok(command) = self.owner_commands.try_recv() {
            if matches!(command, OwnerCommand::Shutdown) {
                self.stop();
                return;
            }
            if self.refuse_input {
                answer_project_or_capture::<RefusedFixtureInput>(
                    &mut self.project_take,
                    self.sample_rate,
                    &mut self.capture,
                    &mut self.pending,
                    command,
                );
            } else {
                answer_project_or_capture::<FixtureInput>(
                    &mut self.project_take,
                    self.sample_rate,
                    &mut self.capture,
                    &mut self.pending,
                    command,
                );
            }
        }
        if self.refuse_input {
            answer_project_or_capture::<RefusedFixtureInput>(
                &mut self.project_take,
                self.sample_rate,
                &mut self.capture,
                &mut self.pending,
                OwnerCommand::ProjectTakeTick,
            );
        } else {
            answer_project_or_capture::<FixtureInput>(
                &mut self.project_take,
                self.sample_rate,
                &mut self.capture,
                &mut self.pending,
                OwnerCommand::ProjectTakeTick,
            );
        }
    }

    pub fn fixture_open_count(&self) -> usize {
        FIXTURE_OPENS.with(std::cell::Cell::get)
    }

    pub fn fixture_start_count(&self) -> usize {
        FIXTURE_STARTS.with(std::cell::Cell::get)
    }

    pub fn interrupt_project_take(&mut self) {
        if let Some(take) = self.project_take.take() {
            take.interrupt();
        }
    }

    pub fn project_stream_rate(&mut self, route: usize) -> Option<f32> {
        Some(
            self.project_take
                .as_mut()?
                .fixture_streams()
                .get(route)?
                .sample_rate,
        )
    }

    pub fn project_stream_epoch(&mut self, route: usize) -> Option<u64> {
        self.project_take
            .as_mut()?
            .fixture_streams()
            .get(route)?
            .qualification
            .map(|q| q.stream_epoch)
    }

    pub fn deliver_project_stamp(
        &mut self,
        route: usize,
        data: &[f32],
        stamp: Option<ProjectFixtureStamp>,
    ) -> Result<(), CaptureFixtureError> {
        let stream = self
            .project_take
            .as_mut()
            .and_then(|take| take.fixture_streams().get_mut(route))
            .ok_or(CaptureFixtureError::InputNotOpen)?;
        let block = stamp.map(|stamp| crate::device::SourceBlock {
            domain_id: stamp.domain_id,
            engine_epoch: stamp.engine_epoch,
            stream_epoch: stamp.stream_epoch,
            first_frame: stamp.source_frame,
            valid: stamp.valid,
        });
        (stream.capture)(data, stream.channels, block);
        Ok(())
    }

    pub fn deliver_project_input(
        &mut self,
        route: usize,
        source_frame: u64,
        data: &[f32],
        engine_epoch: u64,
        stream_epoch: u64,
    ) -> Result<(), CaptureFixtureError> {
        let stream = self
            .project_take
            .as_mut()
            .and_then(|take| take.fixture_streams().get_mut(route))
            .ok_or(CaptureFixtureError::InputNotOpen)?;
        (stream.capture)(
            data,
            stream.channels,
            Some(crate::device::SourceBlock {
                domain_id: 1,
                engine_epoch,
                stream_epoch,
                first_frame: source_frame,
                valid: true,
            }),
        );
        Ok(())
    }

    pub fn deliver_input(
        &mut self,
        interleaved: &[f32],
        channels: usize,
    ) -> Result<(), CaptureFixtureError> {
        let stream = self
            .capture
            .as_mut()
            .ok_or(CaptureFixtureError::InputNotOpen)?;
        (stream.capture)(interleaved, channels, None);
        Ok(())
    }

    pub fn render(&mut self, frames: usize) -> Result<(), CaptureFixtureError> {
        self.render_pcm(frames).map(|_| ())
    }

    pub fn bus_input(&self, id: usize, frames: usize) -> Option<(&[f32], &[f32])> {
        if frames == 0 || frames > MAX_CALLBACK_FRAMES {
            return None;
        }
        self.renderer
            .as_ref()?
            .scheduler
            .timeline()
            .bus(id)
            .map(|bus| bus.fixture_input(frames))
    }

    pub fn render_pcm(&mut self, frames: usize) -> Result<&[f32], CaptureFixtureError> {
        if frames == 0 || frames > MAX_CALLBACK_FRAMES {
            return Err(CaptureFixtureError::FramesOutsideCapacity);
        }
        let renderer = self
            .renderer
            .as_mut()
            .ok_or(CaptureFixtureError::OutputStopped)?;
        let output = &mut self.output[..frames * 2];
        renderer.render(output, 2, 0);
        Ok(output)
    }
}

#[cfg(feature = "command-capture-fixture")]
impl CaptureLifecycleDriver {
    fn stop(&mut self) {
        if let Some(take) = self.project_take.take() {
            take.interrupt();
        }
        drop(self.capture.take());
        if let Some(pending) = &self.pending {
            pending.active.store(false, Ordering::Release);
            pending.observation.closed();
        }
        drop(self.renderer.take());
        self.retired_graph.extend(self.retired_adoptions.try_iter());
        for retired in &mut self.retired_graph {
            while let Ok(objects) = retired.pop() {
                reclaim_retired(objects);
            }
        }
        let _ = self.worker_shutdown.send(());
    }
}

#[cfg(feature = "command-capture-fixture")]
impl Drop for CaptureLifecycleDriver {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(feature = "command-capture-fixture")]
pub(crate) struct CaptureLifecycleParts {
    pub driver: CaptureLifecycleDriver,
    pub handle: AudioThreadHandle,
    pub period: CapturePeriodObservation,
    pub revoked: Arc<AtomicBool>,
    pub events: Consumer<EngineEvent>,
    pub latency: Arc<AtomicUsize>,
    pub refusal: Arc<AtomicU8>,
    pub retrospective: crate::retrospective::RetrospectiveControl,
}

#[cfg(feature = "command-capture-fixture")]
pub(crate) fn capture_lifecycle_driver(
    scheduler: AudioScheduler,
    retired_graph: Consumer<RetiredGraphObjects>,
    retired_adoptions: Receiver<Consumer<RetiredGraphObjects>>,
    refuse_input: bool,
    capture_clock: CaptureClock,
    sample_rate: f32,
) -> Result<CaptureLifecycleParts, AudioThreadError> {
    let (owner_tx, owner_commands) = mpsc::channel();
    let (watch_stop_tx, _) = mpsc::channel();
    let (_, shutdown_complete_rx) = mpsc::channel();
    let (retired_capture_tx, retired_capture_rx) = RingBuffer::new(1);
    let (worker_shutdown, service_tx) = spawn_capture_feed_reclaimer(retired_capture_rx)?;
    let handle = AudioThreadHandle {
        owner_tx,
        _watch_stop_tx: watch_stop_tx,
        shutdown_complete_rx,
        capture_services: OnceLock::from(CaptureServiceAdoption {
            sender: service_tx,
            detached_shutdown: None,
        }),
    };
    let (feed_tx, feed_rx) = capture_feed_channel();
    let mut renderer = DeviceRenderer::new(
        scheduler,
        feed_rx,
        Arc::new(AtomicU64::new(0)),
        new_output_buffer_frames_slot(),
        new_output_path_frames_slot(),
        capture_clock,
        sample_rate,
    );
    renderer.retired_capture_tx = Some(retired_capture_tx);
    let (events_tx, events) = engine_event_channel();
    let (retrospective, writer) = crate::retrospective::retrospective_capture();
    let period = CapturePeriodObservation::new();
    let revoked = Arc::new(AtomicBool::new(false));
    let latency = new_input_latency_slot();
    let refusal = new_capture_refusal_slot();
    let driver = CaptureLifecycleDriver {
        renderer: Some(renderer),
        capture: None,
        project_take: None,
        pending: Some(PendingCapture {
            capture_event_tx: Some(events_tx),
            sample_rate,
            feed_tx,
            input_latency_slot: Arc::clone(&latency),
            capture_refusal_slot: Arc::clone(&refusal),
            output_stream_fault_slot: new_output_stream_fault_slot(),
            retrospective: Some(writer),
            active: Arc::new(AtomicBool::new(false)),
            revoked: Arc::clone(&revoked),
            observation: period.clone(),
            #[cfg(test)]
            publication_gate: None,
        }),
        owner_commands,
        retired_graph: vec![retired_graph],
        retired_adoptions,
        output: Box::new([0.0; MAX_CALLBACK_FRAMES * 2]),
        refuse_input,
        sample_rate,
        worker_shutdown,
    };
    Ok(CaptureLifecycleParts {
        driver,
        handle,
        period,
        revoked,
        events,
        latency,
        refusal,
        retrospective,
    })
}

#[cfg(test)]
mod capture_seam_tests {
    use super::{
        attach_capture, capture_side, new_capture_refusal_slot, new_input_latency_slot,
        new_output_stream_fault_slot, new_render_liveness, open_requested_capture,
        spawn_owned_audio_stream, take_capture_feed, AudioThreadHandle, CaptureFeedReceiver,
        PendingCapture,
    };
    use crate::capture::target_depth_frames;
    use crate::device::{
        CaptureFn, InputBackend, InputOpenRefusal, InputOpenRequest, NegotiatedInput, OpenInput,
        StreamErrorFn,
    };
    use crate::engine_events::{engine_event_channel, EngineEvent, StreamErrorKind, StreamSide};
    use rtrb::{Consumer, RingBuffer};
    use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc, Mutex, MutexGuard, PoisonError};
    use std::time::Duration;

    const ENGINE_RATE: f32 = 48_000.0;
    const DEVICE_CHANNELS: usize = 2;

    /// What the device advertises, and what it actually runs. The gap is the
    /// ordinary CoreAudio case and the reason the ring observes its cadence.
    const ADVERTISED_CEILING: usize = 4096;
    const DELIVERED_BLOCK: usize = 512;
    const RENDER_READ: usize = 512;

    /// Blocks the fake device hands over as soon as its stream starts. Enough
    /// to carry the ring past the depth it settles at for that cadence.
    const BLOCKS_AT_START: usize = 8;

    fn lifecycle_renderer(
        commands: Consumer<crate::GraphCommand>,
        feeds: CaptureFeedReceiver,
    ) -> super::DeviceRenderer {
        let (retired, _retired_rx) = RingBuffer::new(65);
        super::DeviceRenderer::new(
            crate::scheduler::AudioScheduler::new(commands, retired, ENGINE_RATE),
            feeds,
            Arc::new(std::sync::atomic::AtomicU64::new(0)),
            super::new_output_buffer_frames_slot(),
            super::new_output_path_frames_slot(),
            crate::capture_clock::CaptureClock::new(),
            ENGINE_RATE,
        )
    }

    #[test]
    fn capture_period_observation_reports_open_first_serve_refusal_and_close_separately() {
        let _opens = counted_opens();
        let (mut engine, feeds, commands) = lifecycle_engine(false);
        let prepared = engine.prepare_capture_consumer_registration(7).unwrap();
        let period = prepared.period().clone();
        assert_eq!(
            period.snapshot(),
            super::CapturePeriodSnapshot {
                opened: false,
                first_served: None,
                failure: None,
                closed: false,
            }
        );
        prepared.commit().unwrap();
        owner_settled(&engine);
        let opened = period.snapshot();
        assert!(opened.opened);
        assert_eq!(
            opened.first_served, None,
            "backend start does not mean first input"
        );
        let mut renderer = lifecycle_renderer(commands, feeds);
        let mut output = [0.0; RENDER_READ * DEVICE_CHANNELS];
        assert_no_alloc::assert_no_alloc(|| renderer.render(&mut output, DEVICE_CHANNELS, 0));
        assert_eq!(
            period.snapshot().first_served,
            Some(super::CaptureFirstInput {
                position_frames: 0,
                frames: RENDER_READ,
            })
        );
        engine.unregister_capture_consumer(7).unwrap();
        owner_settled(&engine);
        assert!(period.snapshot().closed);
        assert_eq!(INPUT_DROPS.load(Ordering::SeqCst), 1);
        drop(renderer);
        drop(engine);

        let mut pending = Some(pending_capture().pending);
        let refused = pending.as_ref().unwrap().observation.clone();
        let mut capture = None;
        open_requested_capture::<AbsentInput>(&mut capture, &mut pending);
        let failure = refused
            .snapshot()
            .failure
            .expect("owner refusal is durable");
        assert!(!refused.snapshot().opened);
        assert!(!refused.snapshot().closed);
        assert_eq!(refused.snapshot().first_served, None);
        pending
            .as_ref()
            .unwrap()
            .capture_refusal_slot
            .store(0, Ordering::Relaxed);
        assert_eq!(
            refused.snapshot().failure,
            Some(failure),
            "event drain cannot erase outcome"
        );
        super::answer_capture_command::<AbsentInput>(
            &mut capture,
            &mut pending,
            super::OwnerCommand::CloseCapture,
        );
        assert!(refused.snapshot().closed);
        assert_eq!(refused.snapshot().failure, Some(failure));

        fn assert_durable_refusal<B: InputBackend>(expected: StreamErrorKind) {
            let mut pending = Some(pending_capture().pending);
            let period = pending.as_ref().unwrap().observation.clone();
            let mut capture = None;
            open_requested_capture::<B>(&mut capture, &mut pending);
            assert!(capture.is_none());
            assert_eq!(
                period.snapshot(),
                super::CapturePeriodSnapshot {
                    opened: false,
                    first_served: None,
                    failure: Some(expected),
                    closed: false,
                },
                "a refused start or panicked backend cannot acknowledge opened or closed"
            );
            pending
                .as_ref()
                .unwrap()
                .capture_refusal_slot
                .store(0, Ordering::Relaxed);
            assert_eq!(period.snapshot().failure, Some(expected));
            super::answer_capture_command::<B>(
                &mut capture,
                &mut pending,
                super::OwnerCommand::CloseCapture,
            );
            assert!(period.snapshot().closed);
            assert_eq!(period.snapshot().failure, Some(expected));
        }
        struct PanickingInput;
        impl InputBackend for PanickingInput {
            type Open = OpenTestInput;

            fn open_default_input(
                _request: InputOpenRequest,
            ) -> Result<Self::Open, InputOpenRefusal> {
                panic!("controlled capture backend open panic");
            }
        }
        assert_durable_refusal::<BusyStartInput>(StreamErrorKind::DeviceBusy);
        assert_durable_refusal::<PanickingInput>(StreamErrorKind::BackendSpecific);

        #[cfg(feature = "command-capture-fixture")]
        {
            let (mut engine, mut driver) = crate::capture_lifecycle_fixture(4, false).unwrap();
            let period = engine
                .prepare_capture_consumer_registration(17)
                .unwrap()
                .commit()
                .unwrap();
            driver.service_owner_commands();
            let errors = &mut driver.capture.as_mut().unwrap()._errors;
            assert_no_alloc::assert_no_alloc(|| errors(StreamErrorKind::Xrun));
            assert_eq!(
                period.snapshot().failure,
                None,
                "a dropout is not terminal input failure"
            );
            assert_no_alloc::assert_no_alloc(|| errors(StreamErrorKind::DeviceNotAvailable));
            assert_eq!(
                period.snapshot().failure,
                Some(StreamErrorKind::DeviceNotAvailable)
            );
            engine.drain_engine_events();
            assert_eq!(
                period.snapshot().failure,
                Some(StreamErrorKind::DeviceNotAvailable),
                "event drain cannot erase backend failure"
            );
            engine.unregister_capture_consumer(17).unwrap();
            assert!(
                !period.snapshot().closed,
                "release acceptance is not backend close completion"
            );
            driver.service_owner_commands();
            assert!(period.snapshot().closed);
        }
    }

    #[test]
    fn reopened_period_first_serve_cannot_be_published_by_the_old_feed() {
        let _opens = counted_opens();
        let (mut engine, feeds, commands) = lifecycle_engine(false);
        let first = engine
            .prepare_capture_consumer_registration(7)
            .unwrap()
            .commit()
            .unwrap();
        owner_settled(&engine);
        let mut renderer = lifecycle_renderer(commands, feeds);
        renderer.adopt_capture_feed();
        let old_feed = renderer.capture_feed.as_mut().unwrap();
        assert!(old_feed.period.as_ref().unwrap().same_period(&first));
        engine.unregister_capture_consumer(7).unwrap();
        engine.register_capture_consumer(8).unwrap();
        owner_settled(&engine);
        let current = engine.capture_period.clone();
        assert!(!current.same_period(&first));
        assert!(first.snapshot().closed);
        assert!(current.snapshot().opened);
        assert_eq!(current.snapshot().first_served, None);
        // Until retirement capacity is supplied the renderer must keep the
        // old, inactive feed. A new period cannot inherit its witness.
        renderer.deliver_capture(RENDER_READ);
        assert_eq!(current.snapshot().first_served, None);
        assert_eq!(first.snapshot().first_served, None);
        let (retired_tx, mut retired_rx) = RingBuffer::new(1);
        renderer.retired_capture_tx = Some(retired_tx);
        renderer.adopt_capture_feed();
        assert_no_alloc::assert_no_alloc(|| renderer.deliver_capture(RENDER_READ));
        assert!(current.snapshot().first_served.is_some());
        assert_eq!(first.snapshot().first_served, None);
        assert!(retired_rx.pop().is_ok());
        assert!(!engine.is_current_capture_period(&first));
        assert!(engine.is_current_capture_period(&current));
    }

    struct CadenceService {
        ready: Arc<AtomicBool>,
        visited: mpsc::Sender<()>,
        stopped: Option<mpsc::Sender<()>>,
    }
    impl super::CaptureCompletionService for CadenceService {
        fn service(&mut self) -> super::CaptureServiceProgress {
            if !self.ready.load(Ordering::Acquire) {
                return super::CaptureServiceProgress::Pending;
            }
            let _ = self.visited.send(());
            super::CaptureServiceProgress::Complete
        }
        fn engine_stopped(&mut self) {
            if let Some(stopped) = self.stopped.take() {
                let _ = stopped.send(());
            }
        }
    }

    #[test]
    fn capture_feed_reclaimer_services_take_work_without_ui_commands() {
        let (engine, _commands, _retired) = crate::engine_handle_for_command_capture(4).unwrap();
        let ready = Arc::new(AtomicBool::new(false));
        let (visited, visits) = mpsc::channel();
        engine
            .adopt_capture_completion_service(Box::new(CadenceService {
                ready: Arc::clone(&ready),
                visited,
                stopped: None,
            }))
            .unwrap();
        assert!(visits.try_recv().is_err());
        ready.store(true, Ordering::Release);
        visits
            .recv_timeout(Duration::from_secs(2))
            .expect("existing capture cadence performs completion without a command or UI poll");
    }

    struct BlockedPluginDrop {
        entered: mpsc::Sender<()>,
        release: mpsc::Receiver<()>,
    }
    impl Drop for BlockedPluginDrop {
        fn drop(&mut self) {
            let _ = self.entered.send(());
            let _ = self.release.recv_timeout(Duration::from_secs(3));
        }
    }

    #[test]
    fn capture_completion_progresses_while_plugin_reclaimer_is_blocked() {
        let (mut plugin_tx, plugin_rx) = RingBuffer::new(1);
        let (shutdown, _adopt) = super::spawn_retirement_reclaimer(plugin_rx).unwrap();
        let (entered, blocked) = mpsc::channel();
        let (release, released) = mpsc::channel();
        assert!(plugin_tx
            .push(BlockedPluginDrop {
                entered,
                release: released
            })
            .is_ok());
        blocked
            .recv_timeout(Duration::from_secs(2))
            .expect("plugin destructor is blocked");
        let (engine, _commands, _retired) = crate::engine_handle_for_command_capture(4).unwrap();
        let (visited, visits) = mpsc::channel();
        engine
            .adopt_capture_completion_service(Box::new(CadenceService {
                ready: Arc::new(AtomicBool::new(true)),
                visited,
                stopped: None,
            }))
            .unwrap();
        let completed = visits.recv_timeout(Duration::from_secs(2));
        release.send(()).unwrap();
        shutdown.send(()).unwrap();
        completed
            .expect("capture completion is independent from arbitrary plugin destructor stalls");
    }

    #[test]
    fn capture_service_teardown_does_not_reenter_locked_engine() {
        let (engine, _commands, _retired) = crate::engine_handle_for_command_capture(4).unwrap();
        let engine = Arc::new(Mutex::new(Some(engine)));
        let (visited, _visits) = mpsc::channel();
        let (stopped, stopped_rx) = mpsc::channel();
        let mut locked = engine.lock().unwrap();
        locked
            .as_ref()
            .unwrap()
            .adopt_capture_completion_service(Box::new(CadenceService {
                ready: Arc::new(AtomicBool::new(false)),
                visited,
                stopped: Some(stopped),
            }))
            .unwrap();
        drop(locked.take());
        stopped_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("shutdown callback completes while caller still holds the engine mutex");
        assert!(locked.is_none());
    }

    #[cfg(feature = "command-capture-fixture")]
    struct PreparedTakeProbe {
        period: Arc<std::sync::OnceLock<super::CapturePeriodObservation>>,
        observed: Arc<AtomicBool>,
    }

    #[cfg(feature = "command-capture-fixture")]
    impl crate::plugin_slot::NativePlugin for PreparedTakeProbe {
        fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _frames: usize) {}
        fn process_capture_input(&mut self, block: crate::plugin_slot::CaptureInputBlock<'_>) {
            if !block.served {
                return;
            }
            let period = self
                .period
                .get()
                .expect("take was bound before graph admission");
            let snapshot = period.snapshot();
            assert!(snapshot.opened);
            assert_eq!(
                snapshot.first_served,
                Some(super::CaptureFirstInput {
                    position_frames: block.position_frames,
                    frames: block.frames,
                }),
                "the same renderer published its witness before this slot consumed its first audio"
            );
            self.observed.store(true, Ordering::Release);
        }
        fn name(&self) -> &str {
            "prepared-take-probe"
        }
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
            self
        }
    }

    #[test]
    fn capture_registration_publishes_only_after_take_preparation() {
        let (mut engine, mut commands, _retired) =
            crate::engine_handle_for_command_capture(1).unwrap();
        let (handle, owner_commands) = super::observed_audio_thread_handle();
        engine.audio_thread = handle;
        {
            let prepared = engine.prepare_capture_consumer_registration(7).unwrap();
            assert!(!prepared.period().snapshot().opened);
            assert_eq!(
                commands.slots(),
                0,
                "preparation publishes no graph command"
            );
            assert!(
                owner_commands.try_recv().is_err(),
                "preparation acquires no input"
            );
            drop(prepared);
        }
        assert!(engine.capture_consumers.is_empty());
        assert!(!engine.capture_period_requested);
        let prepared = engine.prepare_capture_consumer_registration(7).unwrap();
        let bound = prepared.period().clone();
        let committed = prepared.commit().unwrap();
        assert!(bound.same_period(&committed));
        assert!(matches!(
            commands.pop(),
            Ok(crate::GraphCommand::RegisterCaptureConsumer(7))
        ));
        assert!(matches!(
            owner_commands.try_recv(),
            Ok(super::OwnerCommand::OpenCapture)
        ));
        assert_eq!(engine.capture_consumers, vec![7]);
        assert!(
            engine.prepare_capture_consumer_registration(7).is_err(),
            "duplicate admission is refused before priming"
        );
        engine.set_track_mute(1, true).unwrap();
        assert!(
            engine.prepare_capture_consumer_registration(8).is_err(),
            "full graph ring refuses before native priming"
        );
        assert_eq!(engine.capture_consumers, vec![7]);

        #[cfg(feature = "command-capture-fixture")]
        {
            let (mut engine, mut driver) = crate::capture_lifecycle_fixture(8, false).unwrap();
            let period = Arc::new(std::sync::OnceLock::new());
            let observed = Arc::new(AtomicBool::new(false));
            engine
                .add_hosted_plugin(
                    17,
                    Box::new(PreparedTakeProbe {
                        period: Arc::clone(&period),
                        observed: Arc::clone(&observed),
                    }),
                )
                .unwrap();
            let prepared = engine.prepare_capture_consumer_registration(17).unwrap();
            period.set(prepared.period().clone()).unwrap();
            prepared.commit().unwrap();
            driver.service_owner_commands();
            assert!(period.get().unwrap().snapshot().opened);
            assert_eq!(period.get().unwrap().snapshot().first_served, None);
            let input = [0.75; RENDER_READ * DEVICE_CHANNELS];
            for _ in 0..BLOCKS_AT_START {
                assert_no_alloc::assert_no_alloc(|| {
                    driver.deliver_input(&input, DEVICE_CHANNELS).unwrap()
                });
            }
            assert_no_alloc::assert_no_alloc(|| driver.render(RENDER_READ).unwrap());
            assert!(
                observed.load(Ordering::Acquire),
                "the fixture must deliver to the plugin on the same graph"
            );
            drop(engine);
            driver.service_owner_commands();
            assert!(period.get().unwrap().snapshot().closed);
            assert!(
                driver.render(RENDER_READ).is_err(),
                "fixture shutdown stops its actual renderer before completion teardown"
            );
        }
    }

    #[cfg(all(feature = "command-capture-fixture", debug_assertions))]
    #[test]
    fn grouped_qualified_callback_does_not_allocate() {
        let (mut engine, mut driver) = crate::capture_lifecycle_fixture(64, false).unwrap();
        let epoch = engine.instance_id();
        let ticket = engine
            .request_grouped_project_take(crate::GroupedProjectTakeRequest {
                first_frame: 12,
                frame_count: 128,
                routes: (0..32)
                    .map(|channel| crate::GroupedProjectTakeRoute {
                        track_id: format!("track-{channel}"),
                        endpoint: "wide-first".into(),
                        selection: crate::ProjectTakeSelection::Mono(channel),
                    })
                    .collect(),
            })
            .unwrap();
        driver.service_owner_commands();
        let stream = driver.project_stream_epoch(0).unwrap();
        let input = [0.75; 128 * 32];
        assert_no_alloc::assert_no_alloc(|| {
            driver
                .deliver_project_input(0, 100, &input, epoch, stream)
                .unwrap()
        });
        driver.service_owner_commands();
        let take = ticket.wait().unwrap();
        assert_eq!(take.tracks.len(), 32);
        assert!(take
            .tracks
            .iter()
            .all(|track| track.channels[0] == vec![0.75; 128]));
    }

    #[test]
    fn capture_open_success_precedes_first_feed_publication() {
        let PendingUnderTest {
            mut pending,
            mut feed_rx,
            ..
        } = pending_capture();
        let observation = pending.observation.clone();
        let (reached, at_publication) = mpsc::channel();
        let (proceed, wait) = mpsc::channel();
        pending.publication_gate = Some(super::FeedPublicationGate {
            reached,
            proceed: wait,
        });
        let (handle, dropped) = owner_thread_over::<PresentInput>(Some(pending));
        handle.request_capture_open();
        at_publication
            .recv_timeout(Duration::from_secs(2))
            .expect("owner reached prepublication gate");
        let opened_before_publication = observation.snapshot().opened;
        let feed_before_publication = take_capture_feed(&mut feed_rx).is_some();
        // Always release the backend before asserting, including a failed probe.
        proceed.send(()).unwrap();
        assert!(
            opened_before_publication,
            "backend start must precede the feed publication instruction"
        );
        assert!(
            !feed_before_publication,
            "the gated handoff has not published"
        );
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let feed = loop {
            if let Some(feed) = take_capture_feed(&mut feed_rx) {
                break feed;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "owner did not publish the feed"
            );
            std::thread::yield_now();
        };
        assert_eq!(
            observation.snapshot().first_served,
            None,
            "feed publication cannot claim renderer delivery"
        );
        assert!(feed.period.as_ref().unwrap().same_period(&observation));
        drop(handle);
        wait_for_teardown(&dropped);
    }

    /// A machine with no input device.
    struct AbsentInput;

    /// A machine with one, running the engine's own rate.
    struct PresentInput;

    /// One that counts every time it is asked to open, so a test can observe
    /// an open that must never happen.
    struct CountedInput;

    /// The same counting open on a machine with no input device, for the
    /// tests about what a refusal leaves behind.
    struct CountedAbsentInput;

    static OPENS_ATTEMPTED: AtomicUsize = AtomicUsize::new(0);

    /// Held for the whole of every test that reads [`OPENS_ATTEMPTED`].
    ///
    /// The counter is one static shared by the whole binary, so a reading
    /// taken before a test and compared after it would count the opens of any
    /// other test the runner scheduled alongside it. Holding this lock — and
    /// zeroing the counter under it — is what makes an absolute count the
    /// honest assertion it reads as.
    static OPEN_COUNTER: Mutex<()> = Mutex::new(());

    /// A failing test poisons the lock, and a poisoned lock would fail every
    /// later test for a reason that is not its own, so the guard is taken
    /// through the poison rather than around it.
    fn counted_opens() -> MutexGuard<'static, ()> {
        let guard = OPEN_COUNTER.lock().unwrap_or_else(PoisonError::into_inner);
        OPENS_ATTEMPTED.store(0, Ordering::Relaxed);
        guard
    }

    struct OpenTestInput(NegotiatedInput);

    impl InputBackend for AbsentInput {
        type Open = OpenTestInput;

        fn open_default_input(_request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
            Err(InputOpenRefusal::NoDefaultInputDevice)
        }
    }

    impl InputBackend for PresentInput {
        type Open = OpenTestInput;

        fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
            Ok(OpenTestInput(NegotiatedInput {
                sample_rate: request.engine_sample_rate,
                channels: DEVICE_CHANNELS,
                // The advertised ceiling, which is what a backend reports and
                // is deliberately not the size of the blocks below.
                period_frames: ADVERTISED_CEILING,
            }))
        }
    }

    impl InputBackend for CountedInput {
        type Open = OpenTestInput;

        fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
            OPENS_ATTEMPTED.fetch_add(1, Ordering::Relaxed);
            PresentInput::open_default_input(request)
        }
    }

    impl InputBackend for CountedAbsentInput {
        type Open = OpenTestInput;

        fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
            OPENS_ATTEMPTED.fetch_add(1, Ordering::Relaxed);
            AbsentInput::open_default_input(request)
        }
    }

    /// A machine whose backend panics inside the open itself, the way a
    /// misbehaving driver can, rather than returning a refusal.
    struct PanickingInput;

    impl InputBackend for PanickingInput {
        type Open = OpenTestInput;

        fn open_default_input(_request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
            panic!("a device backend panicked inside open_default_input");
        }
    }

    impl OpenInput for OpenTestInput {
        type Stream = ();

        fn negotiated(&self) -> NegotiatedInput {
            self.0
        }

        /// Starting the stream delivers audio, the way a real backend does:
        /// blocks of what the device runs, not of what it advertised. Driving
        /// the capture closure is what makes this a test of the seam rather
        /// than of the call that builds it.
        fn start(
            self,
            mut capture: CaptureFn,
            _on_error: StreamErrorFn,
        ) -> Result<Self::Stream, InputOpenRefusal> {
            let block = vec![0.5f32; DELIVERED_BLOCK * DEVICE_CHANNELS];
            for _ in 0..BLOCKS_AT_START {
                capture(&block, DEVICE_CHANNELS, None);
            }
            Ok(())
        }
    }

    fn error_sink() -> StreamErrorFn {
        let (tx, _rx) = engine_event_channel();
        super::stream_error_sink(StreamSide::Input, tx, new_output_stream_fault_slot())
    }

    /// The ownership handoff `build_audio_stream` builds, in the shape a test
    /// can hold both ends of.
    fn feed_channel() -> (super::CaptureFeedSender, super::CaptureFeedReceiver) {
        super::capture_feed_channel()
    }

    /// A refusal costs the capture side and nothing else: it has no failure
    /// channel back to the caller, so a stream build that reaches it cannot be
    /// stopped by a machine with no microphone.
    #[test]
    fn a_refused_capture_open_yields_no_capture_side_and_no_latency() {
        let slot = new_input_latency_slot();
        let refusal_slot = new_capture_refusal_slot();
        let (mut feed_tx, mut feed_rx) = feed_channel();

        let capture = capture_side(
            attach_capture::<AbsentInput>(
                ENGINE_RATE,
                error_sink(),
                Arc::clone(&slot),
                crate::retrospective::RetrospectiveWriter::inert(),
            ),
            &mut feed_tx,
            &slot,
            &refusal_slot,
        );

        assert!(capture.is_none(), "no input device means no capture side");
        assert!(
            take_capture_feed(&mut feed_rx).is_none(),
            "a renderer must not be handed a feed no device is writing"
        );
        assert_eq!(
            slot.load(Ordering::Relaxed),
            0,
            "an absent capture publishes no latency to compensate"
        );
    }

    /// The handoff itself: a feed reaches the renderer's slot, and its reader
    /// is the one the device that just started is writing into.
    #[test]
    fn an_opened_capture_hands_the_renderer_the_feed_its_device_writes() {
        let slot = new_input_latency_slot();
        let refusal_slot = new_capture_refusal_slot();
        let (mut feed_tx, mut feed_rx) = feed_channel();

        let stream = capture_side(
            attach_capture::<PresentInput>(
                ENGINE_RATE,
                error_sink(),
                Arc::clone(&slot),
                crate::retrospective::RetrospectiveWriter::inert(),
            ),
            &mut feed_tx,
            &slot,
            &refusal_slot,
        );

        assert!(stream.is_some(), "a present input device opens");
        let mut feed = take_capture_feed(&mut feed_rx).expect("the renderer's slot holds the feed");
        assert!(
            feed.serve(RENDER_READ),
            "the blocks the device delivered carry the ring past its target"
        );
    }

    /// Rapid reopen may supersede a feed before the renderer ever adopts it.
    /// That is an ownership handoff, never a device refusal.
    #[test]
    fn a_new_feed_supersedes_a_queued_feed_without_refusing_capture() {
        let slot = new_input_latency_slot();
        let refusal_slot = new_capture_refusal_slot();
        let (mut feed_tx, mut feed_rx) = feed_channel();
        let (_taken, feed) = attach_capture::<PresentInput>(
            ENGINE_RATE,
            error_sink(),
            Arc::clone(&slot),
            crate::retrospective::RetrospectiveWriter::inert(),
        )
        .expect("a present input device opens");
        feed_tx.write(Some(feed));

        let stream = capture_side(
            attach_capture::<PresentInput>(
                ENGINE_RATE,
                error_sink(),
                Arc::clone(&slot),
                crate::retrospective::RetrospectiveWriter::inert(),
            ),
            &mut feed_tx,
            &slot,
            &refusal_slot,
        );

        assert!(
            stream.is_some(),
            "queued older feed cannot refuse a fresh period"
        );
        assert_eq!(refusal_slot.load(Ordering::Relaxed), 0);
        assert!(take_capture_feed(&mut feed_rx).is_some());
    }

    /// The figure the control side reads describes the cadence the stream
    /// runs, and it appears when the ring settles rather than when it opens.
    /// A device advertising 4096 while delivering 512 would otherwise publish
    /// eight times the delay a take actually suffered.
    #[test]
    fn an_opened_capture_publishes_the_latency_its_ring_settles_at() {
        let slot = new_input_latency_slot();
        let refusal_slot = new_capture_refusal_slot();
        let (mut feed_tx, mut feed_rx) = feed_channel();

        capture_side(
            attach_capture::<PresentInput>(
                ENGINE_RATE,
                error_sink(),
                Arc::clone(&slot),
                crate::retrospective::RetrospectiveWriter::inert(),
            ),
            &mut feed_tx,
            &slot,
            &refusal_slot,
        )
        .expect("a present input device opens");
        let mut feed = take_capture_feed(&mut feed_rx).expect("the renderer's slot holds the feed");

        assert_eq!(
            slot.load(Ordering::Relaxed),
            0,
            "an open that has not settled has no figure to publish"
        );

        assert!(
            feed.serve(RENDER_READ),
            "the blocks the device delivered carry the ring past its target"
        );

        assert_eq!(
            slot.load(Ordering::Relaxed),
            DELIVERED_BLOCK + target_depth_frames(DELIVERED_BLOCK, RENDER_READ)
        );
        assert!(
            slot.load(Ordering::Relaxed)
                < ADVERTISED_CEILING + target_depth_frames(ADVERTISED_CEILING, RENDER_READ),
            "the advertised ceiling must not be what the figure is built from"
        );
    }

    /// What `build_audio_stream` leaves behind for a caller that asked for
    /// capture, with both ends of everything the open publishes into.
    struct PendingUnderTest {
        pending: PendingCapture,
        refusal_slot: Arc<AtomicU8>,
        feed_rx: CaptureFeedReceiver,
    }

    fn pending_capture() -> PendingUnderTest {
        let (capture_event_tx, _events_rx) = engine_event_channel();
        let (feed_tx, feed_rx) = feed_channel();
        let refusal_slot = new_capture_refusal_slot();

        PendingUnderTest {
            pending: PendingCapture {
                capture_event_tx: Some(capture_event_tx),
                sample_rate: ENGINE_RATE,
                feed_tx,
                input_latency_slot: new_input_latency_slot(),
                capture_refusal_slot: Arc::clone(&refusal_slot),
                output_stream_fault_slot: new_output_stream_fault_slot(),
                retrospective: Some(crate::retrospective::RetrospectiveWriter::inert()),
                active: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                revoked: Arc::new(AtomicBool::new(false)),
                observation: super::CapturePeriodObservation::new(),
                publication_gate: None,
            },
            refusal_slot,
            feed_rx,
        }
    }

    /// What the owner thread holds in place of the production
    /// `OwnedDeviceStreams`: the same two capture slots, plus a drop signal.
    ///
    /// The signal is what makes these tests wait on the loop rather than on a
    /// clock: owner commands travel one channel in order, so a stream dropped
    /// is a queue drained, and every request sent before the handle went away
    /// has been handled by the time the signal arrives.
    struct TestStreams {
        capture: Option<()>,
        pending: Option<PendingCapture>,
        dropped_tx: mpsc::Sender<()>,
    }

    impl Drop for TestStreams {
        fn drop(&mut self) {
            let _ = self.dropped_tx.send(());
        }
    }

    /// Start an owner thread over a stream carrying `pending`, answering
    /// capture requests through the production handler on backend `B`.
    fn owner_thread_over<B>(
        pending: Option<PendingCapture>,
    ) -> (AudioThreadHandle, mpsc::Receiver<()>)
    where
        B: InputBackend + 'static,
        B::Open: OpenInput<Stream = ()>,
    {
        let (dropped_tx, dropped_rx) = mpsc::channel();
        let handle = spawn_owned_audio_stream(
            move || {
                Ok(TestStreams {
                    capture: None,
                    pending,
                    dropped_tx,
                })
            },
            |streams: &mut TestStreams, command| {
                super::answer_capture_command::<B>(
                    &mut streams.capture,
                    &mut streams.pending,
                    command,
                );
            },
            new_render_liveness(),
        )
        .expect("the owner thread should start");

        (handle, dropped_rx)
    }

    /// Wait for the owner thread to drop its stream, which it does only after
    /// every command sent before the shutdown has been handled.
    fn wait_for_teardown(dropped_rx: &mpsc::Receiver<()>) {
        dropped_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("the owner thread should drop its stream once its queue drains");
    }

    static INPUT_DROPS: AtomicUsize = AtomicUsize::new(0);
    static OUTPUT_DROPS: AtomicUsize = AtomicUsize::new(0);
    static WRONG_DROP_THREAD: AtomicBool = AtomicBool::new(false);
    static REFUSE_SECOND: AtomicUsize = AtomicUsize::new(0);

    struct LifecycleInput;
    struct LifecycleOpen(NegotiatedInput);
    struct LifecycleStream {
        _capture: CaptureFn,
        _errors: StreamErrorFn,
    }
    impl Drop for LifecycleStream {
        fn drop(&mut self) {
            INPUT_DROPS.fetch_add(1, Ordering::SeqCst);
            if std::thread::current().name() != Some("sourdaw-audio-owner") {
                WRONG_DROP_THREAD.store(true, Ordering::SeqCst);
            }
        }
    }
    impl InputBackend for LifecycleInput {
        type Open = LifecycleOpen;
        fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
            let attempt = OPENS_ATTEMPTED.fetch_add(1, Ordering::SeqCst);
            if attempt == 1 && REFUSE_SECOND.load(Ordering::SeqCst) == 1 {
                return Err(InputOpenRefusal::NoDefaultInputDevice);
            }
            Ok(LifecycleOpen(PresentInput::open_default_input(request)?.0))
        }
    }
    impl OpenInput for LifecycleOpen {
        type Stream = LifecycleStream;
        fn negotiated(&self) -> NegotiatedInput {
            self.0
        }
        fn start(
            self,
            mut capture: CaptureFn,
            errors: StreamErrorFn,
        ) -> Result<Self::Stream, InputOpenRefusal> {
            let value = OPENS_ATTEMPTED.load(Ordering::SeqCst) as f32;
            let block = vec![value; DELIVERED_BLOCK * DEVICE_CHANNELS];
            assert_no_alloc::assert_no_alloc(|| {
                for _ in 0..BLOCKS_AT_START {
                    capture(&block, DEVICE_CHANNELS, None);
                }
            });
            Ok(LifecycleStream {
                _capture: capture,
                _errors: errors,
            })
        }
    }
    struct LifecycleStreams {
        capture: Option<LifecycleStream>,
        pending: Option<PendingCapture>,
    }
    impl Drop for LifecycleStreams {
        fn drop(&mut self) {
            OUTPUT_DROPS.fetch_add(1, Ordering::SeqCst);
            if std::thread::current().name() != Some("sourdaw-audio-owner") {
                WRONG_DROP_THREAD.store(true, Ordering::SeqCst);
            }
        }
    }
    fn lifecycle_engine(
        refuse_second: bool,
    ) -> (
        crate::EngineHandle,
        CaptureFeedReceiver,
        Consumer<crate::GraphCommand>,
    ) {
        INPUT_DROPS.store(0, Ordering::SeqCst);
        WRONG_DROP_THREAD.store(false, Ordering::SeqCst);
        OUTPUT_DROPS.store(0, Ordering::SeqCst);
        REFUSE_SECOND.store(usize::from(refuse_second), Ordering::SeqCst);
        let (mut engine, commands, _retired) =
            crate::engine_handle_for_command_capture(64).unwrap();
        let mut ready = pending_capture();
        let (events_tx, events_rx) = engine_event_channel();
        let (control, writer) = crate::retrospective::retrospective_capture();
        ready.pending.capture_event_tx = Some(events_tx);
        ready.pending.retrospective = Some(writer);
        engine.capture_events = events_rx;
        engine.capture_refusal = Arc::clone(&ready.refusal_slot);
        engine.input_latency_frames = Arc::clone(&ready.pending.input_latency_slot);
        engine.capture_period_revoked = Arc::clone(&ready.pending.revoked);
        engine.retrospective = control;
        engine.capture_period = ready.pending.observation.clone();
        engine.audio_thread = spawn_owned_audio_stream(
            move || {
                Ok(LifecycleStreams {
                    capture: None,
                    pending: Some(ready.pending),
                })
            },
            |streams: &mut LifecycleStreams, command| {
                super::answer_capture_command::<LifecycleInput>(
                    &mut streams.capture,
                    &mut streams.pending,
                    command,
                );
                if let Some(input) = streams.capture.as_mut() {
                    let block = [0.75; DELIVERED_BLOCK * DEVICE_CHANNELS];
                    assert_no_alloc::assert_no_alloc(|| {
                        (input._capture)(&block, DEVICE_CHANNELS, None)
                    });
                }
            },
            new_render_liveness(),
        )
        .unwrap();
        (engine, ready.feed_rx, commands)
    }
    fn owner_settled(engine: &crate::EngineHandle) {
        let (tx, rx) = mpsc::channel();
        engine
            .audio_thread
            .owner_tx
            .send(super::OwnerCommand::Barrier(tx))
            .unwrap();
        rx.recv_timeout(Duration::from_secs(2))
            .expect("owner commands completed");
    }
    #[test]
    fn last_capture_consumer_closes_and_reopens_input() {
        let _opens = counted_opens();
        let (mut engine, mut feeds, _commands) = lifecycle_engine(false);
        engine.register_capture_consumer(7).unwrap();
        owner_settled(&engine);
        let mut first = take_capture_feed(&mut feeds).expect("first period feed");
        assert!(first.serve(RENDER_READ));
        assert_eq!(first.left[0], 1.0);
        assert!(engine.input_latency_frames() > 0);
        engine.unregister_capture_consumer(7).unwrap();
        owner_settled(&engine);
        assert_eq!(
            INPUT_DROPS.load(Ordering::SeqCst),
            1,
            "last release drops input"
        );
        assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0, "output stays alive");
        assert_eq!(engine.input_latency_frames(), 0);
        engine.register_capture_consumer(8).unwrap();
        owner_settled(&engine);
        assert_eq!(OPENS_ATTEMPTED.load(Ordering::SeqCst), 2);
        let mut second = take_capture_feed(&mut feeds).expect("fresh second period feed");
        assert!(second.serve(RENDER_READ));
        assert_eq!(second.left[0], 2.0);
        assert!(engine.input_latency_frames() > 0);
        assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0);
    }
    #[test]
    fn second_capture_open_refusal_drains_once() {
        let _opens = counted_opens();
        let (mut engine, mut feeds, _commands) = lifecycle_engine(true);
        engine.register_capture_consumer(7).unwrap();
        owner_settled(&engine);
        drop(take_capture_feed(&mut feeds).unwrap());
        engine.unregister_capture_consumer(7).unwrap();
        owner_settled(&engine);
        engine.register_capture_consumer(8).unwrap();
        owner_settled(&engine);
        assert_eq!(
            OPENS_ATTEMPTED.load(Ordering::SeqCst),
            2,
            "second period attempts input"
        );
        engine.register_capture_consumer(9).unwrap();
        owner_settled(&engine);
        assert_eq!(
            OPENS_ATTEMPTED.load(Ordering::SeqCst),
            2,
            "same period never retries refusal"
        );
        let events = engine.drain_engine_events();
        assert_eq!(events.len(), 1, "one input refusal event");
        assert!(matches!(
            events[0],
            EngineEvent::StreamError {
                side: StreamSide::Input,
                ..
            }
        ));
        assert!(engine.drain_engine_events().is_empty());
        assert_eq!(engine.input_latency_frames(), 0);
        assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0);
        engine.unregister_capture_consumer(8).unwrap();
        engine.unregister_capture_consumer(9).unwrap();
        engine.register_capture_consumer(10).unwrap();
        owner_settled(&engine);
        assert_eq!(
            OPENS_ATTEMPTED.load(Ordering::SeqCst),
            3,
            "later period gets a new attempt"
        );
        assert!(take_capture_feed(&mut feeds).is_some());
        assert!(engine.drain_engine_events().is_empty());
    }

    #[test]
    fn reopened_capture_keeps_the_matching_retrospective_control() {
        let _opens = counted_opens();
        let (mut engine, mut feeds, _commands) = lifecycle_engine(false);
        engine.register_capture_consumer(7).unwrap();
        owner_settled(&engine);
        drop(take_capture_feed(&mut feeds).unwrap());
        engine.unregister_capture_consumer(7).unwrap();
        owner_settled(&engine);
        engine.arm_retrospective_capture(9, 2);
        engine.audio_thread.request_capture_open();
        owner_settled(&engine);
        assert_eq!(OPENS_ATTEMPTED.load(Ordering::SeqCst), 2);
        assert!(engine.retrospective.retained_samples() > 0);
        engine.register_capture_consumer(8).unwrap();
        engine.unregister_capture_consumer(8).unwrap();
        owner_settled(&engine);
        assert_eq!(
            INPUT_DROPS.load(Ordering::SeqCst),
            1,
            "armed retrospective holds reopened input"
        );
        drop(engine);
        assert_eq!(
            INPUT_DROPS.load(Ordering::SeqCst),
            2,
            "engine retirement drops remaining input"
        );
        assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 1);
    }

    mod capture_period_regressions {
        use super::*;
        use crate::plugin_slot::{CaptureInputBlock, NativePlugin};
        use std::any::Any;
        use std::sync::atomic::{AtomicU32, AtomicU64};

        const OWNER_WAIT: Duration = Duration::from_secs(5);

        enum PausedOwnerCommand {
            InputError(StreamErrorKind, mpsc::Sender<()>),
            Resume,
        }

        struct OwnerPauseRequest {
            entered: mpsc::Sender<()>,
            commands: mpsc::Receiver<PausedOwnerCommand>,
        }

        struct OwnerPause {
            entered: mpsc::Receiver<()>,
            commands: mpsc::Sender<PausedOwnerCommand>,
        }

        impl OwnerPause {
            fn wait_until_entered(&self) {
                self.entered
                    .recv_timeout(OWNER_WAIT)
                    .expect("owner reached the named command boundary");
            }

            fn report_input_error(&self, kind: StreamErrorKind) {
                let (done, receipt) = mpsc::channel();
                self.commands
                    .send(PausedOwnerCommand::InputError(kind, done))
                    .expect("the paused owner still holds the input");
                receipt
                    .recv_timeout(OWNER_WAIT)
                    .expect("the input backend's error sink published the event");
            }
        }

        impl Drop for OwnerPause {
            fn drop(&mut self) {
                let _ = self.commands.send(PausedOwnerCommand::Resume);
            }
        }

        #[derive(Clone, Copy, PartialEq, Eq)]
        enum CaptureOwnerCommand {
            Open,
            Close,
            Prepare,
        }

        struct OwnerVisit {
            command: CaptureOwnerCommand,
            before: Option<OwnerPauseRequest>,
            after: Option<OwnerPauseRequest>,
        }

        fn pause_owner(request: OwnerPauseRequest, streams: &mut LifecycleStreams) {
            request.entered.send(()).expect("test is waiting for owner");
            loop {
                match request.commands.recv_timeout(OWNER_WAIT) {
                    Ok(PausedOwnerCommand::InputError(kind, receipt)) => {
                        let input = streams.capture.as_mut().expect("input is still owned");
                        (input._errors)(kind);
                        receipt.send(()).expect("test is waiting for error receipt");
                    }
                    Ok(PausedOwnerCommand::Resume) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                        return
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        panic!("test did not release the paused audio owner");
                    }
                }
            }
        }

        struct ObservedLifecycleStreams {
            streams: Option<LifecycleStreams>,
            stopped: mpsc::Sender<()>,
        }

        impl Drop for ObservedLifecycleStreams {
            fn drop(&mut self) {
                drop(self.streams.take());
                let _ = self.stopped.send(());
            }
        }

        struct CaptureWitness {
            blocks: AtomicUsize,
            served: AtomicUsize,
            frames: AtomicUsize,
            latency: AtomicUsize,
            left: [AtomicU32; RENDER_READ],
            right: [AtomicU32; RENDER_READ],
        }

        impl CaptureWitness {
            fn new() -> Arc<Self> {
                Arc::new(Self {
                    blocks: AtomicUsize::new(0),
                    served: AtomicUsize::new(0),
                    frames: AtomicUsize::new(0),
                    latency: AtomicUsize::new(0),
                    left: std::array::from_fn(|_| AtomicU32::new(0)),
                    right: std::array::from_fn(|_| AtomicU32::new(0)),
                })
            }

            fn assert_served_pcm(&self, value: f32) {
                assert_eq!(self.served.load(Ordering::Relaxed), 1);
                assert_eq!(self.frames.load(Ordering::Relaxed), RENDER_READ);
                for sample in self.left.iter().chain(&self.right) {
                    assert_eq!(f32::from_bits(sample.load(Ordering::Relaxed)), value);
                }
            }
        }

        struct CaptureWitnessPlugin(Arc<CaptureWitness>);

        impl NativePlugin for CaptureWitnessPlugin {
            fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _frames: usize) {}

            fn process_capture_input(&mut self, block: CaptureInputBlock<'_>) {
                assert_eq!(block.frames, RENDER_READ);
                self.0.blocks.fetch_add(1, Ordering::Relaxed);
                self.0.frames.store(block.frames, Ordering::Relaxed);
                self.0
                    .latency
                    .store(block.latency_frames, Ordering::Relaxed);
                if block.served {
                    self.0.served.fetch_add(1, Ordering::Relaxed);
                }
                for (target, sample) in self.0.left.iter().zip(block.left) {
                    target.store(sample.to_bits(), Ordering::Relaxed);
                }
                for (target, sample) in self.0.right.iter().zip(block.right) {
                    target.store(sample.to_bits(), Ordering::Relaxed);
                }
            }

            fn name(&self) -> &str {
                "capture-period-witness"
            }

            fn as_any(&self) -> &dyn Any {
                self
            }

            fn as_any_mut(&mut self) -> &mut dyn Any {
                self
            }
        }

        #[test]
        fn rapid_capture_periods_publish_the_latest_feed_before_any_render_callback() {
            let _opens = counted_opens();
            let (mut engine, feeds, commands) = lifecycle_engine(false);
            let witness = CaptureWitness::new();
            engine
                .add_plugin_with_id(3, Box::new(CaptureWitnessPlugin(Arc::clone(&witness))))
                .unwrap();
            for id in 0..4 {
                engine.register_capture_consumer(id).unwrap();
                owner_settled(&engine);
                if id < 3 {
                    engine.unregister_capture_consumer(id).unwrap();
                    owner_settled(&engine);
                }
            }
            assert_eq!(OPENS_ATTEMPTED.load(Ordering::SeqCst), 4);
            assert!(
                engine.drain_engine_events().is_empty(),
                "handoff pressure is not a device refusal"
            );
            let (retired, _retired_rx) = RingBuffer::new(65);
            let scheduler = crate::scheduler::AudioScheduler::new(commands, retired, ENGINE_RATE);
            let mut renderer = super::super::DeviceRenderer::new(
                scheduler,
                feeds,
                Arc::new(std::sync::atomic::AtomicU64::new(0)),
                super::super::new_output_buffer_frames_slot(),
                super::super::new_output_path_frames_slot(),
                crate::capture_clock::CaptureClock::new(),
                ENGINE_RATE,
            );
            let mut data = [0.0; RENDER_READ * DEVICE_CHANNELS];
            assert_no_alloc::assert_no_alloc(|| renderer.render(&mut data, DEVICE_CHANNELS, 0));
            let latest = renderer
                .capture_feed
                .as_ref()
                .expect("first callback adopts latest period");
            witness.assert_served_pcm(4.0);
            assert_eq!(
                latest.left[0], 0.75,
                "monitor sees the latest monitor block"
            );
            assert!(engine.input_latency_frames() > 0);
            assert_eq!(INPUT_DROPS.load(Ordering::SeqCst), 3);
            assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0);
            drop(engine);
            assert_eq!(INPUT_DROPS.load(Ordering::SeqCst), 4);
            assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 1);
            assert!(
                !WRONG_DROP_THREAD.load(Ordering::SeqCst),
                "streams stop on owner thread"
            );
        }

        struct CapturePeriodHarness {
            engine: Option<crate::EngineHandle>,
            renderer: super::super::DeviceRenderer,
            retired_graphs: Consumer<crate::scheduler::RetiredGraphObjects>,
            retired_feeds: Consumer<super::super::CaptureFeed>,
            visits: mpsc::Sender<OwnerVisit>,
            releases: Vec<mpsc::Sender<PausedOwnerCommand>>,
            stopped: mpsc::Receiver<()>,
        }

        impl CapturePeriodHarness {
            fn new() -> Self {
                INPUT_DROPS.store(0, Ordering::SeqCst);
                OUTPUT_DROPS.store(0, Ordering::SeqCst);
                WRONG_DROP_THREAD.store(false, Ordering::SeqCst);
                REFUSE_SECOND.store(0, Ordering::SeqCst);
                let (mut engine, commands, _retired) =
                    crate::engine_handle_for_command_capture(64).unwrap();
                let mut ready = pending_capture();
                let (events, events_rx) = engine_event_channel();
                let (control, writer) = crate::retrospective::retrospective_capture();
                ready.pending.capture_event_tx = Some(events);
                ready.pending.retrospective = Some(writer);
                engine.capture_events = events_rx;
                engine.capture_refusal = Arc::clone(&ready.refusal_slot);
                engine.input_latency_frames = Arc::clone(&ready.pending.input_latency_slot);
                engine.capture_period_revoked = Arc::clone(&ready.pending.revoked);
                engine.capture_period = ready.pending.observation.clone();
                engine.retrospective = control;
                let (visits, visit_rx) = mpsc::channel::<OwnerVisit>();
                let (stopped_tx, stopped) = mpsc::channel();
                let mut waiting_visit: Option<OwnerVisit> = None;
                engine.audio_thread = spawn_owned_audio_stream(
                    move || {
                        Ok(ObservedLifecycleStreams {
                            streams: Some(LifecycleStreams {
                                capture: None,
                                pending: Some(ready.pending),
                            }),
                            stopped: stopped_tx,
                        })
                    },
                    move |owned: &mut ObservedLifecycleStreams, command| {
                        let streams = owned.streams.as_mut().expect("owner streams exist");
                        if waiting_visit.is_none() {
                            waiting_visit = visit_rx.try_recv().ok();
                        }
                        let kind = match &command {
                            super::super::OwnerCommand::OpenCapture => CaptureOwnerCommand::Open,
                            super::super::OwnerCommand::CloseCapture => CaptureOwnerCommand::Close,
                            super::super::OwnerCommand::PrepareCapture(_) => {
                                CaptureOwnerCommand::Prepare
                            }
                            _ => unreachable!("only capture commands enter the capture handler"),
                        };
                        let visit = if waiting_visit
                            .as_ref()
                            .is_some_and(|visit| visit.command == kind)
                        {
                            waiting_visit.take()
                        } else {
                            None
                        };
                        let after = if let Some(visit) = visit {
                            if let Some(before) = visit.before {
                                pause_owner(before, streams);
                            }
                            visit.after
                        } else {
                            None
                        };
                        super::super::answer_capture_command::<LifecycleInput>(
                            &mut streams.capture,
                            &mut streams.pending,
                            command,
                        );
                        if let Some(after) = after {
                            pause_owner(after, streams);
                        }
                    },
                    new_render_liveness(),
                )
                .expect("controlled capture owner starts");
                let (retired, retired_graphs) = RingBuffer::new(65);
                let scheduler =
                    crate::scheduler::AudioScheduler::new(commands, retired, ENGINE_RATE);
                let mut renderer = super::super::DeviceRenderer::new(
                    scheduler,
                    ready.feed_rx,
                    Arc::new(AtomicU64::new(0)),
                    super::super::new_output_buffer_frames_slot(),
                    super::super::new_output_path_frames_slot(),
                    crate::capture_clock::CaptureClock::new(),
                    ENGINE_RATE,
                );
                let (retired, retired_feeds) = RingBuffer::new(1);
                renderer.retired_capture_tx = Some(retired);
                Self {
                    engine: Some(engine),
                    renderer,
                    retired_graphs,
                    retired_feeds,
                    visits,
                    releases: Vec::new(),
                    stopped,
                }
            }

            fn engine(&mut self) -> &mut crate::EngineHandle {
                self.engine.as_mut().expect("engine is running")
            }

            fn settle(&self) {
                owner_settled(self.engine.as_ref().expect("engine is running"));
            }

            fn add_consumer(&mut self, id: usize) -> Arc<CaptureWitness> {
                let witness = CaptureWitness::new();
                self.engine()
                    .add_plugin_with_id(id, Box::new(CaptureWitnessPlugin(Arc::clone(&witness))))
                    .expect("plugin reaches the real graph ring");
                self.engine()
                    .register_capture_consumer(id)
                    .expect("consumer reaches the same graph ring");
                witness
            }

            fn render(&mut self) {
                let mut output = [0.0; RENDER_READ * DEVICE_CHANNELS];
                assert_no_alloc::assert_no_alloc(|| {
                    self.renderer.render(&mut output, DEVICE_CHANNELS, 0);
                });
                while self.retired_graphs.pop().is_ok() {}
            }

            fn new_pause(&mut self) -> (OwnerPauseRequest, OwnerPause) {
                let (entered, receipt) = mpsc::channel();
                let (commands, requests) = mpsc::channel();
                self.releases.push(commands.clone());
                (
                    OwnerPauseRequest {
                        entered,
                        commands: requests,
                    },
                    OwnerPause {
                        entered: receipt,
                        commands,
                    },
                )
            }

            fn hold_before(&mut self, command: CaptureOwnerCommand) -> OwnerPause {
                let (request, pause) = self.new_pause();
                self.visits
                    .send(OwnerVisit {
                        command,
                        before: Some(request),
                        after: None,
                    })
                    .expect("owner accepts the pause request");
                pause
            }

            fn hold_after(&mut self, command: CaptureOwnerCommand) -> OwnerPause {
                let (request, pause) = self.new_pause();
                self.visits
                    .send(OwnerVisit {
                        command,
                        before: None,
                        after: Some(request),
                    })
                    .expect("owner accepts the pause request");
                pause
            }

            fn hold_around_open(&mut self) -> (OwnerPause, OwnerPause) {
                let (before_request, before) = self.new_pause();
                let (after_request, after) = self.new_pause();
                self.visits
                    .send(OwnerVisit {
                        command: CaptureOwnerCommand::Open,
                        before: Some(before_request),
                        after: Some(after_request),
                    })
                    .expect("owner accepts both open boundaries");
                (before, after)
            }

            fn stop(&mut self) {
                for release in &self.releases {
                    let _ = release.send(PausedOwnerCommand::Resume);
                }
                if let Some(engine) = self.engine.take() {
                    drop(engine);
                    let stopped = self.stopped.recv_timeout(OWNER_WAIT);
                    if !std::thread::panicking() {
                        stopped.expect("owner dropped input and output before teardown receipt");
                        assert!(!WRONG_DROP_THREAD.load(Ordering::SeqCst));
                    }
                }
            }
        }

        impl Drop for CapturePeriodHarness {
            fn drop(&mut self) {
                self.stop();
            }
        }

        #[test]
        fn capture_final_retrospective_release_closes_once() {
            let _opens = counted_opens();
            for invalid_arm in [false, true] {
                for take_first in [None, Some(false), Some(true)] {
                    OPENS_ATTEMPTED.store(0, Ordering::SeqCst);
                    let mut harness = CapturePeriodHarness::new();
                    if take_first == Some(true) {
                        harness.add_consumer(7);
                    }
                    harness
                        .engine()
                        .arm_retrospective_capture(3, DEVICE_CHANNELS);
                    if take_first == Some(false) {
                        harness.add_consumer(7);
                    }
                    harness.settle();
                    assert_eq!(OPENS_ATTEMPTED.load(Ordering::SeqCst), 1);
                    if take_first == Some(true) {
                        harness.engine().unregister_capture_consumer(7).unwrap();
                        harness.settle();
                        assert_eq!(INPUT_DROPS.load(Ordering::SeqCst), 0);
                    }
                    if invalid_arm {
                        harness.engine().arm_retrospective_capture(4, 0);
                    } else {
                        harness.engine().disarm_retrospective_capture();
                    }
                    harness.settle();
                    assert_eq!(harness.engine().retrospective_capture_target(), None);
                    if take_first == Some(false) {
                        assert_eq!(INPUT_DROPS.load(Ordering::SeqCst), 0);
                        harness.engine().unregister_capture_consumer(7).unwrap();
                        harness.settle();
                    }
                    assert_eq!(
                        INPUT_DROPS.load(Ordering::SeqCst),
                        1,
                        "final holder closes input"
                    );
                    assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0);
                    harness.engine().disarm_retrospective_capture();
                    harness.settle();
                    assert_eq!(
                        INPUT_DROPS.load(Ordering::SeqCst),
                        1,
                        "duplicate disarm is inert"
                    );
                    harness.engine().arm_retrospective_capture(4, 1);
                    harness.settle();
                    assert_eq!(
                        OPENS_ATTEMPTED.load(Ordering::SeqCst),
                        2,
                        "re-arm opens a fresh period"
                    );
                    harness.engine().disarm_retrospective_capture();
                    harness.settle();
                    assert_eq!(INPUT_DROPS.load(Ordering::SeqCst), 2);
                    assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0);
                    harness.stop();
                    assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 1);
                }
            }
        }

        #[test]
        fn retired_capture_feed_is_not_delivered_while_owner_close_is_delayed() {
            let _opens = counted_opens();
            for (adopt_first, retirement_full) in [(true, false), (false, false), (true, true)] {
                OPENS_ATTEMPTED.store(0, Ordering::SeqCst);
                let mut harness = CapturePeriodHarness::new();
                let first = harness.add_consumer(7);
                harness.settle();
                if adopt_first {
                    harness.render();
                    first.assert_served_pcm(1.0);
                }
                if retirement_full {
                    let (_writer, reader) = crate::capture::capture_ring(
                        crate::capture::CaptureShape {
                            input_block_ceiling: DELIVERED_BLOCK,
                            output_read_ceiling: RENDER_READ,
                            channels: DEVICE_CHANNELS,
                        },
                        new_input_latency_slot(),
                    );
                    let sentinel = super::super::CaptureFeed::new(reader, DEVICE_CHANNELS);
                    harness
                        .renderer
                        .retired_capture_tx
                        .as_mut()
                        .unwrap()
                        .push(sentinel)
                        .unwrap();
                }
                let pause = harness.hold_before(CaptureOwnerCommand::Close);
                harness.engine().unregister_capture_consumer(7).unwrap();
                pause.wait_until_entered();
                let second = harness.add_consumer(8);
                harness.render();
                assert_eq!(
                    second.blocks.load(Ordering::Relaxed),
                    0,
                    "new consumer cannot receive any block from the retired period"
                );
                assert_eq!(
                    INPUT_DROPS.load(Ordering::SeqCst),
                    0,
                    "owner close is still paused"
                );
                assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0);
                drop(pause);
                harness.settle();
                assert_eq!(INPUT_DROPS.load(Ordering::SeqCst), 1);
                assert_eq!(OPENS_ATTEMPTED.load(Ordering::SeqCst), 2);
                if retirement_full {
                    harness.render();
                    assert_eq!(
                        second.blocks.load(Ordering::Relaxed),
                        0,
                        "retirement pressure cannot reactivate the old feed"
                    );
                    drop(harness.retired_feeds.pop().unwrap());
                }
                harness.render();
                second.assert_served_pcm(2.0);
                assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0);
            }
        }

        #[test]
        fn delayed_old_open_cannot_reactivate_a_retired_period() {
            let _opens = counted_opens();
            let mut harness = CapturePeriodHarness::new();
            let (before, after) = harness.hold_around_open();
            harness.add_consumer(7);
            before.wait_until_entered();
            harness.engine().unregister_capture_consumer(7).unwrap();
            let second = harness.add_consumer(8);
            drop(before);
            after.wait_until_entered();
            let old_attempts = OPENS_ATTEMPTED.load(Ordering::SeqCst);
            harness.render();
            assert_eq!(
                second.blocks.load(Ordering::Relaxed),
                0,
                "the delayed old OpenCapture must not feed a successor consumer"
            );
            assert_eq!(INPUT_DROPS.load(Ordering::SeqCst), 0);
            assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0);
            drop(after);
            harness.settle();
            assert_eq!(OPENS_ATTEMPTED.load(Ordering::SeqCst), old_attempts + 1);
            harness.render();
            second.assert_served_pcm((old_attempts + 1) as f32);
        }

        fn input_error(kind: StreamErrorKind) -> EngineEvent {
            EngineEvent::StreamError {
                side: StreamSide::Input,
                kind,
            }
        }

        #[test]
        fn retired_capture_events_drain_once_across_delayed_close() {
            let _opens = counted_opens();
            let mut harness = CapturePeriodHarness::new();
            harness.add_consumer(7);
            harness.settle();
            let mut old_feed = take_capture_feed(&mut harness.renderer.capture_rx).unwrap();
            let old_latency = Arc::clone(&harness.engine().input_latency_frames);
            let close = harness.hold_before(CaptureOwnerCommand::Close);
            harness.engine().unregister_capture_consumer(7).unwrap();
            close.wait_until_entered();
            close.report_input_error(StreamErrorKind::Xrun);
            close.report_input_error(StreamErrorKind::DeviceChanged);
            let second = harness.add_consumer(8);
            assert_eq!(harness.engine().input_latency_frames(), 0);
            assert_no_alloc::assert_no_alloc(|| assert!(old_feed.serve(RENDER_READ * 2)));
            assert!(
                old_latency.load(Ordering::Relaxed) > 0,
                "the retired ring reader really published late latency"
            );
            assert_eq!(
                harness.engine().input_latency_frames(),
                0,
                "old reader cannot publish into the new period"
            );
            assert_eq!(
                harness.engine().drain_engine_events(),
                vec![
                    input_error(StreamErrorKind::Xrun),
                    input_error(StreamErrorKind::DeviceChanged)
                ]
            );
            assert!(harness.engine().drain_engine_events().is_empty());
            close.report_input_error(StreamErrorKind::BackendSpecific);
            let new_open = harness.hold_after(CaptureOwnerCommand::Open);
            drop(close);
            new_open.wait_until_entered();
            new_open.report_input_error(StreamErrorKind::StreamInvalidated);
            assert_eq!(
                harness.engine().drain_engine_events(),
                vec![
                    input_error(StreamErrorKind::StreamInvalidated),
                    input_error(StreamErrorKind::BackendSpecific)
                ]
            );
            assert!(harness.engine().drain_engine_events().is_empty());
            drop(new_open);
            harness.settle();
            harness.render();
            second.assert_served_pcm(2.0);
            let new_latency = harness.engine().input_latency_frames();
            assert_eq!(new_latency, second.latency.load(Ordering::Relaxed));
            assert!(new_latency > 0);
            assert_ne!(new_latency, old_latency.load(Ordering::Relaxed));
            assert!(harness.engine().drain_engine_events().is_empty());
            harness.stop();
        }
    }

    /// Starting the engine is not what opens the microphone. On macOS the
    /// first input open is what raises the system permission prompt, and on a
    /// Bluetooth headset it is what forces the hands-free profile the output
    /// stream does not survive — neither belongs to a session that has only
    /// been asked to play back.
    #[test]
    fn an_engine_that_starts_opens_no_input_device() {
        let _opens = counted_opens();
        let ready = pending_capture();

        let (handle, dropped_rx) = owner_thread_over::<CountedInput>(Some(ready.pending));
        drop(handle);
        wait_for_teardown(&dropped_rx);

        assert_eq!(
            OPENS_ATTEMPTED.load(Ordering::Relaxed),
            0,
            "an engine nobody asked for capture must not touch an input device"
        );
    }

    /// The ordering law, on the loop that now holds it: the handler that
    /// opens an input runs on the owner thread, and that loop is reached only
    /// once the stream factory returned a started output. An engine whose
    /// output never started has no such loop, so it has no route to an input
    /// device at all — the failed-build case needs no test of its own because
    /// it cannot be expressed.
    #[test]
    fn a_started_output_is_what_lets_the_input_open() {
        let _opens = counted_opens();
        let mut ready = pending_capture();

        let (handle, dropped_rx) = owner_thread_over::<CountedInput>(Some(ready.pending));
        handle.request_capture_open();
        drop(handle);
        wait_for_teardown(&dropped_rx);

        assert_eq!(OPENS_ATTEMPTED.load(Ordering::Relaxed), 1);
        assert!(
            take_capture_feed(&mut ready.feed_rx).is_some(),
            "a started capture hands over a feed"
        );
    }

    /// Every consumer that registers asks, because the control side holds no
    /// record of whether the input is already open. One open is what all of
    /// those requests may cost.
    #[test]
    fn the_first_capture_request_opens_the_input_once() {
        let _opens = counted_opens();
        let ready = pending_capture();

        let (handle, dropped_rx) = owner_thread_over::<CountedInput>(Some(ready.pending));
        handle.request_capture_open();
        handle.request_capture_open();
        drop(handle);
        wait_for_teardown(&dropped_rx);

        assert_eq!(
            OPENS_ATTEMPTED.load(Ordering::Relaxed),
            1,
            "a second request must not open a second input stream"
        );
    }

    /// One attempt per engine, refusal included: the pending ends are spent
    /// by the first request, so a machine with no microphone is asked once
    /// however many consumers register. Reopening a refused input is the
    /// business of a device change, which this engine answers by restarting.
    #[test]
    fn a_refused_open_is_not_retried_by_a_second_request() {
        let _opens = counted_opens();
        let ready = pending_capture();

        let (handle, dropped_rx) = owner_thread_over::<CountedAbsentInput>(Some(ready.pending));
        handle.request_capture_open();
        handle.request_capture_open();
        drop(handle);
        wait_for_teardown(&dropped_rx);

        assert_eq!(
            OPENS_ATTEMPTED.load(Ordering::Relaxed),
            1,
            "a refusal is one attempt, not one per request"
        );
        assert_eq!(
            StreamErrorKind::from_slot(ready.refusal_slot.load(Ordering::Relaxed)),
            Some(StreamErrorKind::DeviceNotAvailable),
            "the refusal is named once, in the slot the drain reads"
        );
    }

    /// A backend that panics inside the open — rather than returning a
    /// refusal — must still be named in the slot the drain reads. A panic
    /// unwinds past `capture_side`, which is the only place a normal refusal
    /// gets stored, so `open_requested_capture` has to catch this one itself
    /// or the registered consumer is left reading silence with no
    /// `StreamError` event ever explaining why.
    ///
    /// Mutation: drop the `store` on the `Err` arm in `open_requested_capture`
    /// — the slot stays at its zero sentinel and this test goes red.
    #[test]
    fn a_panicking_open_is_reported_as_backend_specific() {
        let ready = pending_capture();
        let mut capture: Option<()> = None;
        let mut pending = Some(ready.pending);

        open_requested_capture::<PanickingInput>(&mut capture, &mut pending);

        assert!(
            capture.is_none(),
            "a panicking open must not leave a stream behind"
        );
        assert!(
            pending.as_ref().unwrap().capture_event_tx.is_none(),
            "one attempt is spent even when the open panics"
        );
        assert_eq!(
            StreamErrorKind::from_slot(ready.refusal_slot.load(Ordering::Relaxed)),
            Some(StreamErrorKind::BackendSpecific),
            "a panicking open is reported the way any other unnamed refusal is"
        );
    }

    /// A caller that asked for no capture gets none, and no input device is
    /// touched however many requests arrive: handing over an event ring is
    /// the whole of asking, and a caller that handed none leaves nothing
    /// pending to open.
    #[test]
    fn a_caller_that_asked_for_no_capture_opens_no_input_device() {
        let _opens = counted_opens();

        let (handle, dropped_rx) = owner_thread_over::<CountedInput>(None);
        handle.request_capture_open();
        drop(handle);
        wait_for_teardown(&dropped_rx);

        assert_eq!(OPENS_ATTEMPTED.load(Ordering::Relaxed), 0);
    }

    /// A refused open is not a silent one: the seam names it, and the name
    /// carries into the vocabulary every other device failure is reported in.
    #[test]
    fn a_refused_capture_open_names_what_refused() {
        let slot = new_input_latency_slot();
        let refusal = attach_capture::<AbsentInput>(
            ENGINE_RATE,
            error_sink(),
            slot,
            crate::retrospective::RetrospectiveWriter::inert(),
        )
        .err()
        .expect("a machine with no input device cannot open one");

        assert_eq!(refusal, InputOpenRefusal::NoDefaultInputDevice);
        assert_eq!(
            refusal.stream_error_kind(),
            StreamErrorKind::DeviceNotAvailable
        );
    }

    /// A refused open is not silent, but the event ring is no longer where
    /// it is named: `capture_side` stores the refusal's kind into the
    /// capture refusal slot instead, because `attach_capture`'s `on_error`
    /// cannot be trusted un-consumed once a refusal can also come from
    /// `open.start` (see `attach_capture`'s doc). Nothing crosses the ring
    /// for either refusal route. Mutation: delete the
    /// `capture_refusal_slot.store(refusal.stream_error_kind().to_slot(),
    /// Ordering::Relaxed)` call in `capture_side`'s open-refusal branch —
    /// the slot then reads zero and this goes red.
    #[test]
    fn a_refused_capture_open_stores_device_not_available_and_crosses_no_event() {
        let slot = new_input_latency_slot();
        let refusal_slot = new_capture_refusal_slot();
        let (tx, mut rx) = engine_event_channel();
        let (mut feed_tx, _feed_rx) = feed_channel();

        let capture = capture_side(
            attach_capture::<AbsentInput>(
                ENGINE_RATE,
                super::stream_error_sink(StreamSide::Input, tx, new_output_stream_fault_slot()),
                Arc::clone(&slot),
                crate::retrospective::RetrospectiveWriter::inert(),
            ),
            &mut feed_tx,
            &slot,
            &refusal_slot,
        );

        assert!(capture.is_none(), "no input device means no capture side");
        assert_eq!(
            StreamErrorKind::from_slot(refusal_slot.load(Ordering::Relaxed)),
            Some(StreamErrorKind::DeviceNotAvailable)
        );
        assert!(
            rx.pop().is_err(),
            "no refusal crosses the event ring; the slot is the whole report"
        );
    }

    /// A machine whose input device opens cleanly but whose stream refuses
    /// to start — the shape every remaining start-route refusal takes now
    /// that the format check moved into `open_default_input`
    /// (`cpal_backend::CpalInputBackend::open_default_input`): a backend
    /// build error or a play error, both discovered only once `start` runs.
    struct BusyStartInput;

    struct BusyStartOpen(OpenTestInput);

    impl InputBackend for BusyStartInput {
        type Open = BusyStartOpen;

        fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
            PresentInput::open_default_input(request).map(BusyStartOpen)
        }
    }

    impl OpenInput for BusyStartOpen {
        type Stream = ();

        fn negotiated(&self) -> NegotiatedInput {
            self.0.negotiated()
        }

        fn start(
            self,
            _capture: CaptureFn,
            _on_error: StreamErrorFn,
        ) -> Result<Self::Stream, InputOpenRefusal> {
            Err(InputOpenRefusal::Backend(StreamErrorKind::DeviceBusy))
        }
    }

    #[test]
    fn a_mismatched_capture_rate_refuses_before_start() {
        struct MismatchedRateInput;

        impl InputBackend for MismatchedRateInput {
            type Open = BusyStartOpen;

            fn open_default_input(
                request: InputOpenRequest,
            ) -> Result<Self::Open, InputOpenRefusal> {
                let mut opened = PresentInput::open_default_input(request)?;
                opened.0.sample_rate = 44_100.0;
                Ok(BusyStartOpen(opened))
            }
        }

        let attempt = attach_capture::<MismatchedRateInput>(
            ENGINE_RATE,
            error_sink(),
            new_input_latency_slot(),
            crate::retrospective::RetrospectiveWriter::inert(),
        );

        assert_eq!(
            attempt.err(),
            Some(InputOpenRefusal::SampleRateMismatch {
                device_hz: 44_100,
                engine_hz: 48_000,
            }),
            "a mismatched device must refuse before its start can report DeviceBusy"
        );
    }

    /// A start-route refusal is stored exactly like an open-route one:
    /// `capture_side` does not, and does not need to, distinguish which
    /// route produced the `Err` it was handed. Mutation: delete the
    /// `capture_refusal_slot.store(refusal.stream_error_kind().to_slot(),
    /// Ordering::Relaxed)` call in `capture_side`'s open-refusal branch —
    /// this goes red.
    #[test]
    fn a_start_refusal_stores_device_busy_and_leaves_no_latency() {
        let slot = new_input_latency_slot();
        let refusal_slot = new_capture_refusal_slot();
        let (mut feed_tx, _feed_rx) = feed_channel();

        let capture = capture_side(
            attach_capture::<BusyStartInput>(
                ENGINE_RATE,
                error_sink(),
                Arc::clone(&slot),
                crate::retrospective::RetrospectiveWriter::inert(),
            ),
            &mut feed_tx,
            &slot,
            &refusal_slot,
        );

        assert!(capture.is_none(), "a start refusal yields no capture side");
        assert_eq!(
            slot.load(Ordering::Relaxed),
            0,
            "a refused start publishes no latency to compensate"
        );
        assert_eq!(
            StreamErrorKind::from_slot(refusal_slot.load(Ordering::Relaxed)),
            Some(StreamErrorKind::DeviceBusy)
        );
    }

    /// The capture stream's error sink reports as the input side. Reporting a
    /// microphone that vanished as an output failure is the reading this
    /// tagging exists to prevent.
    #[test]
    fn the_capture_error_sink_reports_on_the_input_side() {
        let (tx, mut rx) = engine_event_channel();
        let mut sink =
            super::stream_error_sink(StreamSide::Input, tx, new_output_stream_fault_slot());

        sink(StreamErrorKind::Xrun);

        assert_eq!(
            rx.pop(),
            Ok(EngineEvent::StreamError {
                side: StreamSide::Input,
                kind: StreamErrorKind::Xrun
            })
        );
    }

    /// The Bluetooth-headset failure this slice exists for: the output
    /// stream reports more than once on its way down — WASAPI reports
    /// `DeviceNotAvailable` and then `DeviceChanged` on a recovery — and the
    /// slot must read the newest report, the one that still describes the
    /// stream, while every report still crosses the event ring. Mutation:
    /// swap the sink's `store` for `compare_exchange(0, ..)` — this goes red
    /// because the first report would then survive instead of the second.
    #[test]
    fn an_output_fault_is_stored_last_wins() {
        let (tx, mut rx) = engine_event_channel();
        let slot = new_output_stream_fault_slot();
        let mut sink = super::stream_error_sink(StreamSide::Output, tx, Arc::clone(&slot));

        sink(StreamErrorKind::DeviceNotAvailable);
        sink(StreamErrorKind::DeviceChanged);

        assert_eq!(
            StreamErrorKind::from_slot(slot.load(Ordering::Relaxed)),
            Some(StreamErrorKind::DeviceChanged),
            "the newest report must survive an older one"
        );
        assert_eq!(
            rx.pop(),
            Ok(EngineEvent::StreamError {
                side: StreamSide::Output,
                kind: StreamErrorKind::DeviceNotAvailable
            }),
            "both reports must still cross the event ring"
        );
        assert_eq!(
            rx.pop(),
            Ok(EngineEvent::StreamError {
                side: StreamSide::Output,
                kind: StreamErrorKind::DeviceChanged
            })
        );
    }

    /// An xrun is a report from a stream that keeps running, so it must not
    /// be read as a fault worth recording.
    #[test]
    fn an_output_xrun_records_no_fault() {
        let (tx, _rx) = engine_event_channel();
        let slot = new_output_stream_fault_slot();
        let mut sink = super::stream_error_sink(StreamSide::Output, tx, Arc::clone(&slot));

        sink(StreamErrorKind::Xrun);

        assert_eq!(
            slot.load(Ordering::Relaxed),
            0,
            "an xrun does not end the stream it was reported on"
        );
    }

    /// A lost capture stream costs the take being recorded, not the engine's
    /// ability to render, so it must never be mistaken for an output fault —
    /// the one condition that stops a batch from applying.
    #[test]
    fn an_input_stream_invalidation_records_no_output_fault() {
        let (tx, mut rx) = engine_event_channel();
        let slot = new_output_stream_fault_slot();
        let mut sink = super::stream_error_sink(StreamSide::Input, tx, Arc::clone(&slot));

        sink(StreamErrorKind::StreamInvalidated);

        assert_eq!(slot.load(Ordering::Relaxed), 0);
        assert_eq!(
            rx.pop(),
            Ok(EngineEvent::StreamError {
                side: StreamSide::Input,
                kind: StreamErrorKind::StreamInvalidated
            })
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{
        new_render_liveness, spawn_owned_audio_stream, spawn_owned_audio_stream_with_timeout,
        spawn_retirement_reclaimer, AudioThreadError, AudioThreadHandle, AudioWorker,
        RenderLivenessPolicy, RenderStallWatch, StreamWithReclaimerShutdown,
        AUDIO_STREAM_SHUTDOWN_TIMEOUT, RENDER_LIVENESS_POLICY,
    };
    use cpal::{BufferSize, SupportedBufferSize};
    use rtrb::RingBuffer;
    use std::rc::Rc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::sync::Arc;
    use std::thread;
    use std::time::Duration;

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

    /// The stall is this many timeouts long, so a timeout that returns is
    /// unambiguously distinguished from one that waited the stall out, on any runner.
    const STALL_MULTIPLE: u32 = 20;

    /// The handler for the owner loop's capture request, for the tests that
    /// are about the loop rather than about capture. What a request does when
    /// it is answered is `capture_seam_tests`' subject.
    fn no_capture_open<Stream>(_stream: &mut Stream, _command: super::OwnerCommand) {}

    struct ThreadBoundResource {
        created_on: thread::ThreadId,
        dropped_tx: mpsc::Sender<(thread::ThreadId, thread::ThreadId)>,
        _not_send: Rc<()>,
    }

    impl Drop for ThreadBoundResource {
        fn drop(&mut self) {
            self.dropped_tx
                .send((self.created_on, thread::current().id()))
                .expect("drop observation receiver should remain connected");
        }
    }

    struct BlockingDropResource {
        release_rx: mpsc::Receiver<()>,
        dropped_tx: mpsc::Sender<()>,
        _not_send: Rc<()>,
    }

    struct BlockingReclaimerProbe {
        entered_tx: mpsc::Sender<String>,
        release_rx: mpsc::Receiver<()>,
    }

    impl Drop for BlockingDropResource {
        fn drop(&mut self) {
            let _ = self.release_rx.recv();
            let _ = self.dropped_tx.send(());
        }
    }

    impl Drop for BlockingReclaimerProbe {
        fn drop(&mut self) {
            let thread_name = thread::current().name().unwrap_or("unnamed").to_string();
            let _ = self.entered_tx.send(thread_name);
            let _ = self.release_rx.recv();
        }
    }

    struct DropNotifier(mpsc::Sender<()>);

    impl Drop for DropNotifier {
        fn drop(&mut self) {
            let _ = self.0.send(());
        }
    }

    /// Declaration order drops `_stream` before `_notifier`, so the notification
    /// is sent only once the owner's stream teardown has returned.
    struct NotifyingStream {
        _stream: StreamWithReclaimerShutdown<()>,
        _notifier: DropNotifier,
    }

    #[test]
    fn a_device_that_cannot_exceed_the_callback_limit_keeps_its_buffer_preference_untouched() {
        // Asking rewrites a device-global, user-facing setting on CoreAudio, so
        // a device whose whole range the callback can already carry must not be
        // asked for anything at all.
        assert_eq!(
            super::negotiated_buffer_size(&SupportedBufferSize::Range { min: 64, max: 2048 }),
            BufferSize::Default
        );
    }

    #[test]
    fn a_device_topping_out_exactly_at_the_callback_limit_keeps_its_buffer_preference_untouched() {
        // The boundary is the whole gate: a 4096-frame ceiling is still within
        // the callback's reach, so there is nothing to prevent.
        assert_eq!(
            super::negotiated_buffer_size(&SupportedBufferSize::Range {
                min: 1024,
                max: super::MAX_CALLBACK_FRAMES as u32
            }),
            BufferSize::Default
        );
    }

    #[test]
    fn a_device_reaching_past_the_callback_limit_is_asked_for_the_preferred_period() {
        assert_eq!(
            super::negotiated_buffer_size(&SupportedBufferSize::Range { min: 64, max: 8192 }),
            BufferSize::Fixed(super::PREFERRED_BUFFER_FRAMES)
        );
    }

    #[test]
    fn a_device_reaching_past_the_limit_with_a_coarse_minimum_is_asked_for_that_minimum() {
        // The preferred period is unavailable here, so the request is clamped up
        // to the smallest period the device advertises — still within reach.
        assert_eq!(
            super::negotiated_buffer_size(&SupportedBufferSize::Range {
                min: 4096,
                max: 8192
            }),
            BufferSize::Fixed(super::MAX_CALLBACK_FRAMES as u32)
        );
    }

    #[test]
    fn a_device_whose_minimum_period_exceeds_the_callback_limit_keeps_the_device_default() {
        // Nothing this device can be asked for stays within reach, so mutating
        // its preference would buy nothing.
        assert_eq!(
            super::negotiated_buffer_size(&SupportedBufferSize::Range {
                min: 6144,
                max: 8192
            }),
            BufferSize::Default
        );
        assert_eq!(
            super::negotiated_buffer_size(&SupportedBufferSize::Range {
                min: 8192,
                max: 16384
            }),
            BufferSize::Default
        );
    }

    #[test]
    fn a_degenerate_empty_range_keeps_the_device_default_rather_than_asking_for_zero_frames() {
        assert_eq!(
            super::negotiated_buffer_size(&SupportedBufferSize::Range { min: 0, max: 0 }),
            BufferSize::Default
        );
    }

    #[test]
    fn a_device_advertising_no_buffer_range_keeps_the_device_default() {
        assert_eq!(
            super::negotiated_buffer_size(&SupportedBufferSize::Unknown),
            BufferSize::Default
        );
    }

    #[test]
    fn the_fallback_build_asks_for_nothing_even_where_negotiation_would_intervene() {
        // The retry exists because a `Fixed` request can be the sole reason a
        // build fails, so it must not carry one on any device.
        let negotiable = SupportedBufferSize::Range { min: 64, max: 8192 };

        assert_eq!(
            super::effective_buffer_size(&negotiable, false),
            BufferSize::Fixed(super::PREFERRED_BUFFER_FRAMES)
        );
        assert_eq!(
            super::effective_buffer_size(&negotiable, true),
            BufferSize::Default
        );
    }

    #[test]
    fn a_stereo_device_interleaves_left_and_right_unchanged() {
        let left = [0.25_f32, 0.5, 0.75];
        let right = [-0.25_f32, -0.5, -0.75];
        let mut chunk = [0.0_f32; 6];

        super::write_interleaved(&mut chunk, &left, &right, 2, 3);

        assert_eq!(chunk, [0.25, -0.25, 0.5, -0.5, 0.75, -0.75]);
    }

    #[test]
    fn a_mono_device_downmixes_as_the_average_of_both_channels() {
        let left = [1.0_f32, 0.0];
        let right = [-1.0_f32, 0.5];
        let mut chunk = [0.0_f32; 2];

        super::write_interleaved(&mut chunk, &left, &right, 1, 2);

        // (1.0 + -1.0) / 2 = 0.0, (0.0 + 0.5) / 2 = 0.25
        assert_eq!(chunk, [0.0, 0.25]);
    }

    #[test]
    fn a_multichannel_device_gets_the_stereo_pair_on_the_first_two_channels_and_silence_elsewhere()
    {
        let left = [0.6_f32];
        let right = [0.3_f32];
        // A 6-channel (5.1) device: one frame is 6 interleaved samples.
        let mut chunk = [9.0_f32; 6];

        super::write_interleaved(&mut chunk, &left, &right, 6, 1);

        assert_eq!(chunk, [0.6, 0.3, 0.0, 0.0, 0.0, 0.0]);
    }

    #[test]
    fn audio_thread_handle_uses_only_derived_thread_traits() {
        let source = include_str!("audio_thread.rs");
        let unsafe_send = ["unsafe impl ", "Send for AudioThreadHandle"].concat();
        let unsafe_sync = ["unsafe impl ", "Sync for AudioThreadHandle"].concat();

        fn assert_send<T: Send>() {}

        assert!(!source.contains(&unsafe_send));
        assert!(!source.contains(&unsafe_sync));
        assert_send::<AudioThreadHandle>();
    }

    #[test]
    fn owned_stream_is_created_and_dropped_on_its_owner_thread() {
        let (dropped_tx, dropped_rx) = mpsc::channel();
        let handle = spawn_owned_audio_stream(
            move || {
                Ok(ThreadBoundResource {
                    created_on: thread::current().id(),
                    dropped_tx,
                    _not_send: Rc::new(()),
                })
            },
            no_capture_open,
            new_render_liveness(),
        )
        .expect("owner thread should start");

        assert_eq!(dropped_rx.try_recv(), Err(mpsc::TryRecvError::Empty));

        thread::spawn(move || drop(handle))
            .join()
            .expect("handle should be droppable from a different thread");

        let (created_on, dropped_on) = dropped_rx
            .recv()
            .expect("owned resource should report its drop thread");
        assert_eq!(dropped_on, created_on);
    }

    #[test]
    fn bounded_reclaimer_does_not_delay_audio_owner_shutdown() {
        let (mut retired_tx, retired_rx) = RingBuffer::new(3);
        let (reclaimer_shutdown_tx, _retired_adoption_tx) =
            spawn_retirement_reclaimer(retired_rx).expect("reclaimer should start");
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        retired_tx
            .push(BlockingReclaimerProbe {
                entered_tx,
                release_rx,
            })
            .unwrap();
        let drop_thread = entered_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("reclaimer should enter the blocking destructor");
        assert_eq!(drop_thread, "sourdaw-plugin-reclaimer");

        let (dropped_tx, dropped_rx) = mpsc::channel();
        let handle = spawn_owned_audio_stream(
            move || {
                Ok(NotifyingStream {
                    _stream: StreamWithReclaimerShutdown(Some(()), reclaimer_shutdown_tx),
                    _notifier: DropNotifier(dropped_tx),
                })
            },
            no_capture_open,
            new_render_liveness(),
        )
        .expect("audio owner should start");
        drop(handle);
        // The reclaimer is still blocked here, because its release is sent only
        // afterwards, so receiving the drop notification proves the owner's
        // teardown did not wait on it.
        dropped_rx.recv_timeout(Duration::from_secs(1)).expect(
            "the owner must finish dropping its stream while the reclaimer is still blocked",
        );

        release_tx.send(()).unwrap();
    }

    #[test]
    fn owner_thread_reports_stream_startup_failure() {
        let result = spawn_owned_audio_stream::<ThreadBoundResource, _, _>(
            || Err(AudioThreadError::ZeroOutputChannels),
            no_capture_open,
            new_render_liveness(),
        );
        let error = match result {
            Ok(_) => panic!("startup failure should not return a handle"),
            Err(error) => error,
        };

        assert!(
            matches!(error, AudioThreadError::ZeroOutputChannels),
            "the factory's own failure must be the one reported, got {error:?}"
        );
    }

    /// The release thread sets the flag before releasing the stall, so a call that waited the stall out sees it set.
    #[test]
    fn stalled_stream_startup_times_out_without_stranding_the_owner_resource() {
        const STALLED_STARTUP_TIMEOUT: Duration = Duration::from_millis(100);

        let (release_tx, release_rx) = mpsc::channel();
        let (dropped_tx, dropped_rx) = mpsc::channel();
        let released = Arc::new(AtomicBool::new(false));
        let release_flag = Arc::clone(&released);
        let release_thread = thread::spawn(move || {
            thread::sleep(STALLED_STARTUP_TIMEOUT * STALL_MULTIPLE);
            release_flag.store(true, Ordering::SeqCst);
            release_tx
                .send(())
                .expect("owner thread should still be waiting");
        });

        let result = spawn_owned_audio_stream_with_timeout(
            move || {
                release_rx
                    .recv()
                    .expect("startup release should remain connected");
                Ok(ThreadBoundResource {
                    created_on: thread::current().id(),
                    dropped_tx,
                    _not_send: Rc::new(()),
                })
            },
            no_capture_open,
            STALLED_STARTUP_TIMEOUT,
            new_render_liveness(),
            RENDER_LIVENESS_POLICY,
        );
        let error = match result {
            Ok(handle) => {
                drop(handle);
                panic!("stalled startup should time out");
            }
            Err(error) => error,
        };

        assert!(
            matches!(error, AudioThreadError::StartupTimedOut),
            "{error:?}"
        );
        assert!(
            !released.load(Ordering::SeqCst),
            "the startup timeout must return before the stall releases"
        );
        release_thread.join().expect("release thread should finish");
        let (created_on, dropped_on) = dropped_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("late owner resource should still be dropped");
        assert_eq!(dropped_on, created_on);
    }

    /// This is how long a handle drop may block on a stalled stream teardown, which is what quitting
    /// or switching devices waits on, so raising it is a product decision that must be made here
    /// rather than inherited from an unrelated edit.
    #[test]
    fn audio_stream_shutdown_timeout_is_a_deliberate_product_bound() {
        assert_eq!(AUDIO_STREAM_SHUTDOWN_TIMEOUT, Duration::from_millis(100));
    }

    /// The release thread sets the flag before releasing the stall, so a call that waited the stall out sees it set.
    #[test]
    fn stalled_stream_teardown_cannot_block_handle_drop_indefinitely() {
        let (release_tx, release_rx) = mpsc::channel();
        let (dropped_tx, dropped_rx) = mpsc::channel();
        let handle = spawn_owned_audio_stream(
            move || {
                Ok(BlockingDropResource {
                    release_rx,
                    dropped_tx,
                    _not_send: Rc::new(()),
                })
            },
            no_capture_open,
            new_render_liveness(),
        )
        .expect("owner thread should start");
        let released = Arc::new(AtomicBool::new(false));
        let release_flag = Arc::clone(&released);
        let release_thread = thread::spawn(move || {
            thread::sleep(AUDIO_STREAM_SHUTDOWN_TIMEOUT * STALL_MULTIPLE);
            release_flag.store(true, Ordering::SeqCst);
            release_tx
                .send(())
                .expect("owner thread should still be waiting");
        });

        drop(handle);

        assert!(
            !released.load(Ordering::SeqCst),
            "the shutdown timeout must return before the stall releases"
        );
        release_thread.join().expect("release thread should finish");
        dropped_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("detached owner should finish after teardown unblocks");
    }

    /// Pure decision table for [`RenderStallWatch`]: an unchanged counter
    /// grows the idle count until it reaches the threshold, at which point
    /// `observe` reports the stream as no longer rendering, and a single
    /// advance resets the idle count and reports rendering again immediately.
    ///
    /// The baseline reading is `1`, not `0`: a fresh `RenderStallWatch`
    /// defaults `last_seen` to `0`, so probing with a counter of `0` would
    /// collide with that sentinel and read as an already-idle poll instead
    /// of the first real observation — an ambiguity this test sidesteps
    /// rather than exercises. Mutation: invert the `<` in
    /// `RenderStallWatch::observe` — the third `observe(1, 2)` below would
    /// then read `true`; drop the idle-count reset on an advance — the final
    /// `observe(2, 2)` would then still read `false` from carried-over idle
    /// polls.
    #[test]
    fn a_stall_watch_reports_not_rendering_after_the_idle_polls_and_recovers_on_the_next_advance() {
        let mut watch = RenderStallWatch::default();

        assert!(watch.observe(1, 2), "an advancing counter is never a stall");
        assert!(
            watch.observe(1, 2),
            "one idle poll is still short of the threshold"
        );
        assert!(
            !watch.observe(1, 2),
            "a second consecutive idle poll reaches the threshold"
        );
        assert!(
            watch.observe(2, 2),
            "an advance reports rendering again on the very next poll"
        );
        assert!(
            watch.observe(2, 2),
            "the idle count reset by the advance must not still count toward a new stall"
        );
    }

    /// The liveness thread's loop, not just the pure `RenderStallWatch` it
    /// drives: `rendering` clears once the poll cadence has seen the
    /// render counter sit still for the configured number of polls, and it
    /// is restored the moment a callback advances the counter again — the
    /// WASAPI-reopen and system-wake case `RENDER_LIVENESS_POLICY` documents.
    /// Mutation: delete the `liveness.rendering.store(rendering, ..)` call in
    /// `spawn_render_stall_watch` — the first wait below times out. Deleting
    /// `RenderStallWatch`'s idle-count reset on an advance does not fail this
    /// test: `observe` returns `true` on any advance regardless of a carried
    /// idle count, so the second wait still passes here. That reset is
    /// pinned by
    /// `a_stall_watch_reports_not_rendering_after_the_idle_polls_and_recovers_on_the_next_advance`
    /// alone.
    #[test]
    fn the_liveness_thread_clears_rendering_on_a_stalled_stream_and_restores_it_when_callbacks_resume(
    ) {
        let liveness = new_render_liveness();
        let observed = liveness.clone();
        let policy = RenderLivenessPolicy {
            poll: Duration::from_millis(5),
            stall_after_polls: 2,
        };

        let handle = spawn_owned_audio_stream_with_timeout(
            move || Ok::<(), AudioThreadError>(()),
            no_capture_open,
            Duration::from_secs(1),
            liveness,
            policy,
        )
        .expect("owner thread should start");

        assert!(
            wait_until(Duration::from_secs(1), || {
                !observed.rendering.load(Ordering::Relaxed)
            }),
            "the watchdog must clear rendering once the render counter stalls"
        );

        observed.callbacks_rendered.fetch_add(1, Ordering::Relaxed);

        assert!(
            wait_until(Duration::from_secs(1), || {
                observed.rendering.load(Ordering::Relaxed)
            }),
            "the watchdog must restore rendering once the counter advances again"
        );

        drop(handle);
    }

    #[test]
    fn render_liveness_notifies_only_on_false_to_true_transitions() {
        let liveness = new_render_liveness();
        let (tx, rx) = mpsc::channel();
        let observed_in_hook = liveness.clone();
        let observer: super::RecoveryObserver = Arc::new(move || {
            let _ = tx.send(observed_in_hook.is_rendering());
        });

        assert!(liveness.install_recovery_observer(Arc::clone(&observer)));
        assert!(rx.try_recv().is_err());

        liveness.set_rendering(true);
        assert!(rx.try_recv().is_err());

        liveness.set_rendering(false);
        assert!(rx.try_recv().is_err());
        assert!(!liveness.install_recovery_observer(observer));
        assert!(rx.try_recv().is_err());

        liveness.set_rendering(true);
        assert_eq!(rx.try_recv(), Ok(true));
        assert!(rx.try_recv().is_err());

        liveness.set_rendering(true);
        assert!(rx.try_recv().is_err());

        liveness.set_rendering(false);
        liveness.clear_recovery_observer();
        liveness.set_rendering(true);
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn the_liveness_thread_notifies_its_recovery_observer_when_a_stalled_stream_resumes() {
        let liveness = new_render_liveness();
        let observed = liveness.clone();
        let policy = RenderLivenessPolicy {
            poll: Duration::from_millis(5),
            stall_after_polls: 2,
        };

        let handle = spawn_owned_audio_stream_with_timeout(
            move || Ok::<(), AudioThreadError>(()),
            no_capture_open,
            Duration::from_secs(1),
            liveness,
            policy,
        )
        .expect("owner thread should start");

        assert!(
            wait_until(Duration::from_secs(1), || !observed.is_rendering()),
            "the watchdog must clear rendering once the render counter stalls"
        );

        let (tx, rx) = mpsc::channel();
        let observed_in_hook = observed.clone();
        let rendering_at_install = observed.install_recovery_observer(Arc::new(move || {
            let _ = tx.send(observed_in_hook.is_rendering());
        }));
        assert!(!rendering_at_install);
        assert!(rx.try_recv().is_err(), "no notification while stalled");

        observed.callbacks_rendered.fetch_add(1, Ordering::Relaxed);
        let rendering_when_notified = rx
            .recv_timeout(Duration::from_secs(1))
            .expect("the watchdog must notify the recovery observer when callbacks resume");
        assert!(
            rendering_when_notified,
            "rendering must already be true when the recovery observer runs"
        );
        assert!(
            rx.try_recv().is_err(),
            "only one notification per false -> true transition"
        );

        assert!(
            wait_until(Duration::from_secs(1), || !observed.is_rendering()),
            "the watchdog must clear rendering on the second stall"
        );
        observed.clear_recovery_observer();
        observed.callbacks_rendered.fetch_add(1, Ordering::Relaxed);
        assert!(
            wait_until(Duration::from_secs(1), || observed.is_rendering()),
            "the watchdog must restore rendering after the second stall"
        );
        assert!(
            rx.recv_timeout(Duration::from_millis(50)).is_err(),
            "a cleared recovery observer must not be notified"
        );

        drop(handle);
    }

    /// The reason the watchdog left the owner thread. Opening an input device
    /// is what forces a Bluetooth headset onto its hands-free profile, which
    /// is what kills the output stream — so the render callback is at its
    /// most likely to stop during exactly the call that blocks the owner
    /// thread, and a backend that hangs in `open_default_input` never returns
    /// at all. A verdict published from the owner loop would hold `true`
    /// throughout. Mutation: move the observe-and-store back into the owner
    /// loop's timeout arm — the first wait below times out, because the loop
    /// is inside the handler.
    #[test]
    fn the_watchdog_keeps_observing_while_a_capture_open_blocks() {
        let liveness = new_render_liveness();
        let observed = liveness.clone();
        let policy = RenderLivenessPolicy {
            poll: Duration::from_millis(5),
            stall_after_polls: 2,
        };
        let (blocked_tx, blocked_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (dropped_tx, dropped_rx) = mpsc::channel();

        let handle = spawn_owned_audio_stream_with_timeout(
            move || Ok::<_, AudioThreadError>(DropNotifier(dropped_tx)),
            move |_stream: &mut DropNotifier, _command| {
                blocked_tx
                    .send(())
                    .expect("the test should still be listening for the open");
                release_rx
                    .recv()
                    .expect("the test should release the blocked open");
            },
            Duration::from_secs(1),
            liveness,
            policy,
        )
        .expect("owner thread should start");

        handle.request_capture_open();
        blocked_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("the request should reach the handler");

        assert!(
            wait_until(Duration::from_secs(1), || {
                !observed.rendering.load(Ordering::Relaxed)
            }),
            "the watchdog must clear rendering while a capture open holds the owner thread"
        );

        observed.callbacks_rendered.fetch_add(1, Ordering::Relaxed);
        assert!(
            wait_until(Duration::from_secs(1), || {
                observed.rendering.load(Ordering::Relaxed)
            }),
            "the watchdog must restore rendering while the same open still blocks"
        );

        release_tx
            .send(())
            .expect("the owner thread should still be inside the open");
        drop(handle);
        dropped_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("the owner thread should tear its stream down once the open returns");
    }

    /// A panicking device open must not take the owner loop with it: the
    /// stream it owns would drop mid-session and no shutdown would ever be
    /// answered again. Mutation: drop the `catch_unwind` around the handler
    /// call — the stream is dropped by the unwind and the negative wait
    /// below sees it.
    #[test]
    fn a_panicking_capture_handler_leaves_the_owner_loop_answering_shutdown() {
        let (panicked_tx, panicked_rx) = mpsc::channel();
        let (dropped_tx, dropped_rx) = mpsc::channel();

        let handle = spawn_owned_audio_stream(
            move || Ok::<_, AudioThreadError>(DropNotifier(dropped_tx)),
            move |_stream: &mut DropNotifier, _command| {
                panicked_tx
                    .send(())
                    .expect("the test should still be listening for the open");
                panic!("a device backend panicked inside the capture open");
            },
            new_render_liveness(),
        )
        .expect("owner thread should start");

        handle.request_capture_open();
        panicked_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("the request should reach the handler");

        // An unwound loop drops the stream on its way out, so the stream
        // still being the owner thread's to drop is what says the loop
        // survived the panic.
        assert!(
            dropped_rx
                .recv_timeout(AUDIO_STREAM_SHUTDOWN_TIMEOUT)
                .is_err(),
            "a panicking handler must not take the owner thread's stream with it"
        );

        drop(handle);

        dropped_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("the owner loop must still answer the shutdown after a panicking open");
    }

    #[test]
    fn legacy_capture_panic_keeps_active_project_ticking() {
        let (tick_tx, tick_rx) = mpsc::channel();
        let after_panic = Arc::new(AtomicBool::new(false));
        let observed = Arc::clone(&after_panic);
        let handle = spawn_owned_audio_stream(
            || Ok::<(), AudioThreadError>(()),
            move |_stream: &mut (), command| match command {
                super::OwnerCommand::OpenCapture => {
                    observed.store(true, Ordering::Release);
                    panic!("legacy input panic");
                }
                super::OwnerCommand::ProjectTakeTick if observed.load(Ordering::Acquire) => {
                    let _ = tick_tx.send(());
                }
                _ => {}
            },
            new_render_liveness(),
        )
        .unwrap();
        let (result, _receiver) = mpsc::channel();
        let active = Arc::new(AtomicBool::new(true));
        handle
            .request_project_take(crate::project_take::PendingProjectTake {
                request: crate::project_take::PendingRequest::Legacy(crate::ProjectTakeRequest {
                    first_frame: 0,
                    frame_count: 1,
                    endpoints: vec![],
                }),
                engine_epoch: 1,
                result,
                cancel: Arc::new(AtomicBool::new(false)),
                active: Arc::clone(&active),
                deadline: std::time::Instant::now() + Duration::from_secs(1),
            })
            .unwrap();
        handle.request_capture_open();
        tick_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("take keeps ticking after legacy panic");
        assert!(active.load(Ordering::Acquire));
        active.store(false, Ordering::Release);
        drop(handle);
    }

    #[test]
    fn project_open_panic_refuses_request_and_owner_accepts_next() {
        use crate::device::{
            CaptureFn, InputBackend, InputOpenRefusal, InputOpenRequest, NegotiatedInput,
            OpenInput, StreamErrorFn,
        };
        use std::sync::atomic::AtomicUsize;
        static ATTEMPTS: AtomicUsize = AtomicUsize::new(0);
        struct Unopened;
        impl OpenInput for Unopened {
            type Stream = ();
            fn negotiated(&self) -> NegotiatedInput {
                unreachable!()
            }
            fn start(self, _: CaptureFn, _: StreamErrorFn) -> Result<(), InputOpenRefusal> {
                unreachable!()
            }
        }
        struct Backend;
        impl InputBackend for Backend {
            type Open = Unopened;
            fn open_default_input(_: InputOpenRequest) -> Result<Unopened, InputOpenRefusal> {
                Err(InputOpenRefusal::NoDefaultInputDevice)
            }
            fn open_project_input(
                _: InputOpenRequest,
                _: &str,
                _: u64,
            ) -> Result<Unopened, InputOpenRefusal> {
                if ATTEMPTS.fetch_add(1, Ordering::Relaxed) == 0 {
                    panic!("project open panic");
                }
                Err(InputOpenRefusal::UnqualifiedClock)
            }
        }
        ATTEMPTS.store(0, Ordering::Relaxed);
        let mut take = None;
        let mut capture = None;
        let mut pending_capture = None;
        let handle = spawn_owned_audio_stream(
            || Ok::<(), AudioThreadError>(()),
            move |_: &mut (), command| {
                super::answer_project_or_capture::<Backend>(
                    &mut take,
                    48_000.0,
                    &mut capture,
                    &mut pending_capture,
                    command,
                );
            },
            new_render_liveness(),
        )
        .unwrap();
        for expected in [
            crate::ProjectTakeError::InputFailed,
            crate::ProjectTakeError::UnqualifiedClock,
        ] {
            let (result, receiver) = mpsc::channel();
            let active = Arc::new(AtomicBool::new(true));
            handle
                .request_project_take(crate::project_take::PendingProjectTake {
                    request: crate::project_take::PendingRequest::Legacy(
                        crate::ProjectTakeRequest {
                            first_frame: 0,
                            frame_count: 1,
                            endpoints: vec![crate::ProjectTakeEndpoint {
                                endpoint: "first".into(),
                                left: 0,
                                right: 1,
                            }],
                        },
                    ),
                    engine_epoch: 1,
                    result,
                    cancel: Arc::new(AtomicBool::new(false)),
                    active: Arc::clone(&active),
                    deadline: std::time::Instant::now() + Duration::from_secs(1),
                })
                .unwrap();
            assert_eq!(
                receiver.recv_timeout(Duration::from_secs(1)).unwrap(),
                Err(expected)
            );
            assert!(!active.load(Ordering::Acquire));
        }
        let (done, received) = mpsc::channel();
        handle
            .owner_tx
            .send(super::OwnerCommand::Barrier(done))
            .unwrap();
        received.recv_timeout(Duration::from_secs(1)).unwrap();
        drop(handle);
    }

    #[test]
    fn project_ticket_deadline_waits_for_stream_stop_acknowledgement() {
        use crate::device::{
            CaptureFn, InputBackend, InputOpenRefusal, InputOpenRequest, NegotiatedInput,
            OpenInput, SourceQualification, StreamErrorFn,
        };
        use std::sync::{Mutex, OnceLock};
        struct StopGate {
            entered: mpsc::Sender<()>,
            release: mpsc::Receiver<()>,
        }
        static GATE: OnceLock<Mutex<Option<StopGate>>> = OnceLock::new();
        struct Stream(StopGate);
        impl Drop for Stream {
            fn drop(&mut self) {
                let _ = self.0.entered.send(());
                let _ = self.0.release.recv_timeout(Duration::from_secs(5));
            }
        }
        struct Open {
            epoch: u64,
            gate: StopGate,
        }
        impl OpenInput for Open {
            type Stream = Stream;
            fn negotiated(&self) -> NegotiatedInput {
                NegotiatedInput {
                    sample_rate: 48_000.0,
                    channels: 2,
                    period_frames: 64,
                }
            }
            fn qualification(&self) -> Option<SourceQualification> {
                Some(SourceQualification {
                    domain_id: 1,
                    engine_epoch: self.epoch,
                    stream_epoch: 1,
                    source_anchor_frame: 0,
                    engine_anchor_frame: 0,
                    valid: true,
                })
            }
            fn start(self, _: CaptureFn, _: StreamErrorFn) -> Result<Stream, InputOpenRefusal> {
                Ok(Stream(self.gate))
            }
        }
        struct Backend;
        impl InputBackend for Backend {
            type Open = Open;
            fn open_default_input(_: InputOpenRequest) -> Result<Open, InputOpenRefusal> {
                Err(InputOpenRefusal::NoDefaultInputDevice)
            }
            fn open_project_input(
                _: InputOpenRequest,
                _: &str,
                epoch: u64,
            ) -> Result<Open, InputOpenRefusal> {
                let gate = GATE
                    .get()
                    .unwrap()
                    .lock()
                    .unwrap()
                    .take()
                    .ok_or(InputOpenRefusal::UnqualifiedClock)?;
                Ok(Open { epoch, gate })
            }
        }
        struct Release(Option<mpsc::Sender<()>>);
        impl Drop for Release {
            fn drop(&mut self) {
                if let Some(tx) = self.0.take() {
                    let _ = tx.send(());
                }
            }
        }
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        *GATE.get_or_init(|| Mutex::new(None)).lock().unwrap() = Some(StopGate {
            entered: entered_tx,
            release: release_rx,
        });
        let mut release = Release(Some(release_tx));
        let mut take = None;
        let mut capture = None;
        let mut pending_capture = None;
        let owner = spawn_owned_audio_stream(
            || Ok::<(), AudioThreadError>(()),
            move |_: &mut (), command| {
                let starting = matches!(command, super::OwnerCommand::StartProjectTake(_));
                super::answer_project_or_capture::<Backend>(
                    &mut take,
                    48_000.0,
                    &mut capture,
                    &mut pending_capture,
                    command,
                );
                if let Some(take) = take.as_mut().filter(|_| starting) {
                    take.expire_for_test();
                }
            },
            new_render_liveness(),
        )
        .unwrap();
        let (mut engine, _commands, _retired) =
            crate::engine_handle_for_command_capture(8).unwrap();
        engine.audio_thread = owner;
        let ticket = engine
            .request_project_take(crate::ProjectTakeRequest {
                first_frame: 0,
                frame_count: 1,
                endpoints: vec![crate::ProjectTakeEndpoint {
                    endpoint: "first".into(),
                    left: 0,
                    right: 1,
                }],
            })
            .unwrap();
        let entered = entered_rx.recv_timeout(Duration::from_secs(2));
        let (answer_tx, answer_rx) = mpsc::channel();
        let waiter = thread::spawn(move || {
            let _ = answer_tx.send(ticket.wait());
        });
        let before_release = answer_rx.recv_timeout(Duration::from_secs(1));
        drop(release.0.take());
        let after_release = match before_release.as_ref() {
            Ok(_) => None,
            Err(_) => answer_rx.recv_timeout(Duration::from_secs(2)).ok(),
        };
        if before_release.is_err() && after_release.is_none() {
            drop(engine);
            let _ = waiter.join();
            panic!("owner did not send a terminal after stream release");
        }
        waiter.join().unwrap();
        let successor_ticket = engine
            .request_project_take(crate::ProjectTakeRequest {
                first_frame: 0,
                frame_count: 1,
                endpoints: vec![crate::ProjectTakeEndpoint {
                    endpoint: "first".into(),
                    left: 0,
                    right: 1,
                }],
            })
            .unwrap();
        let (successor_tx, successor_rx) = mpsc::channel();
        let successor_thread = thread::spawn(move || {
            let _ = successor_tx.send(successor_ticket.wait());
        });
        let successor = successor_rx.recv_timeout(Duration::from_secs(2));
        drop(engine);
        successor_thread.join().unwrap();
        assert!(entered.is_ok(), "fixture stream must reach stop barrier");
        assert!(
            before_release.is_err(),
            "ticket returned {before_release:?} before stream stop acknowledgement"
        );
        assert_eq!(after_release, Some(Err(crate::ProjectTakeError::Deadline)));
        assert_eq!(
            successor,
            Ok(Err(crate::ProjectTakeError::UnqualifiedClock))
        );
    }

    /// Poll `condition` every millisecond up to `timeout`, returning whether
    /// it was ever seen true. Used only to observe the liveness thread from
    /// outside without coupling the test to its poll cadence.
    fn wait_until(timeout: Duration, mut condition: impl FnMut() -> bool) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if condition() {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(1));
        }
    }
}

/// The native input path, driven through the production render callback.
///
/// [`DeviceRenderer::render`] is where a capture ring becomes a block on the
/// scheduler's input bus, so these drive that method with a device buffer of
/// their own and a feed handed over exactly as the capture side hands one over.
#[cfg(test)]
mod capture_render_tests {
    use super::{
        capture_feed_channel, CaptureFeed, CaptureFeedSender, DeviceRenderer, MAX_CALLBACK_FRAMES,
    };
    use crate::capture::{capture_ring, target_depth_frames, CaptureRingWriter, CaptureShape};
    use crate::midi::diagnostics::{
        active_midi_rt_diagnostics_channel, ActiveMidiRtDiagnosticsReader,
        ActiveMidiRtDiagnosticsSnapshot,
    };
    use crate::plugin_slot::{CaptureInputBlock, NativePlugin};
    use crate::scheduler::{
        graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler,
        GraphCommand, RetiredGraphObjects,
    };
    use crate::timeline::timeline_rt_diagnostics_channel;
    use rtrb::{Consumer, Producer, RingBuffer};
    use std::any::Any;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    const SAMPLE_RATE: f32 = 48_000.0;
    const OUTPUT_CHANNELS: usize = 2;
    const COMMAND_CAPACITY: usize = 32;
    const CONSUMER_ID: usize = 77;
    /// What the fake input device delivers, and what the render callback asks
    /// for — deliberately different, because they are two devices' periods.
    const DEVICE_BLOCK: usize = 128;
    const CALLBACK_FRAMES: usize = 512;
    /// Enough blocks to carry the ring past the depth this cadence settles at
    /// and leave a few whole reads behind it.
    const BLOCKS_AT_START: usize = 16;

    /// One delivered block, copied out of the borrowed one the callback hands
    /// over.
    struct RecordedCapture {
        left: Vec<f32>,
        right: Vec<f32>,
        frames: usize,
        served: bool,
        latency_frames: usize,
        position_frames: u64,
    }

    struct CaptureRecordingPlugin {
        recorded: Arc<Mutex<Vec<RecordedCapture>>>,
    }

    impl NativePlugin for CaptureRecordingPlugin {
        fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

        fn process_capture_input(&mut self, block: CaptureInputBlock<'_>) {
            self.recorded
                .lock()
                .expect("capture record lock")
                .push(RecordedCapture {
                    left: block.left.to_vec(),
                    right: block.right.to_vec(),
                    frames: block.frames,
                    served: block.served,
                    latency_frames: block.latency_frames,
                    position_frames: block.position_frames,
                });
        }

        fn name(&self) -> &str {
            "capture-recording-plugin"
        }

        fn as_any(&self) -> &dyn Any {
            self
        }

        fn as_any_mut(&mut self) -> &mut dyn Any {
            self
        }
    }

    /// The render callback plus every end a test needs to drive it: commands
    /// in, retirements out, one capture feed to hand over, diagnostics back.
    struct RenderHarness {
        command_tx: Producer<GraphCommand>,
        retired_rx: Consumer<RetiredGraphObjects>,
        feed_tx: CaptureFeedSender,
        renderer: DeviceRenderer,
        diagnostics: ActiveMidiRtDiagnosticsReader,
        callbacks_rendered: Arc<AtomicU64>,
    }

    impl RenderHarness {
        fn new() -> Self {
            let (command_tx, command_rx) = RingBuffer::new(COMMAND_CAPACITY);
            let (retired_tx, retired_rx) = RingBuffer::new(COMMAND_CAPACITY + 1);
            let (midi_diagnostics_tx, diagnostics) = active_midi_rt_diagnostics_channel();
            let (timeline_diagnostics_tx, _timeline_reader) = timeline_rt_diagnostics_channel();
            let (graph_progress_tx, _progress_reader) = graph_progress_channel();
            let (transport_position_tx, _position_reader) = transport_position_channel();
            let (meter_tx, _meter_reader) = meter_channel();
            let scheduler = AudioScheduler::with_rt_diagnostics(
                command_rx,
                retired_tx,
                SAMPLE_RATE,
                midi_diagnostics_tx,
                timeline_diagnostics_tx,
                graph_progress_tx,
                transport_position_tx,
                meter_tx,
            );
            let (feed_tx, feed_rx) = capture_feed_channel();
            let callbacks_rendered = Arc::new(AtomicU64::new(0));
            Self {
                command_tx,
                retired_rx,
                feed_tx,
                renderer: DeviceRenderer::new(
                    scheduler,
                    feed_rx,
                    Arc::clone(&callbacks_rendered),
                    Arc::new(AtomicUsize::new(0)),
                    Arc::new(AtomicUsize::new(0)),
                    crate::capture_clock::CaptureClock::new(),
                    SAMPLE_RATE,
                ),
                diagnostics,
                callbacks_rendered,
            }
        }

        fn send(&mut self, command: GraphCommand) {
            self.command_tx
                .push(command)
                .map_err(|_| "the command ring should hold this test's batch")
                .expect("push");
        }

        fn register_consumer(&mut self, plugin: Box<dyn NativePlugin>) {
            self.send(GraphCommand::AddPlugin(CONSUMER_ID, plugin, None));
            self.send(GraphCommand::RegisterCaptureConsumer(CONSUMER_ID));
        }

        fn render(&mut self, frames: usize) {
            let mut data = vec![0.0f32; frames * OUTPUT_CHANNELS];
            self.renderer.render(&mut data, OUTPUT_CHANNELS, 0);
            // This thread is both the command side and the render side, so
            // freeing here is safe and keeps the retirement ring moving.
            while self.retired_rx.pop().is_ok() {}
        }

        fn rt_diagnostics(&mut self) -> ActiveMidiRtDiagnosticsSnapshot {
            self.diagnostics.snapshot()
        }

        fn callbacks_rendered(&self) -> u64 {
            self.callbacks_rendered.load(Ordering::Relaxed)
        }
    }

    /// The one witness the owner thread's watchdog trusts: every call to
    /// `render` advances the counter, whatever the block asked it to do.
    /// Mutation: remove the `fetch_add` at the top of `DeviceRenderer::render`
    /// — this goes red at zero after two callbacks.
    #[test]
    fn a_render_callback_advances_the_liveness_counter() {
        let mut harness = RenderHarness::new();

        harness.render(CALLBACK_FRAMES);
        harness.render(CALLBACK_FRAMES);

        assert_eq!(harness.callbacks_rendered(), 2);
    }

    /// One callback with a probe on the master chain and a rolling transport,
    /// returning what the probe saw inside its process call.
    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    fn render_one_callback_through_a_register_probe(
    ) -> crate::float_mode::test_support::ControlRegisterReadings {
        use crate::device::OutputTiming;
        use crate::float_mode::test_support::control_register_probe;
        use crate::plugin_slot::TransportState;

        let mut harness = RenderHarness::new();
        let (probe, readings) = control_register_probe();
        harness.send(GraphCommand::AddPlugin(CONSUMER_ID, Box::new(probe), None));
        harness.send(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }));
        let mut data = vec![0.0f32; CALLBACK_FRAMES * OUTPUT_CHANNELS];
        harness.renderer.render_with_timing(
            &mut data,
            OUTPUT_CHANNELS,
            OutputTiming {
                output_path_frames: 0,
                presentation_end: None,
            },
        );
        while harness.retired_rx.pop().is_ok() {}
        assert!(
            readings.calls() > 0,
            "the probe must have processed a block"
        );
        readings
    }

    /// Mutation: remove the `FlushDenormals` guard at the top of
    /// `render_with_timing` — the reading inside the plugin loses the bits.
    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    #[test]
    fn the_render_callback_flushes_denormals_and_restores_the_thread_register() {
        use crate::float_mode::test_support::{
            clear_flush_bits, control_bits, read_control, write, FLUSH,
        };

        let original = clear_flush_bits();
        let before = read_control();

        let readings = render_one_callback_through_a_register_probe();

        assert_eq!(
            control_bits(readings.last_seen()),
            before | FLUSH,
            "the plugin must process with only the flush bits added to the prior control value"
        );
        assert_eq!(
            read_control(),
            before,
            "the callback restores the thread's register"
        );
        write(original);
    }

    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    #[test]
    fn the_render_callback_leaves_a_thread_already_flushing_flushing() {
        use crate::float_mode::test_support::{
            control_bits, read_control, set_flush_bits, write, FLUSH,
        };

        let original = set_flush_bits();
        let before = read_control();

        let readings = render_one_callback_through_a_register_probe();

        assert_eq!(control_bits(readings.last_seen()), before | FLUSH);
        assert_eq!(
            read_control(),
            before,
            "restore puts back the prior value, set bits included"
        );
        write(original);
    }

    /// A feed on a ring nothing has written yet, plus the writer that stands
    /// in for the device's capture callback.
    fn capture_feed(channels: usize) -> (CaptureRingWriter, CaptureFeed) {
        let (writer, reader) = capture_ring(
            CaptureShape {
                input_block_ceiling: MAX_CALLBACK_FRAMES,
                output_read_ceiling: MAX_CALLBACK_FRAMES,
                channels,
            },
            Arc::new(AtomicUsize::new(0)),
        );
        (writer, CaptureFeed::new(reader, channels))
    }

    fn fill_monitor_feed() -> (CaptureFeed, CaptureRingWriter, usize) {
        let (mut recorder, mut feed) = capture_feed(OUTPUT_CHANNELS);
        let (mut monitor, monitor_feed) = capture_feed(OUTPUT_CHANNELS);
        write_blocks(&mut recorder, OUTPUT_CHANNELS, BLOCKS_AT_START);
        write_monitor_blocks(&mut monitor, OUTPUT_CHANNELS, BLOCKS_AT_START);
        feed.monitor_reader = Some(monitor_feed.reader);
        (
            feed,
            monitor,
            BLOCKS_AT_START * DEVICE_BLOCK - CALLBACK_FRAMES,
        )
    }

    /// The device's own sample for one channel of one absolute frame. Distinct
    /// per channel and per frame, so a deinterleave that crossed the two or
    /// slipped a frame is visible rather than plausible.
    fn device_sample(frame: usize, channel: usize) -> f32 {
        (frame + 1) as f32 * if channel == 0 { 1.0 } else { -1.0 }
    }

    /// Write what a running device would have written by the time the first
    /// render callback arrives.
    fn write_blocks(writer: &mut CaptureRingWriter, channels: usize, blocks: usize) {
        let mut frame = 0;
        for _ in 0..blocks {
            let mut block = Vec::with_capacity(DEVICE_BLOCK * channels);
            for _ in 0..DEVICE_BLOCK {
                for channel in 0..channels {
                    block.push(device_sample(frame, channel));
                }
                frame += 1;
            }
            writer.write_block(&block, channels);
        }
    }

    fn write_monitor_blocks(writer: &mut CaptureRingWriter, channels: usize, blocks: usize) {
        let mut frame = 0;
        for _ in 0..blocks {
            let mut block = Vec::with_capacity(DEVICE_BLOCK * channels);
            for _ in 0..DEVICE_BLOCK {
                for channel in 0..channels {
                    block.push(device_sample(frame, channel));
                }
                frame += 1;
            }
            writer.write_monitor_block(&block, channels);
        }
    }

    fn expected_channel(channel: usize) -> Vec<f32> {
        (0..CALLBACK_FRAMES)
            .map(|frame| device_sample(frame, channel))
            .collect()
    }

    #[test]
    fn monitored_capture_reaches_the_stopped_track_rack_once() {
        use crate::scheduler::PluginCore;
        use crate::timeline::{BuiltinParamName, ChainEntry, DeviceKind, TimelineTrack};

        let mut harness = RenderHarness::new();
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
        harness.send(GraphCommand::SetTrackInputMonitoring(1, true));
        let gain = BuiltinParamName::parse("gain_db").unwrap();
        harness.send(GraphCommand::AddEffect(
            19,
            PluginCore::stock_gain_with_patch(&[(gain, 20.0)]),
            None,
        ));
        harness.send(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry: ChainEntry {
                effect_id: 19,
                kind: DeviceKind::Effect,
            },
            index: 0,
            hold: None,
        });

        let (feed, mut monitor, newest_block_start) = fill_monitor_feed();
        harness.feed_tx.write(Some(feed));
        let mut output = [0.0; 2 * CALLBACK_FRAMES];
        assert_no_alloc::assert_no_alloc(|| {
            harness.renderer.render(&mut output, OUTPUT_CHANNELS, 0)
        });
        for (index, frame) in output.as_chunks::<2>().0.iter().enumerate() {
            assert_eq!(
                *frame,
                [
                    10.0 * device_sample(newest_block_start + index, 0),
                    10.0 * device_sample(newest_block_start + index, 1)
                ],
                "monitor frame {index} must pass through Gain exactly once"
            );
        }

        harness.send(GraphCommand::SetTrackInputMonitoring(1, false));
        write_monitor_blocks(
            &mut monitor,
            OUTPUT_CHANNELS,
            CALLBACK_FRAMES / DEVICE_BLOCK,
        );
        assert_no_alloc::assert_no_alloc(|| {
            harness.renderer.render(&mut output, OUTPUT_CHANNELS, 0)
        });
        assert_eq!(output, [0.0; 2 * CALLBACK_FRAMES]);
    }

    #[test]
    fn monitored_capture_keeps_its_device_position_across_a_loop_wrap() {
        use crate::timeline::TimelineTrack;
        use crate::transport_map::LoopRegion;

        let mut harness = RenderHarness::new();
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
        harness.send(GraphCommand::SetTrackInputMonitoring(1, true));
        harness.send(GraphCommand::SetLoopRegion(LoopRegion {
            enabled: true,
            start_frame: 0,
            end_frame: 512,
        }));
        harness.send(GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 256.0 / f64::from(SAMPLE_RATE),
        });
        harness.send(GraphCommand::SeekFrames(256));

        let (feed, _monitor, newest_block_start) = fill_monitor_feed();
        harness.feed_tx.write(Some(feed));
        let mut output = [0.0; 2 * CALLBACK_FRAMES];
        assert_no_alloc::assert_no_alloc(|| {
            harness.renderer.render(&mut output, OUTPUT_CHANNELS, 0)
        });
        assert_eq!(
            harness.renderer.scheduler.playhead_frames(),
            256,
            "the test must exercise a wrapped timeline span"
        );
        for (index, frame) in output.as_chunks::<2>().0.iter().enumerate() {
            assert_eq!(
                *frame,
                [
                    device_sample(newest_block_start + index, 0),
                    device_sample(newest_block_start + index, 1),
                ],
                "capture frame {index} must remain in device order"
            );
        }
    }

    #[test]
    fn monitored_track_bypasses_route_delay_while_keeping_bus_and_sibling_depth() {
        use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
        use crate::scheduler::PluginCore;
        use crate::timeline::{ChainEntry, DeviceKind, SendTap, TimelineBus, TimelineTrack};

        const LATENCY_FRAMES: usize = 288;
        let mut harness = RenderHarness::new();
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
        harness.send(GraphCommand::AddBus(TimelineBus::new(10)));
        harness.send(GraphCommand::AddEffect(
            20,
            PluginCore::stock_gain_with_patch(&[]),
            None,
        ));
        harness.send(GraphCommand::SetEffectLatency {
            effect_id: 20,
            latency_frames: LATENCY_FRAMES,
            dry_delay: CompensationDelay::for_latency(LATENCY_FRAMES),
        });
        harness.send(GraphCommand::InsertBusDevice {
            bus_id: 10,
            entry: ChainEntry {
                effect_id: 20,
                kind: DeviceKind::Effect,
            },
            index: 0,
            hold: None,
        });
        harness.send(GraphCommand::AddEffect(
            21,
            PluginCore::stock_gain_with_patch(&[]),
            None,
        ));
        harness.send(GraphCommand::SetEffectLatency {
            effect_id: 21,
            latency_frames: LATENCY_FRAMES,
            dry_delay: CompensationDelay::for_latency(LATENCY_FRAMES),
        });
        harness.send(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry: ChainEntry {
                effect_id: 21,
                kind: DeviceKind::Effect,
            },
            index: 0,
            hold: None,
        });
        harness.send(GraphCommand::AddSend {
            track_id: 2,
            bus_id: 10,
            tap: SendTap::PostFader,
            level: 1.0,
            delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
        });
        harness.send(GraphCommand::AddSend {
            track_id: 1,
            bus_id: 10,
            tap: SendTap::PostFader,
            level: 1.0,
            delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
        });
        harness.send(GraphCommand::SetTrackInputMonitoring(2, true));

        let (feed, mut monitor, _newest_block_start) = fill_monitor_feed();
        harness.feed_tx.write(Some(feed));
        let mut output = [0.0; 2 * CALLBACK_FRAMES];
        assert_no_alloc::assert_no_alloc(|| {
            harness.renderer.render(&mut output, OUTPUT_CHANNELS, 0)
        });
        assert!(
            output.iter().any(|sample| *sample != 0.0),
            "monitored live input must render audibly inside the assert_no_alloc guard"
        );

        assert!(GraphCommand::SetTrackInputMonitoring(2, true).dirties_compensation());
        assert!(GraphCommand::ReleaseTrackInputCarrier(2).dirties_compensation());
        let timeline = harness.renderer.scheduler.timeline();
        let monitored = timeline.track(2).expect("track 2 present");
        let sibling = timeline.track(1).expect("track 1 present");
        assert_eq!(monitored.output_delay_frames(), 0);
        assert_eq!(monitored.send_delay_frames(10), Some(0));
        assert_eq!(sibling.output_delay_frames(), LATENCY_FRAMES);
        assert_eq!(sibling.send_delay_frames(10), Some(0));
        assert_eq!(
            timeline.master_summing_depth(),
            2 * LATENCY_FRAMES,
            "sibling through latent bus keeps full summing depth"
        );

        harness.send(GraphCommand::SetTrackInputMonitoring(2, false));
        write_monitor_blocks(
            &mut monitor,
            OUTPUT_CHANNELS,
            CALLBACK_FRAMES / DEVICE_BLOCK,
        );
        assert_no_alloc::assert_no_alloc(|| {
            harness.renderer.render(&mut output, OUTPUT_CHANNELS, 0)
        });
        let timeline = harness.renderer.scheduler.timeline();
        assert_eq!(
            timeline
                .track(2)
                .expect("track 2 present")
                .output_delay_frames(),
            2 * LATENCY_FRAMES
        );
        assert_eq!(
            timeline
                .track(2)
                .expect("track 2 present")
                .send_delay_frames(10),
            Some(LATENCY_FRAMES)
        );
    }

    /// No input device is not a gap. A renderer with no feed must deliver
    /// nothing at all, rather than delivering silence a recorder would write
    /// as a dropout for the life of the session.
    #[test]
    fn a_renderer_with_no_feed_delivers_no_capture_block_at_all() {
        let mut harness = RenderHarness::new();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        harness.register_consumer(Box::new(CaptureRecordingPlugin {
            recorded: Arc::clone(&recorded),
        }));

        for _ in 0..4 {
            harness.render(CALLBACK_FRAMES);
        }

        assert!(
            recorded.lock().expect("capture record lock").is_empty(),
            "a registered consumer must hear nothing while no device feeds one"
        );
        let diagnostics = harness.rt_diagnostics();
        assert_eq!(
            diagnostics.capture_input_underruns, 0,
            "an engine with no input device suffers no capture shortfall"
        );
        assert_eq!(diagnostics.capture_blocks_dropped, 0);
    }

    /// The handoff, end to end: the feed arrives after the renderer is already
    /// inside its stream, and the very next callback delivers the audio the
    /// device wrote — deinterleaved, with the ring's own settled latency.
    #[test]
    fn a_feed_pushed_after_the_renderer_was_built_reaches_the_consumer_next_callback() {
        let mut harness = RenderHarness::new();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        harness.register_consumer(Box::new(CaptureRecordingPlugin {
            recorded: Arc::clone(&recorded),
        }));
        harness.render(CALLBACK_FRAMES);
        assert!(recorded.lock().expect("capture record lock").is_empty());

        let (mut writer, feed) = capture_feed(OUTPUT_CHANNELS);
        write_blocks(&mut writer, OUTPUT_CHANNELS, BLOCKS_AT_START);
        harness.feed_tx.write(Some(feed));

        harness.render(CALLBACK_FRAMES);

        let recorded = recorded.lock().expect("capture record lock");
        assert_eq!(recorded.len(), 1, "one callback delivers one chunk");
        assert!(recorded[0].served);
        assert_eq!(recorded[0].frames, CALLBACK_FRAMES);
        assert_eq!(recorded[0].position_frames, 0);
        assert_eq!(
            recorded[0].latency_frames,
            DEVICE_BLOCK + target_depth_frames(DEVICE_BLOCK, CALLBACK_FRAMES),
            "the block carries the figure the ring settled at, for the take offset"
        );
        assert_eq!(recorded[0].left, expected_channel(0));
        assert_eq!(recorded[0].right, expected_channel(1));
    }

    /// A stereo device's channels reach the sides they belong to. Crossed or
    /// slipped, a take records with its image reversed and nothing says so.
    #[test]
    fn a_stereo_input_maps_channel_zero_to_left_and_channel_one_to_right() {
        let mut harness = RenderHarness::new();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        harness.register_consumer(Box::new(CaptureRecordingPlugin {
            recorded: Arc::clone(&recorded),
        }));
        let (mut writer, feed) = capture_feed(2);
        write_blocks(&mut writer, 2, BLOCKS_AT_START);
        harness.feed_tx.write(Some(feed));

        harness.render(CALLBACK_FRAMES);

        let recorded = recorded.lock().expect("capture record lock");
        assert_eq!(recorded[0].left, expected_channel(0));
        assert_eq!(recorded[0].right, expected_channel(1));
        assert_ne!(
            recorded[0].left, recorded[0].right,
            "a stereo device's two channels must not arrive as one"
        );
    }

    /// A mono interface records to both sides, the way every DAW treats a
    /// mono source on a stereo recorder. Left alone, a single-input interface
    /// would record takes that exist only on the left.
    #[test]
    fn a_mono_input_duplicates_its_one_channel_into_both_sides() {
        let mut harness = RenderHarness::new();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        harness.register_consumer(Box::new(CaptureRecordingPlugin {
            recorded: Arc::clone(&recorded),
        }));
        let (mut writer, feed) = capture_feed(1);
        write_blocks(&mut writer, 1, BLOCKS_AT_START);
        harness.feed_tx.write(Some(feed));

        harness.render(CALLBACK_FRAMES);

        let recorded = recorded.lock().expect("capture record lock");
        assert!(recorded[0].served);
        assert_eq!(recorded[0].left, expected_channel(0));
        assert_eq!(
            recorded[0].right, recorded[0].left,
            "a mono device's one channel has to reach both sides"
        );
    }

    /// The capture position is a timeline, so it counts every chunk the feed
    /// was asked for — including the ones the ring could not serve. A counter
    /// that skipped a starved chunk would let a recorder splice across the
    /// gap and place everything after it early by the length of the dropout.
    #[test]
    fn the_capture_position_advances_on_served_and_starved_chunks_alike() {
        const CALLBACKS: usize = 8;

        let mut harness = RenderHarness::new();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        harness.register_consumer(Box::new(CaptureRecordingPlugin {
            recorded: Arc::clone(&recorded),
        }));
        // Written once and never topped up, so the ring serves a few reads and
        // then starves while the callbacks keep coming.
        let (mut writer, feed) = capture_feed(OUTPUT_CHANNELS);
        write_blocks(&mut writer, OUTPUT_CHANNELS, BLOCKS_AT_START);
        harness.feed_tx.write(Some(feed));

        for _ in 0..CALLBACKS {
            harness.render(CALLBACK_FRAMES);
        }

        let recorded = recorded.lock().expect("capture record lock");
        assert_eq!(recorded.len(), CALLBACKS);
        for (index, block) in recorded.iter().enumerate() {
            assert_eq!(
                block.position_frames,
                (index * CALLBACK_FRAMES) as u64,
                "chunk {index} broke the capture timeline"
            );
        }
        let starved = recorded.iter().filter(|block| !block.served).count();
        assert!(
            starved > 0 && starved < CALLBACKS,
            "this cadence has to serve some chunks and starve on others, not one or the other"
        );
        for block in recorded.iter().filter(|block| !block.served) {
            assert!(
                block.left.iter().all(|sample| *sample == 0.0)
                    && block.right.iter().all(|sample| *sample == 0.0),
                "a starved chunk is silence, never the samples of the one before it"
            );
        }
        assert_eq!(
            harness.rt_diagnostics().capture_input_underruns,
            starved as u64
        );
    }

    /// The allocation guard for the capture path inside the render callback.
    ///
    /// The interceptor is installed as the test binary's global allocator by
    /// the scheduler's own guards and exists only in debug builds
    /// (`assert_no_alloc`'s `disable_release` feature is on by default), which
    /// is why this module is `#[cfg(debug_assertions)]`.
    #[cfg(debug_assertions)]
    mod capture_render_alloc_guards {
        use super::*;
        use assert_no_alloc::assert_no_alloc;

        struct CaptureCountingPlugin {
            blocks: Arc<AtomicUsize>,
            served: Arc<AtomicUsize>,
        }

        impl NativePlugin for CaptureCountingPlugin {
            fn process_audio(
                &mut self,
                _left: &mut [f32],
                _right: &mut [f32],
                _num_samples: usize,
            ) {
            }

            fn process_capture_input(&mut self, block: CaptureInputBlock<'_>) {
                self.blocks.fetch_add(1, Ordering::Relaxed);
                if block.served {
                    self.served.fetch_add(1, Ordering::Relaxed);
                }
            }

            fn name(&self) -> &str {
                "capture-counting-plugin"
            }

            fn as_any(&self) -> &dyn Any {
                self
            }

            fn as_any_mut(&mut self) -> &mut dyn Any {
                self
            }
        }

        #[test]
        fn capture_replacement_waits_for_retirement_room_without_allocating_or_freeing() {
            let mut harness = RenderHarness::new();
            let (mut retired_tx, mut retired_rx) = RingBuffer::new(1);
            let (_writer, sentinel) = capture_feed(1);
            retired_tx.push(sentinel).unwrap();
            harness.renderer.retired_capture_tx = Some(retired_tx);
            let (_first_writer, mut first) = capture_feed(1);
            let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
            let retired_lifetime = Arc::downgrade(&alive);
            first.active = Some(alive);
            let (drop_tx, drop_rx) = std::sync::mpsc::channel();
            first.drop_notice = Some(super::super::CaptureFeedDropNotice(drop_tx));
            let first_address = first.left.as_ptr();
            harness.renderer.capture_feed = Some(first);
            let (mut second_writer, second) = capture_feed(2);
            write_blocks(&mut second_writer, 2, BLOCKS_AT_START);
            let second_address = second.left.as_ptr();
            harness.feed_tx.write(Some(second));
            let mut data = [0.0; CALLBACK_FRAMES * OUTPUT_CHANNELS];
            assert_no_alloc(|| harness.renderer.render(&mut data, OUTPUT_CHANNELS, 0));
            assert_eq!(
                harness
                    .renderer
                    .capture_feed
                    .as_ref()
                    .unwrap()
                    .left
                    .as_ptr(),
                first_address
            );
            assert_eq!(
                usize::from(harness.renderer.capture_rx.updated()),
                1,
                "new feed stays queued under pressure"
            );
            drop(retired_rx.pop().unwrap());
            assert_no_alloc(|| harness.renderer.render(&mut data, OUTPUT_CHANNELS, 0));
            assert_eq!(
                harness
                    .renderer
                    .capture_feed
                    .as_ref()
                    .unwrap()
                    .left
                    .as_ptr(),
                second_address
            );
            assert!(
                harness.renderer.capture_feed.as_ref().unwrap().left[0] > 0.0,
                "replacement serves its own capture"
            );
            assert!(
                retired_lifetime.upgrade().is_some(),
                "old buffers are still owned by retirement ring"
            );
            let (shutdown, _adoption) =
                super::super::spawn_retirement_reclaimer(retired_rx).unwrap();
            let dropped_on = drop_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("production reclaimer frees old feed");
            assert_ne!(dropped_on, std::thread::current().id());
            drop(shutdown);
            assert!(
                retired_lifetime.upgrade().is_none(),
                "old feed is freed off callback"
            );
        }

        #[test]
        fn the_render_callback_with_a_feed_allocates_nothing() {
            const CALLBACKS: usize = 8;

            let mut harness = RenderHarness::new();
            let blocks = Arc::new(AtomicUsize::new(0));
            let served = Arc::new(AtomicUsize::new(0));
            harness.register_consumer(Box::new(CaptureCountingPlugin {
                blocks: Arc::clone(&blocks),
                served: Arc::clone(&served),
            }));
            let (mut writer, feed) = capture_feed(OUTPUT_CHANNELS);
            write_blocks(&mut writer, OUTPUT_CHANNELS, BLOCKS_AT_START);
            harness.feed_tx.write(Some(feed));
            // Sized outside, the way a device buffer is: the callback is what
            // is under test, not the buffer it is handed.
            let mut data = vec![0.0f32; CALLBACK_FRAMES * OUTPUT_CHANNELS];

            assert_no_alloc(|| {
                // Every arm of the path: the drain that registers the
                // consumer, the pop that adopts the feed, the served read and
                // its deinterleave, the delivery, and the starved reads after
                // the ring runs dry.
                for _ in 0..CALLBACKS {
                    harness.renderer.render(&mut data, OUTPUT_CHANNELS, 0);
                }
            });

            assert_eq!(blocks.load(Ordering::Relaxed), CALLBACKS);
            let served = served.load(Ordering::Relaxed);
            assert!(
                served > 0 && served < CALLBACKS,
                "the guarded run has to cover both the served and the starved arm"
            );
            while harness.retired_rx.pop().is_ok() {}
        }
    }
}

/// What the device is handed, driven through the production render callback.
///
/// [`DeviceRenderer::render`] is the callback the device seam carries. The
/// shadow gate is applied there and nowhere else, and the master meter
/// measures the same buffer that gate decides the contents of, so both are
/// properties of this one method — these drive it directly with a device
/// buffer of their own rather than a device.
#[cfg(test)]
mod device_output_tests {
    use super::DeviceRenderer;
    use crate::midi::diagnostics::active_midi_rt_diagnostics_channel;
    use crate::plugin_slot::TransportState;
    use crate::scheduler::{
        graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler,
        GraphCommand, GraphProgressReader, GraphProgressSnapshot, MeterReader, RetiredGraphObjects,
        PEAK_HOLD_RELEASES_PER_SECOND,
    };
    use crate::timeline::{
        timeline_rt_diagnostics_channel, AutomationEvent, AutomationTarget, AutomationWrite,
        ClipPlacement, ClipPlayback, RampShape, TimelineClip, TimelineTrack,
    };
    use crate::transport_map::{LoopRegion, MIN_LOOP_FRAMES};
    use rtrb::{Consumer, Producer, RingBuffer};
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use std::sync::Arc;

    const SAMPLE_RATE: f32 = 48_000.0;
    const DEVICE_CHANNELS: usize = 2;
    /// Left channel sample: subtle to catch one-channel folds.
    const LEFT_SAMPLE: f32 = 0.5;
    /// Right channel sample: louder and negative to catch averaging and missing abs().
    const RIGHT_SAMPLE: f32 = -0.75;
    /// The true peak across both channels: the magnitude the meter must report.
    const MATERIAL_PEAK: f32 = 0.75;
    const COMMAND_CAPACITY: usize = 32;

    /// How long a peak stands before a quieter callback replaces it, derived
    /// the way the scheduler derives it so the bracket below stays true when
    /// the release rate moves.
    fn peak_hold_frames() -> usize {
        (SAMPLE_RATE / PEAK_HOLD_RELEASES_PER_SECOND) as usize
    }

    /// The render callback plus the control side of its command ring.
    struct DeviceHarness {
        command_tx: Producer<GraphCommand>,
        retired_rx: Consumer<RetiredGraphObjects>,
        renderer: DeviceRenderer,
        progress: GraphProgressReader,
        position: crate::scheduler::TransportPositionReader,
        meter: MeterReader,
        output_buffer_frames: Arc<AtomicUsize>,
        output_path_frames: Arc<AtomicUsize>,
    }

    impl DeviceHarness {
        fn new() -> Self {
            let (command_tx, command_rx) = RingBuffer::new(COMMAND_CAPACITY);
            let (retired_tx, retired_rx) = RingBuffer::new(COMMAND_CAPACITY + 1);
            let (midi_diagnostics_tx, _midi_reader) = active_midi_rt_diagnostics_channel();
            let (timeline_diagnostics_tx, _timeline_reader) = timeline_rt_diagnostics_channel();
            let (graph_progress_tx, progress) = graph_progress_channel();
            let (transport_position_tx, position) = transport_position_channel();
            let (meter_tx, meter) = meter_channel();
            let scheduler = AudioScheduler::with_rt_diagnostics(
                command_rx,
                retired_tx,
                SAMPLE_RATE,
                midi_diagnostics_tx,
                timeline_diagnostics_tx,
                graph_progress_tx,
                transport_position_tx,
                meter_tx,
            );
            // No capture side: this module drives the monitor gate, and the
            // renderer with no feed delivers no input at all.
            let (_capture_feed_tx, capture_feed_rx) = super::capture_feed_channel();
            let output_buffer_frames = Arc::new(AtomicUsize::new(0));
            let output_path_frames = Arc::new(AtomicUsize::new(0));
            Self {
                command_tx,
                retired_rx,
                output_buffer_frames: Arc::clone(&output_buffer_frames),
                output_path_frames: Arc::clone(&output_path_frames),
                renderer: DeviceRenderer::new(
                    scheduler,
                    capture_feed_rx,
                    Arc::new(AtomicU64::new(0)),
                    output_buffer_frames,
                    output_path_frames,
                    crate::capture_clock::CaptureClock::new(),
                    SAMPLE_RATE,
                ),
                progress,
                position,
                meter,
            }
        }

        fn send(&mut self, command: GraphCommand) {
            self.command_tx
                .push(command)
                .map_err(|_| "the command ring should hold this test's batch")
                .expect("push");
        }

        /// One device callback of `frames`, returning the interleaved buffer
        /// the device would have played. The backend reports no output-path
        /// figure for this callback — see [`Self::render_with_path`] for a
        /// callback that does.
        fn render(&mut self, frames: usize) -> Vec<f32> {
            self.render_full(frames, DEVICE_CHANNELS, 0)
        }

        /// One device callback of `frames` on a device exposing `channels`
        /// channels, returning the interleaved buffer the device would have
        /// played.
        fn render_with_channels(&mut self, frames: usize, channels: usize) -> Vec<f32> {
            self.render_full(frames, channels, 0)
        }

        /// One device callback of `frames`, with the backend reporting
        /// `output_path_frames` as this callback's whole output-path figure —
        /// what [`DeviceRenderer::render`]'s `output_path_frames` argument
        /// carries in production.
        fn render_with_path(&mut self, frames: usize, output_path_frames: usize) -> Vec<f32> {
            self.render_full(frames, DEVICE_CHANNELS, output_path_frames)
        }

        fn render_full(
            &mut self,
            frames: usize,
            channels: usize,
            output_path_frames: usize,
        ) -> Vec<f32> {
            let mut data = vec![0.0f32; frames * channels];
            self.renderer
                .render(&mut data, channels, output_path_frames);
            // This thread is both the command side and the render side, so
            // freeing here is safe and keeps the retirement ring from
            // stalling the next drain.
            while self.retired_rx.pop().is_ok() {}
            data
        }

        /// The backend's whole output-path figure as of the most recent pair
        /// of agreeing callbacks — what a UI poll landing between callbacks
        /// would read off [`new_output_path_frames_slot`].
        fn output_path_frames(&self) -> usize {
            self.output_path_frames.load(Ordering::Relaxed)
        }

        /// The frames the last callback asked for — what a UI poll landing
        /// between callbacks would read off [`new_output_buffer_frames_slot`].
        fn output_buffer_frames(&self) -> usize {
            self.output_buffer_frames.load(Ordering::Relaxed)
        }

        fn progress(&mut self) -> GraphProgressSnapshot {
            self.progress.snapshot()
        }

        /// The master peak the last callback published — what a UI poll
        /// landing between callbacks would read.
        fn master_peak(&mut self) -> f32 {
            self.meter.snapshot().master_peak
        }

        /// The strip peak the last callback published for `track_id`, or
        /// `None` when the snapshot names no strip with that id.
        fn strip_peak(&mut self, track_id: usize) -> Option<f32> {
            self.meter
                .snapshot()
                .strips()
                .iter()
                .find(|strip| strip.track_id == track_id)
                .map(|strip| strip.peak)
        }

        /// How many strips the last callback published, for a caller proving
        /// a removed track's strip is gone rather than merely unreachable by
        /// id.
        fn strip_count(&mut self) -> usize {
            self.meter.snapshot().strips().len()
        }
    }

    #[path = "playback_window_tests.rs"]
    mod playback_window_tests;

    /// A track holding one clip with asymmetric material from frame zero —
    /// the smallest schedule whose device output is unmistakably non-zero.
    /// The left and right channels differ in magnitude and sign so that a
    /// fold missing either channel, dropping abs(), or averaging would
    /// produce a different peak than the true maximum.
    ///
    /// Takes its own track and clip id so a multi-track spec can put more
    /// than one strip on the master without colliding ids; unlike
    /// [`schedule_rolling_material`] it does not touch the transport, so a
    /// caller adding a second track onto an already-rolling schedule does
    /// not resend a command the first track already sent.
    fn schedule_rolling_material_on(
        harness: &mut DeviceHarness,
        track_id: usize,
        clip_id: usize,
        frames: usize,
    ) {
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
        harness.send(GraphCommand::AddClip(
            track_id,
            TimelineClip::new(
                clip_id,
                vec![LEFT_SAMPLE; frames].into(),
                vec![RIGHT_SAMPLE; frames].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: frames as u64,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ));
    }

    /// Track 1 with the rolling material, and a rolling transport.
    fn schedule_rolling_material(harness: &mut DeviceHarness, frames: usize) {
        schedule_rolling_material_on(harness, 1, 7, frames);
        harness.send(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }));
    }

    #[test]
    fn capture_clock_callback_dates_the_final_chunk_with_its_wrap_and_batch() {
        use crate::capture_clock::{CaptureClockQuality, PresentationTime};
        use crate::device::OutputTiming;
        use std::time::{Duration, Instant};
        let mut harness = DeviceHarness::new();
        let frames = super::MAX_CALLBACK_FRAMES + 512;
        harness.send(GraphCommand::BeginBatch { commands: 2 });
        harness.send(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }));
        harness.send(GraphCommand::SetLoopRegion(LoopRegion {
            enabled: true,
            start_frame: 0,
            end_frame: super::MAX_CALLBACK_FRAMES as u64,
        }));
        let presentation = PresentationTime {
            at: Instant::now() + Duration::from_secs(1),
            stream_epoch: 4,
            quality: CaptureClockQuality::Estimated,
            uncertainty_seconds: None,
        };
        let expected = harness
            .renderer
            .capture_clock
            .snapshot(presentation, f64::from(SAMPLE_RATE));
        let mut data = vec![0.0; frames * DEVICE_CHANNELS];
        harness.renderer.render_with_timing(
            &mut data,
            DEVICE_CHANNELS,
            OutputTiming {
                output_path_frames: 512,
                presentation_end: Some(presentation),
            },
        );
        let position = harness.position.snapshot();
        assert_eq!(position.playhead_frame, 512);
        assert_eq!(position.loop_wraps, 1);
        assert_eq!(position.batches_applied, 1);
        assert_eq!(position.capture_clock, expected);
        harness
            .renderer
            .render(&mut data[..512 * DEVICE_CHANNELS], DEVICE_CHANNELS, 0);
        assert!(
            harness.position.snapshot().capture_clock.is_none(),
            "an unavailable callback must not retain the preceding callback's date"
        );
        while harness.retired_rx.pop().is_ok() {}
    }

    /// The gate's whole claim, against the one schedule that proves both
    /// halves: the same commands sound at the device unshadowed, and write
    /// exact zeros shadowed. A gate that leaked would fail the second
    /// assertion; one that over-muted — silencing the render rather than the
    /// output — would fail the first.
    #[test]
    fn a_shadowed_monitor_writes_true_zeros_where_the_same_schedule_sounds() {
        const FRAMES: usize = 512;

        let mut audible = DeviceHarness::new();
        schedule_rolling_material(&mut audible, FRAMES);
        let heard = audible.render(FRAMES);

        let mut shadowed = DeviceHarness::new();
        schedule_rolling_material(&mut shadowed, FRAMES);
        shadowed.send(GraphCommand::SetMonitorShadow(true));
        let silent = shadowed.render(FRAMES);

        assert!(
            heard.iter().any(|sample| *sample != 0.0),
            "the unshadowed schedule must reach the device, or the silent half proves nothing"
        );
        assert_eq!(heard[0], LEFT_SAMPLE);
        assert!(
            silent.iter().all(|sample| *sample == 0.0),
            "a shadowed monitor writes true zeros, not a small gain"
        );
    }

    /// The cutover the gate exists to make possible: lifting the shadow on a
    /// rolling session restores the device output at the next block boundary,
    /// with no restart and no reschedule.
    #[test]
    fn lifting_the_shadow_restores_the_device_output_mid_session() {
        const FRAMES: usize = 512;

        let mut harness = DeviceHarness::new();
        schedule_rolling_material(&mut harness, FRAMES * 4);
        harness.send(GraphCommand::SetMonitorShadow(true));
        let while_shadowed = harness.render(FRAMES);

        harness.send(GraphCommand::SetMonitorShadow(false));
        let after_cutover = harness.render(FRAMES);

        assert!(while_shadowed.iter().all(|sample| *sample == 0.0));
        assert!(after_cutover.iter().any(|sample| *sample != 0.0));
        assert_eq!(after_cutover[0], LEFT_SAMPLE);
    }

    /// The shadow silences the output, never the clock. A shadowed engine
    /// still advances its playhead and still closes a loop seam on its own
    /// sample, which is the whole reason the gate sits at the device write
    /// rather than anywhere upstream of it.
    #[test]
    fn a_shadowed_engine_still_advances_the_playhead_and_walks_a_loop_seam() {
        const FRAMES: usize = 512;
        /// Past the first callback's end, so the seam falls inside the second
        /// one and the test observes a callback that is split by it rather
        /// than one that merely stops on it.
        const LOOP_END: u64 = MIN_LOOP_FRAMES + 256;

        let mut harness = DeviceHarness::new();
        schedule_rolling_material(&mut harness, FRAMES * 4);
        harness.send(GraphCommand::SetLoopRegion(LoopRegion {
            enabled: true,
            start_frame: 0,
            end_frame: LOOP_END,
        }));
        harness.send(GraphCommand::SetMonitorShadow(true));

        let first = harness.render(FRAMES);
        let progressed = harness.progress();
        assert!(first.iter().all(|sample| *sample == 0.0));
        assert_eq!(progressed.playhead_frame, FRAMES as u64);
        assert_eq!(progressed.loop_wraps, 0);

        // The second callback crosses the region's end: the seam closes inside
        // it, and the walk continues from the region's start.
        let across_the_seam = harness.render(FRAMES);
        let wrapped = harness.progress();

        assert!(
            across_the_seam.iter().all(|sample| *sample == 0.0),
            "the seam must not leak a frame past the gate either"
        );
        assert_eq!(wrapped.loop_wraps, 1);
        assert_eq!(wrapped.last_wrap_frame, LOOP_END);
        assert_eq!(wrapped.playhead_frame, FRAMES as u64 * 2 - LOOP_END);
    }

    /// The meter's own claim: the level it publishes is the level the device
    /// was handed, measured as the maximum absolute value across both channels.
    /// The render is unity from the clip's gain through the master fader, so a
    /// meter that folded only one channel, dropped abs(), or averaged the pair
    /// would land somewhere other than the true peak.
    #[test]
    fn the_master_meter_publishes_the_peak_the_device_was_handed() {
        const FRAMES: usize = 512;

        let mut harness = DeviceHarness::new();
        schedule_rolling_material(&mut harness, FRAMES);
        let heard = harness.render(FRAMES);

        // Interleaved stereo: index 0 is left, index 1 is right.
        assert_eq!(heard[0], LEFT_SAMPLE);
        assert_eq!(heard[1], RIGHT_SAMPLE);
        assert_eq!(harness.master_peak(), MATERIAL_PEAK);
    }

    /// A meter fed per callback and read per animation frame needs the hold:
    /// the poll lands between callbacks, and the callback it lands after is
    /// rarely the loud one. So a peak stands for the hold window and falls
    /// only once the window has passed — never on the next quiet block.
    #[test]
    fn a_peak_stands_through_the_hold_window_and_falls_after_it() {
        const FRAMES: usize = 512;

        let mut harness = DeviceHarness::new();
        // Material for exactly one callback: every callback after the first
        // renders past the clip and hands the device silence.
        schedule_rolling_material(&mut harness, FRAMES);
        harness.render(FRAMES);
        assert_eq!(harness.master_peak(), MATERIAL_PEAK);

        harness.render(FRAMES);
        assert_eq!(
            harness.master_peak(),
            MATERIAL_PEAK,
            "one callback of silence is well inside the hold window; a meter that fell here \
             would read zero for every transient a poll did not happen to land on"
        );

        // The hold releases on a callback boundary, so the fall lands on the
        // first callback whose accumulated silence has passed the window —
        // within one further callback of it, never before it.
        let mut silent_frames = FRAMES;
        while harness.master_peak() != 0.0 {
            assert!(
                silent_frames < peak_hold_frames() + 2 * FRAMES,
                "the hold must release: the peak still stood after {silent_frames} silent frames"
            );
            harness.render(FRAMES);
            silent_frames += FRAMES;
        }

        assert!(
            silent_frames > peak_hold_frames(),
            "the peak fell after {silent_frames} silent frames, short of the hold window"
        );
    }

    /// The meter reports the output, not the render. A shadowed monitor hands
    /// the device zeros, so the level a musician sees is zero however loud the
    /// graph behind it is — and the same schedule, unshadowed, meters its own
    /// material's peak.
    #[test]
    fn a_shadowed_callback_meters_zero_where_the_same_schedule_meters_its_material() {
        const FRAMES: usize = 512;

        let mut audible = DeviceHarness::new();
        schedule_rolling_material(&mut audible, FRAMES);
        audible.render(FRAMES);

        let mut shadowed = DeviceHarness::new();
        schedule_rolling_material(&mut shadowed, FRAMES);
        shadowed.send(GraphCommand::SetMonitorShadow(true));
        shadowed.render(FRAMES);

        assert_eq!(audible.master_peak(), MATERIAL_PEAK);
        assert_eq!(shadowed.master_peak(), 0.0);
    }

    /// A mono device folds the stereo pair into one channel before the
    /// device ever sees it (`write_interleaved`'s averaging fold). The meter
    /// must report the peak of that folded sum, not the peak of the stereo
    /// scratch the device was never handed.
    #[test]
    fn a_mono_device_meters_the_fold_it_was_handed() {
        const FRAMES: usize = 512;
        const MONO_CHANNELS: usize = 1;
        const FOLDED_SAMPLE: f32 = (LEFT_SAMPLE + RIGHT_SAMPLE) * 0.5;

        let mut harness = DeviceHarness::new();
        schedule_rolling_material(&mut harness, FRAMES);
        let heard = harness.render_with_channels(FRAMES, MONO_CHANNELS);

        assert_eq!(heard[0], FOLDED_SAMPLE);
        assert_eq!(harness.master_peak(), FOLDED_SAMPLE.abs());
    }

    /// A strip's own claim: it meters what it hands its route, after its own
    /// fader — not the master's sum, and not its pre-fader material. Two
    /// tracks land on the master, one at unity and one gained down, so a
    /// meter reading the pre-fader signal or the wrong track's strip would
    /// disagree with the numbers this test checks.
    #[test]
    fn a_track_strip_meters_its_own_output_after_the_fader() {
        const FRAMES: usize = 512;
        const TRACK_2_GAIN: f32 = 0.5;

        let mut harness = DeviceHarness::new();
        schedule_rolling_material(&mut harness, FRAMES);
        schedule_rolling_material_on(&mut harness, 2, 8, FRAMES);
        harness.send(GraphCommand::AutomateParam {
            target: AutomationTarget::TrackGain(2),
            write: AutomationWrite::Append(AutomationEvent {
                at_frame: 0,
                duration_frames: 0,
                value: TRACK_2_GAIN,
                shape: RampShape::Step,
            }),
        });

        harness.render(FRAMES);

        assert_eq!(harness.strip_peak(1), Some(MATERIAL_PEAK));
        let strip_2 = harness
            .strip_peak(2)
            .expect("track 2 must publish a strip peak");
        assert!(
            (strip_2 - TRACK_2_GAIN * MATERIAL_PEAK).abs() < 1e-6,
            "strip 2 must meter its own gained output, got {strip_2}"
        );
        assert_eq!(harness.strip_peak(3), None);
    }

    #[test]
    fn track_meter_reads_before_output_route_delay() {
        use crate::pdc::CompensationDelay;
        use crate::scheduler::PluginCore;
        use crate::timeline::{ChainEntry, DeviceKind};

        const FRAMES: usize = 256;
        const LATENCY_FRAMES: usize = 512;

        let mut harness = DeviceHarness::new();
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
        harness.send(GraphCommand::AddEffect(
            30,
            PluginCore::stock_gain_with_patch(&[]),
            None,
        ));
        harness.send(GraphCommand::SetEffectLatency {
            effect_id: 30,
            latency_frames: LATENCY_FRAMES,
            dry_delay: CompensationDelay::for_latency(LATENCY_FRAMES),
        });
        harness.send(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry: ChainEntry {
                effect_id: 30,
                kind: DeviceKind::Effect,
            },
            index: 0,
            hold: None,
        });
        schedule_rolling_material_on(&mut harness, 2, 77, FRAMES);
        harness.send(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }));

        let output = harness.render(FRAMES);
        assert!(
            output.iter().all(|sample| *sample == 0.0),
            "master output must remain delayed by {LATENCY_FRAMES} frames"
        );
        assert_eq!(harness.master_peak(), 0.0);
        assert_eq!(harness.strip_peak(2), Some(MATERIAL_PEAK));
    }

    /// A strip's meter holds a transient exactly as the master's does: a peak
    /// stands for the hold window and falls only once it has passed, never on
    /// the next quiet block, so a UI poll landing between callbacks still
    /// sees the loudest thing the strip actually rendered.
    #[test]
    fn a_strip_peak_stands_through_the_hold_window_and_falls_after_it() {
        const FRAMES: usize = 512;

        let mut harness = DeviceHarness::new();
        // Material for exactly one callback: every callback after the first
        // renders past the clip and hands the strip silence.
        schedule_rolling_material(&mut harness, FRAMES);
        harness.render(FRAMES);
        assert_eq!(harness.strip_peak(1), Some(MATERIAL_PEAK));

        harness.render(FRAMES);
        assert_eq!(
            harness.strip_peak(1),
            Some(MATERIAL_PEAK),
            "one callback of silence is well inside the hold window; a strip meter that fell \
             here would read zero for every transient a poll did not happen to land on"
        );

        // The hold releases on a callback boundary, so the fall lands on the
        // first callback whose accumulated silence has passed the window —
        // within one further callback of it, never before it.
        let mut silent_frames = FRAMES;
        while harness.strip_peak(1) != Some(0.0) {
            assert!(
                silent_frames < peak_hold_frames() + 2 * FRAMES,
                "the hold must release: the strip peak still stood after {silent_frames} \
                 silent frames"
            );
            harness.render(FRAMES);
            silent_frames += FRAMES;
        }

        assert!(
            silent_frames > peak_hold_frames(),
            "the strip peak fell after {silent_frames} silent frames, short of the hold window"
        );
    }

    /// The strip meters the render, the master meters the device. A shadowed
    /// monitor writes true zeros to the device, so the master reads zero —
    /// but the timeline still rendered the strip's material into its own
    /// output before that gate ever ran, so the strip meters it exactly as
    /// the unshadowed schedule would.
    #[test]
    fn a_shadowed_callback_still_meters_the_strips_it_rendered() {
        const FRAMES: usize = 512;

        let mut shadowed = DeviceHarness::new();
        schedule_rolling_material(&mut shadowed, FRAMES);
        shadowed.send(GraphCommand::SetMonitorShadow(true));
        shadowed.render(FRAMES);

        assert_eq!(shadowed.master_peak(), 0.0);
        assert_eq!(shadowed.strip_peak(1), Some(MATERIAL_PEAK));
    }

    /// A removed track leaves nothing behind on the meter: the next callback
    /// after the removal publishes a snapshot that no longer names it, rather
    /// than a stale entry sitting at whatever level it last held.
    #[test]
    fn a_removed_track_leaves_the_strip_meter() {
        const FRAMES: usize = 512;

        let mut harness = DeviceHarness::new();
        schedule_rolling_material(&mut harness, FRAMES);
        harness.render(FRAMES);
        assert!(harness.strip_peak(1).is_some());

        harness.send(GraphCommand::RemoveTrack(1));
        harness.render(FRAMES);

        assert_eq!(harness.strip_peak(1), None);
        assert_eq!(harness.strip_count(), 0);
    }

    /// The output-buffer-frames slot settles on whatever the device last
    /// asked for: a UI poll landing between callbacks reads the frame count
    /// of the most recent render, not a fixed or accumulated figure.
    #[test]
    fn the_output_buffer_slot_settles_on_the_frames_the_device_asks_for() {
        let mut harness = DeviceHarness::new();

        harness.render(512);
        assert_eq!(harness.output_buffer_frames(), 512);

        harness.render(256);
        assert_eq!(harness.output_buffer_frames(), 256);

        harness.render(256);
        assert_eq!(harness.output_buffer_frames(), 256);
    }

    /// The output-path slot publishes the backend's whole output-path figure
    /// only once two consecutive callbacks report the same reading — never
    /// on the callback that first reports a change, because cpal clamps its
    /// playback timestamp to never regress, and a reroute to a lower-latency
    /// device would otherwise be caught mid-decay, one period short of the
    /// figure it is settling toward.
    ///
    /// Mutation: force `settled` to `true` unconditionally — the first
    /// assertion goes red (`left: 553, right: 0`), because the very first
    /// callback's reading would publish immediately instead of waiting for
    /// a second callback to agree with it.
    #[test]
    fn the_output_path_slot_publishes_a_figure_only_once_two_callbacks_agree() {
        let mut harness = DeviceHarness::new();

        harness.render_with_path(512, 553);
        assert_eq!(harness.output_path_frames(), 0);

        harness.render_with_path(512, 553);
        assert_eq!(harness.output_path_frames(), 553);

        harness.render_with_path(512, 600);
        assert_eq!(harness.output_path_frames(), 553);

        harness.render_with_path(512, 600);
        assert_eq!(harness.output_path_frames(), 600);

        harness.render_with_path(512, 0);
        assert_eq!(harness.output_path_frames(), 600);

        harness.render_with_path(512, 0);
        assert_eq!(harness.output_path_frames(), 0);
    }
}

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
mod compensation_render_alloc_guards {
    use super::DeviceRenderer;
    use crate::midi::diagnostics::active_midi_rt_diagnostics_channel;
    use crate::midi::note_store::{MidiNoteStore, TimedMidiNote};
    use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
    use crate::plugin_slot::{MidiNoteEvent, NativePlugin, TransportState};
    use crate::scheduler::{
        graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler,
        BuiltinEffectType, GraphCommand, PluginCore, RetiredGraphObjects,
    };
    use crate::timeline::{
        timeline_rt_diagnostics_channel, BuiltinParamName, ChainEntry, ClipPlacement, ClipPlayback,
        DeviceKind, DeviceParam, RouteTarget, SendTap, TimelineBus, TimelineClip, TimelineTrack,
    };
    use assert_no_alloc::assert_no_alloc;
    use rtrb::{Consumer, Producer, RingBuffer};
    use std::any::Any;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use std::sync::Arc;

    const SAMPLE_RATE: f32 = 48_000.0;
    const DEVICE_CHANNELS: usize = 2;
    const CALLBACK_FRAMES: usize = 128;
    const COMMAND_CAPACITY: usize = 32;
    const EFFECT_ID: usize = 900;

    struct CompensationHarness {
        command_tx: Producer<GraphCommand>,
        retired_rx: Consumer<RetiredGraphObjects>,
        renderer: DeviceRenderer,
    }

    impl CompensationHarness {
        fn new() -> Self {
            let (command_tx, command_rx) = RingBuffer::new(COMMAND_CAPACITY);
            let (retired_tx, retired_rx) = RingBuffer::new(COMMAND_CAPACITY + 1);
            let (midi_diagnostics_tx, _midi_reader) = active_midi_rt_diagnostics_channel();
            let (timeline_diagnostics_tx, _timeline_reader) = timeline_rt_diagnostics_channel();
            let (graph_progress_tx, _progress_reader) = graph_progress_channel();
            let (transport_position_tx, _position_reader) = transport_position_channel();
            let (meter_tx, _meter_reader) = meter_channel();
            let scheduler = AudioScheduler::with_rt_diagnostics(
                command_rx,
                retired_tx,
                SAMPLE_RATE,
                midi_diagnostics_tx,
                timeline_diagnostics_tx,
                graph_progress_tx,
                transport_position_tx,
                meter_tx,
            );
            let (_capture_feed_tx, capture_feed_rx) = super::capture_feed_channel();
            Self {
                command_tx,
                retired_rx,
                renderer: DeviceRenderer::new(
                    scheduler,
                    capture_feed_rx,
                    Arc::new(AtomicU64::new(0)),
                    Arc::new(AtomicUsize::new(0)),
                    Arc::new(AtomicUsize::new(0)),
                    crate::capture_clock::CaptureClock::new(),
                    SAMPLE_RATE,
                ),
            }
        }

        fn send(&mut self, command: GraphCommand) {
            self.command_tx
                .push(command)
                .map_err(|_| "the command ring should hold this test's batch")
                .expect("push");
        }
    }

    /// Something for the effect table to hold, so a declared latency lands on a
    /// registered effect and the second declaration replaces the first's line
    /// rather than being refused.
    struct SilentPlugin;

    impl NativePlugin for SilentPlugin {
        fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

        fn name(&self) -> &str {
            "silent-plugin"
        }

        fn as_any(&self) -> &dyn Any {
            self
        }

        fn as_any_mut(&mut self) -> &mut dyn Any {
            self
        }
    }

    /// The command the control thread builds for a declared latency.
    fn set_latency(latency_frames: usize) -> GraphCommand {
        GraphCommand::SetEffectLatency {
            effect_id: EFFECT_ID,
            latency_frames,
            dry_delay: CompensationDelay::for_latency(latency_frames),
        }
    }

    /// One mono clip of a constant value from frame zero, so the frame the
    /// material first sounds on is the only thing the assertion has to read.
    fn constant_clip(clip_id: usize, value: f32, frames: usize) -> Box<TimelineClip> {
        TimelineClip::new(
            clip_id,
            vec![value; frames].into(),
            [].into(),
            ClipPlacement {
                start_frame: 0,
                source_offset_frames: 0,
                length_frames: frames as u64,
            },
            ClipPlayback::at_gain(1.0),
        )
    }

    #[test]
    fn compensating_the_graph_neither_allocates_nor_frees_on_the_callback() {
        const CALLBACKS: usize = 4;
        const GROUP_CLIP_ID: usize = 202;
        const GROUP_CLIP_VALUE: f32 = 0.5;
        const HELD_FRAMES: usize = 128;
        /// The callback each bypass switch is sent on, so the guard covers a
        /// running device's dry line and a bypassed one's alike.
        const BYPASS_AT: usize = 1;
        const UNBYPASS_AT: usize = 2;

        let mut harness = CompensationHarness::new();
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
        // The group's own material, so the render has something to hold and the
        // hold is readable at the master rather than only in the graph's state.
        harness.send(GraphCommand::AddClip(
            2,
            constant_clip(GROUP_CLIP_ID, GROUP_CLIP_VALUE, CALLBACKS * CALLBACK_FRAMES),
        ));
        harness.send(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }));
        harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
        harness.send(GraphCommand::AddSend {
            track_id: 1,
            bus_id: 50,
            tap: SendTap::PostFader,
            level: 0.5,
            delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
        });
        harness.send(GraphCommand::AddPlugin(
            EFFECT_ID,
            Box::new(SilentPlugin),
            None,
        ));
        harness.send(GraphCommand::InsertTrackDevice {
            track_id: 3,
            entry: ChainEntry {
                effect_id: EFFECT_ID,
                kind: DeviceKind::Effect,
            },
            index: 0,
            hold: None,
        });
        // A group: the latent track sums into track 2's input, which puts
        // track 2's source line at a non-zero delay and so on the render this
        // guard wraps.
        harness.send(GraphCommand::SetTrackOutput(3, RouteTarget::Track(2)));
        // Two on one effect: the second replaces the line the first installed,
        // which is the free this guard exists to catch.
        harness.send(set_latency(64));
        harness.send(set_latency(128));
        // Gives up a track that owns an output line, a source line and a send
        // line.
        harness.send(GraphCommand::RemoveTrack(1));

        // Sized outside, the way a device buffer is: the callback is what is
        // under test, not the buffer it is handed. So is the master the render
        // is read back from, for the same reason.
        let mut data = vec![0.0f32; CALLBACK_FRAMES * DEVICE_CHANNELS];
        let mut heard = vec![0.0f32; CALLBACKS * CALLBACK_FRAMES];

        assert_no_alloc(|| {
            for callback in 0..CALLBACKS {
                // The two passes a dry line takes are different code on the
                // callback: a running device feeds its line, a bypassed one
                // reads it. Switching inside the guard puts both under it,
                // along with the block each switch lands on.
                match callback {
                    BYPASS_AT => harness.send(GraphCommand::SetBypass(EFFECT_ID, true)),
                    UNBYPASS_AT => harness.send(GraphCommand::SetBypass(EFFECT_ID, false)),
                    _ => {}
                }
                harness.renderer.render(&mut data, DEVICE_CHANNELS, 0);
                let block = &mut heard[callback * CALLBACK_FRAMES..][..CALLBACK_FRAMES];
                for (frame, sample) in block.iter_mut().enumerate() {
                    *sample = data[frame * DEVICE_CHANNELS];
                }
            }
        });

        // The feed a route line takes while it holds nothing is callback code
        // too, and this graph runs it inside the guard: the latent track
        // arrives at the group's input at exactly the group's depth, so its
        // output line holds nothing and is written rather than read on every
        // block above.
        assert_eq!(
            harness
                .renderer
                .scheduler
                .timeline()
                .track(3)
                .expect("the latent track is in the graph")
                .output_delay_frames(),
            0,
            "the latent track's output line held nothing, so the guard covered the \
             zero-hold feed as well as the holds"
        );

        // The guard only covers what the callback ran, and a line holding
        // nothing reads nothing back. Aiming it says the graph asked for the
        // hold; the master says the render took it. Both are needed, because
        // compensation aims a line whether or not the render path that runs it
        // was ever reached.
        assert_eq!(
            harness
                .renderer
                .scheduler
                .timeline()
                .track(2)
                .expect("the group track is in the graph")
                .source_delay_frames(),
            HELD_FRAMES,
            "the group's source line was aimed at the depth of the latent track feeding it"
        );
        let mut expected = vec![GROUP_CLIP_VALUE; CALLBACKS * CALLBACK_FRAMES];
        expected[..HELD_FRAMES].fill(0.0);
        assert_eq!(
            heard, expected,
            "the group's own clip waits the whole hold at the master, so the callback ran the line"
        );

        // Freed here, on the control side, which is the whole point of the
        // route: two objects the callback let go of and did not drop.
        let mut retired = 0;
        while harness.retired_rx.pop().is_ok() {
            retired += 1;
        }
        assert_eq!(
            retired, 2,
            "the replaced dry line and the removed track both leave over the retirement route"
        );
    }

    /// The guard above splices only a [`DeviceKind::Effect`], so
    /// `TrackDeviceChain::run_generator` and the `resolve_effect` lookup it
    /// shares with `run_device` never ran inside it. A hosted instrument
    /// arrives spliced exactly the way the control thread splices one:
    /// `AddHostedPlugin` registers it homed detached, and the splice ships
    /// the generator's input hold with it, the same pair the scheduler's own
    /// `insert_track_generator` test helper sends.
    ///
    /// The allocation guard alone proves only that the callback stayed
    /// allocation-free, not which code ran inside it: a mutation that routed
    /// `DeviceKind::Generator` through `run_device` in place of
    /// `run_generator`, or a refused splice that left the chain untouched,
    /// would still pass it. Reading the master back below is what turns this
    /// into a guard over `run_generator` and the `resolve_effect` lookup it
    /// shares with `run_device`: only that path holds the strip's own
    /// material back by the declared latency before summing the (silent)
    /// generator output over it.
    #[test]
    fn compensating_a_generator_neither_allocates_nor_frees_on_the_callback() {
        const CALLBACKS: usize = 2;
        // Non-zero, so `run_generator`'s dry-line pass over the pass-through
        // signal actually runs the ring rather than the zero-delay no-op.
        const LATENCY: usize = 16;
        const CLIP_VALUE: f32 = 0.5;

        let mut harness = CompensationHarness::new();
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
        harness.send(GraphCommand::AddClip(
            1,
            constant_clip(301, CLIP_VALUE, CALLBACKS * CALLBACK_FRAMES),
        ));
        harness.send(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }));
        harness.send(GraphCommand::AddHostedPlugin(
            EFFECT_ID,
            Box::new(SilentPlugin),
            MidiNoteStore::new(),
        ));
        let entry = ChainEntry {
            effect_id: EFFECT_ID,
            kind: DeviceKind::Generator,
        };
        harness.send(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry,
            index: 0,
            hold: entry.input_hold(),
        });
        harness.send(set_latency(LATENCY));

        // Sized outside the guard, the way the sibling above sizes its own
        // buffers: the callback is what is under test, not the buffer it is
        // handed or the master it is read back from.
        let mut data = vec![0.0f32; CALLBACK_FRAMES * DEVICE_CHANNELS];
        let mut heard = vec![0.0f32; CALLBACKS * CALLBACK_FRAMES];

        assert_no_alloc(|| {
            for callback in 0..CALLBACKS {
                harness.renderer.render(&mut data, DEVICE_CHANNELS, 0);
                let block = &mut heard[callback * CALLBACK_FRAMES..][..CALLBACK_FRAMES];
                for (frame, sample) in block.iter_mut().enumerate() {
                    *sample = data[frame * DEVICE_CHANNELS];
                }
            }
        });

        // The first callback's dry line still holds its initial silence for
        // the first LATENCY frames, so the strip's own clip only reaches the
        // master LATENCY frames late; the second callback's line is already
        // full of the clip's own material, so every frame is the clip.
        // Bypassing `run_generator` for `run_device`, or refusing the
        // splice, would leave the clip arriving with no hold at all, or not
        // arriving.
        let mut expected = vec![CLIP_VALUE; CALLBACKS * CALLBACK_FRAMES];
        expected[..LATENCY].fill(0.0);
        assert_eq!(
            heard, expected,
            "the strip's own clip waited the generator's declared latency at the master, \
             so the callback ran the generator's dry line rather than an effect splice or none at all"
        );
    }

    /// How many notes a [`ReceivedNoteLog`] holds.
    const RECORDED_NOTE_CAPACITY: usize = 16;

    /// The frames a [`NoteRecordingPlugin`] was handed a note on.
    ///
    /// A fixed array of atomics rather than a `Vec` behind a `Mutex`: this log
    /// is written inside the allocation guard, where both a `Vec` that grew
    /// and a mutex allocating its OS primitive on first lock would trip the
    /// guard over the fixture rather than over the engine.
    struct ReceivedNoteLog {
        frames: [AtomicU64; RECORDED_NOTE_CAPACITY],
        len: AtomicUsize,
    }

    impl ReceivedNoteLog {
        fn new() -> Self {
            Self {
                frames: std::array::from_fn(|_| AtomicU64::new(0)),
                len: AtomicUsize::new(0),
            }
        }

        fn record(&self, frame: u64) {
            let index = self.len.fetch_add(1, Ordering::Relaxed);
            assert!(index < RECORDED_NOTE_CAPACITY, "the note log is full");
            self.frames[index].store(frame, Ordering::Relaxed);
        }

        fn frames(&self) -> Vec<u64> {
            self.frames[..self.len.load(Ordering::Relaxed)]
                .iter()
                .map(|frame| frame.load(Ordering::Relaxed))
                .collect()
        }
    }

    /// A hosted instrument that records the absolute frame every note it
    /// receives lands on: the frames it has already rendered, plus the event's
    /// own offset inside the block that carried it.
    struct NoteRecordingPlugin {
        processed: u64,
        received: Arc<ReceivedNoteLog>,
    }

    impl NoteRecordingPlugin {
        fn with_log() -> (Box<dyn NativePlugin>, Arc<ReceivedNoteLog>) {
            let received = Arc::new(ReceivedNoteLog::new());
            let plugin = Box::new(Self {
                processed: 0,
                received: Arc::clone(&received),
            });
            (plugin, received)
        }
    }

    impl NativePlugin for NoteRecordingPlugin {
        fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], num_samples: usize) {
            self.processed += num_samples as u64;
        }

        fn process_with_events(
            &mut self,
            _left: &mut [f32],
            _right: &mut [f32],
            num_samples: usize,
            midi_events: &[MidiNoteEvent],
            _transport: &TransportState,
        ) {
            for event in midi_events {
                self.received
                    .record(self.processed + u64::from(event.frame_offset));
            }
            self.processed += num_samples as u64;
        }

        fn name(&self) -> &str {
            "note-recording-plugin"
        }

        fn as_any(&self) -> &dyn Any {
            self
        }

        fn as_any_mut(&mut self) -> &mut dyn Any {
            self
        }
    }

    /// One note-on stamped for a timeline frame.
    fn timed_note(at_frame: u64, note: u8) -> TimedMidiNote {
        TimedMidiNote {
            at_frame,
            event: MidiNoteEvent {
                note,
                velocity: 100,
                channel: 0,
                is_note_on: true,
                probability_cutoff: crate::midi_fx::PROBABILITY_CUTOFF_RANGE,
                project_probability_seed: 0,
                clip_id_hash: 0,
                event_id_hash: 0,
                absolute_occurrence_index: 0,
                frame_offset: 0,
                articulation_id: None,
                message: crate::plugin_slot::MidiChannelMessage::Note,
            },
        }
    }

    /// A hosted instrument holding scheduled notes renders across callbacks —
    /// and is released when the transport stops — without allocating or
    /// freeing on any of them.
    ///
    /// The batch is built control-side and drained on the callback, the store
    /// is written and merged into frame order on the callback, the due entries
    /// are copied into the pending buffer on the callback, and the stop walks
    /// the sounding set and queues a note-off per held key on the callback —
    /// every one a place a `Vec` that grew, a set that hashed, or a batch
    /// dropped on the audio thread instead of retired would allocate.
    ///
    /// Two batches, whose frames interleave, so the second one runs the store's
    /// merge rather than an append: the merge writes both runs into the store's
    /// scratch, and a scratch taken per call is the allocation the reserve
    /// exists to avoid.
    ///
    /// The guard alone proves only that nothing allocated, not that any of it
    /// ran. Reading the recorded frames back is what makes this a guard over
    /// the delivery path: the notes straddle the callback boundary, so only a
    /// scan that took each block's own start and stamped each event's offset
    /// produces them, and the releases only appear if the stop walked the set.
    #[test]
    fn scheduled_notes_reach_a_hosted_instrument_without_allocating_on_the_callback() {
        const CALLBACKS: usize = 2;
        const SCHEDULED: [u64; 4] = [3, 127, 128, 200];
        /// One note per scheduled frame, so the release owes one note-off per
        /// entry rather than one for a key pressed four times.
        const NOTES: [u8; 4] = [60, 61, 62, 63];
        /// A second batch, landing between the first's frames rather than
        /// after them.
        const INTERLEAVED: [u64; 2] = [5, 130];
        const INTERLEAVED_NOTES: [u8; 2] = [64, 65];

        let mut harness = CompensationHarness::new();
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
        harness.send(GraphCommand::AddClip(
            1,
            constant_clip(302, 0.5, CALLBACKS * CALLBACK_FRAMES),
        ));
        harness.send(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }));
        let (instrument, received) = NoteRecordingPlugin::with_log();
        harness.send(GraphCommand::AddHostedPlugin(
            EFFECT_ID,
            instrument,
            MidiNoteStore::new(),
        ));
        let entry = ChainEntry {
            effect_id: EFFECT_ID,
            kind: DeviceKind::Generator,
        };
        harness.send(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry,
            index: 0,
            hold: entry.input_hold(),
        });
        harness.send(GraphCommand::ScheduleMidiNotes {
            plugin_id: EFFECT_ID,
            notes: SCHEDULED
                .iter()
                .zip(NOTES)
                .map(|(frame, note)| timed_note(*frame, note))
                .collect(),
        });
        harness.send(GraphCommand::ScheduleMidiNotes {
            plugin_id: EFFECT_ID,
            notes: INTERLEAVED
                .iter()
                .zip(INTERLEAVED_NOTES)
                .map(|(frame, note)| timed_note(*frame, note))
                .collect(),
        });

        // Sized outside the guard, the way its siblings size theirs: the
        // callback is what is under test, not the buffer it is handed.
        let mut data = vec![0.0f32; CALLBACK_FRAMES * DEVICE_CHANNELS];

        assert_no_alloc(|| {
            for _ in 0..CALLBACKS {
                harness.renderer.render(&mut data, DEVICE_CHANNELS, 0);
            }
        });

        // Queued control-side; the stop itself is applied on the next
        // callback, inside the guard, and so is the release it triggers.
        harness.send(GraphCommand::SetTransport(TransportState::default()));

        assert_no_alloc(|| {
            harness.renderer.render(&mut data, DEVICE_CHANNELS, 0);
        });

        let stop_frame = (CALLBACKS * CALLBACK_FRAMES) as u64;
        let mut expected: Vec<u64> = SCHEDULED
            .iter()
            .chain(INTERLEAVED.iter())
            .copied()
            .collect();
        expected.sort_unstable();
        expected.extend(std::iter::repeat_n(
            stop_frame,
            NOTES.len() + INTERLEAVED_NOTES.len(),
        ));
        assert_eq!(
            received.frames(),
            expected,
            "every scheduled note of both batches reached the instrument on its own frame over \
             two callbacks, in one frame-ordered run, and the stop released each of them at the \
             head of the third"
        );
    }

    /// A hosted Fermenter renders its due notes and takes a parameter write on
    /// the callback without allocating or freeing on it.
    ///
    /// Everything the built-in body does is callback code: the command drain
    /// applies the named write straight into the instrument, the store's due
    /// entries are copied into the pending buffer, the body chunks the callback
    /// into the instance's own block length and pushes each event into the
    /// instance's event list, and the rendered pair is summed into the chain's
    /// scratch. A body that built a `Vec` of events per block, resized the
    /// instance's buffers for the callback it was handed, or dropped its
    /// pending batch here instead of retiring it would allocate or free in one
    /// of those places.
    ///
    /// The guard alone proves only that nothing allocated. Reading the master
    /// back is what makes this a guard over the Fermenter's own render path:
    /// silence is what a body that never ran leaves behind.
    #[test]
    fn a_hosted_fermenter_renders_due_notes_without_allocating_on_the_callback() {
        const CALLBACKS: usize = 4;
        /// The filter cutoff, written while the instrument is already sounding
        /// so the write lands on a drain the guard wraps.
        const CUTOFF: DeviceParam =
            DeviceParam::BuiltinNamed(match BuiltinParamName::parse("cutoff") {
                Some(name) => name,
                None => panic!("'cutoff' is shaped like one of the instrument's names"),
            });
        const WRITE_AT: usize = 2;

        let mut harness = CompensationHarness::new();
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
        harness.send(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }));
        harness.send(GraphCommand::AddDetachedEffect(
            EFFECT_ID,
            PluginCore::builtin(BuiltinEffectType::Fermenter, SAMPLE_RATE).unwrap(),
            Some(MidiNoteStore::new()),
        ));
        let entry = ChainEntry {
            effect_id: EFFECT_ID,
            kind: DeviceKind::Generator,
        };
        harness.send(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry,
            index: 0,
            hold: entry.input_hold(),
        });
        // Frames either side of a callback boundary, so the body runs its
        // chunking with events in more than one of its own blocks.
        harness.send(GraphCommand::ScheduleMidiNotes {
            plugin_id: EFFECT_ID,
            notes: [timed_note(3, 60), timed_note(130, 67)].into(),
        });

        // Sized outside the guard, the way its siblings size theirs: the
        // callback is what is under test, not the buffer it is handed. So is
        // the master the render is read back from.
        let mut data = vec![0.0f32; CALLBACK_FRAMES * DEVICE_CHANNELS];
        let mut heard = vec![0.0f32; CALLBACKS * CALLBACK_FRAMES];

        assert_no_alloc(|| {
            for callback in 0..CALLBACKS {
                if callback == WRITE_AT {
                    harness.send(GraphCommand::SetParam(EFFECT_ID, CUTOFF, 0.3));
                }
                harness.renderer.render(&mut data, DEVICE_CHANNELS, 0);
                let block = &mut heard[callback * CALLBACK_FRAMES..][..CALLBACK_FRAMES];
                for (frame, sample) in block.iter_mut().enumerate() {
                    *sample = data[frame * DEVICE_CHANNELS];
                }
            }
        });

        assert!(
            heard.iter().any(|sample| *sample != 0.0),
            "the master is silent, so the guard wrapped a callback the instrument never ran on"
        );
    }
}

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
mod audio_deadline {
    use super::{new_output_stream_fault_slot, stream_error_sink};
    use crate::engine_events::{engine_event_channel, StreamErrorKind, StreamSide};
    use crate::midi::diagnostics::active_midi_rt_diagnostics_channel;
    use crate::scheduler::{graph_progress_channel, meter_channel, transport_position_channel};
    use crate::timeline::timeline_rt_diagnostics_channel;
    use crate::EngineHandle;
    use rtrb::RingBuffer;
    use std::sync::atomic::AtomicU8;
    use std::sync::Arc;

    /// An engine reading the same fault slot the returned sink writes, so a
    /// report made on the stream side is visible through the public accessor.
    fn engine_reading(slot: Arc<AtomicU8>) -> EngineHandle {
        let (command_tx, _command_rx) = RingBuffer::new(64);
        let (_diagnostics_tx, diagnostics_reader) = active_midi_rt_diagnostics_channel();
        let (_timeline_diagnostics_tx, timeline_diagnostics_reader) =
            timeline_rt_diagnostics_channel();
        let (_graph_progress_tx, graph_progress_reader) = graph_progress_channel();
        let (_transport_position_tx, transport_position_reader) = transport_position_channel();
        let (_meter_tx, meter_reader) = meter_channel();
        let (_engine_event_tx, engine_event_rx) = engine_event_channel();
        let (_capture_event_tx, capture_event_rx) = engine_event_channel();
        let (retired_adoption_tx, _retired_adoption_rx) = std::sync::mpsc::channel();

        crate::engine_handle_fixture(
            command_tx,
            retired_adoption_tx,
            diagnostics_reader,
            timeline_diagnostics_reader,
            graph_progress_reader,
            transport_position_reader,
            meter_reader,
            engine_event_rx,
            capture_event_rx,
            super::new_capture_refusal_slot(),
            super::new_render_liveness(),
            slot,
        )
        .unwrap()
    }

    /// An xrun is the deadline miss this evidence exists to count, and it is
    /// reported by a stream that goes on rendering. Reading it as a fault
    /// through the public accessor would say the output stream had failed
    /// every time the device merely ran late.
    #[test]
    fn an_output_xrun_leaves_the_public_fault_accessor_empty() {
        let slot = new_output_stream_fault_slot();
        let engine = engine_reading(Arc::clone(&slot));
        let (tx, _rx) = engine_event_channel();
        let mut sink = stream_error_sink(StreamSide::Output, tx, slot);

        sink(StreamErrorKind::Xrun);

        assert_eq!(
            engine.output_stream_fault(),
            None,
            "an xrun is a report from a stream that keeps running, so no fault is readable"
        );
    }

    /// A stream on its way down reports more than once, and the accessor must
    /// carry the newest report — the one that still describes the stream —
    /// rather than the first thing that went wrong.
    #[test]
    fn the_public_fault_accessor_reports_the_last_non_xrun_output_error() {
        let slot = new_output_stream_fault_slot();
        let engine = engine_reading(Arc::clone(&slot));
        let (tx, _rx) = engine_event_channel();
        let mut sink = stream_error_sink(StreamSide::Output, tx, slot);

        sink(StreamErrorKind::DeviceNotAvailable);
        sink(StreamErrorKind::DeviceChanged);

        assert_eq!(
            engine.output_stream_fault(),
            Some(StreamErrorKind::DeviceChanged),
            "the newest output error is the one the accessor reports"
        );
    }

    /// A lost capture stream costs the take being recorded, not the engine's
    /// ability to render. Surfacing it as an output fault would blame the
    /// playback path for a failure on the other side of the engine.
    #[test]
    fn an_input_stream_invalidation_leaves_the_public_fault_accessor_empty() {
        let slot = new_output_stream_fault_slot();
        let engine = engine_reading(Arc::clone(&slot));
        let (tx, _rx) = engine_event_channel();
        let mut sink = stream_error_sink(StreamSide::Input, tx, slot);

        sink(StreamErrorKind::StreamInvalidated);

        assert_eq!(
            engine.output_stream_fault(),
            None,
            "an input-side failure is not an output fault"
        );
    }
}
