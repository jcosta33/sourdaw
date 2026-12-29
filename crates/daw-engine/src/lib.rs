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
pub use device::InputOpenRefusal;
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

/// The command ring a started engine boots with. A channel swap only ever
/// grows the ring, so every live engine's ring holds at least this many.
pub const COMMAND_RING_CAPACITY: usize = 256;

/// Capacity per channel of the non-shadowed master PCM analysis rings. Fixed at
/// compile time (about 1.36 s at 48 kHz) so the rings can be allocated before
/// the device stream negotiates its sample rate.
pub const MASTER_PCM_RING_CAPACITY: usize = 65_536;

use audio_thread::{spawn_audio_thread_with_diagnostics, AudioThreadHandle};
use daw_dsp::toaster::transient::TransientShaperError;
use engine_events::{engine_event_channel, EngineEvent, StreamErrorKind, StreamSide};
use midi::diagnostics::{
    active_midi_rt_diagnostics_channel, ActiveMidiRtDiagnosticsReader,
    ActiveMidiRtDiagnosticsSnapshot,
};
use midi::note_store::{MidiNoteStore, TimedMidiNote};
use pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use plugin_slot::NativePlugin;
use rtrb::{Consumer, Producer, PushError, RingBuffer};
use scheduler::{
    graph_progress_channel, meter_channel, transport_position_channel, BuiltinEffectType,
    GraphCommand, GraphProgressReader, GraphProgressSnapshot, MeterReader, MeterSnapshot,
    PluginCore, RetiredGraphObjects, TransportPositionReader, TransportPositionSnapshot,
    CRUMBS_CAPTURE_RESERVE, EFFECT_TABLE_CAPACITY,
};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::sync::Arc;
use timeline::{
    timeline_rt_diagnostics_channel, AutomationTarget, AutomationWrite, ChainEntry, ClipPlacement,
    ClipPlayback, DeviceParam, DeviceParamTarget, RouteTarget, SendTap, TimelineBus, TimelineClip,
    TimelineRtDiagnosticsReader, TimelineRtDiagnosticsSnapshot, TimelineTrack, TimelineVca,
};

/// Run a start attempt, and on failure run it once more with the negotiated
/// buffer period dropped, reporting both failures when neither attempt worked.
///
/// A negotiated `BufferSize::Fixed` request reaches backend code a
/// `BufferSize::Default` request never runs — CoreAudio configures the device
/// period only for a `Fixed` request, and ALSA validates it against a separate
/// `hw_params` clone — so a build can fail for the requested period alone.
/// Failing outright there would leave the user with no engine at all, strictly
/// worse than the unnegotiated period the engine ran on before, so the second
/// attempt drops the request.
///
/// Generic over the attempt rather than written inline in [`EngineHandle::new`]
/// so this control flow — one attempt on success, two on failure, both errors in
/// the merged message — is testable without an audio device.
fn spawn_with_fallback<T, E>(
    mut spawn: impl FnMut(bool) -> Result<T, E>,
) -> Result<T, DefaultPeriodRetryError<E>> {
    match spawn(false) {
        Ok(handle) => Ok(handle),
        Err(negotiated) => spawn(true).map_err(|default_period| DefaultPeriodRetryError {
            negotiated,
            default_period,
        }),
    }
}

/// Both engine start attempts failed: the one on the negotiated buffer period
/// and the retry on the device default period. See [`spawn_with_fallback`].
#[derive(Debug, PartialEq, Eq)]
pub struct DefaultPeriodRetryError<E> {
    /// The failure of the attempt the user's settings asked for.
    pub negotiated: E,
    /// The failure of the retry without the negotiated period.
    pub default_period: E,
}

impl<E: core::fmt::Display> core::fmt::Display for DefaultPeriodRetryError<E> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(
            f,
            "{} (retrying with the device default period also failed: {})",
            self.negotiated, self.default_period
        )
    }
}

impl<E: std::error::Error> std::error::Error for DefaultPeriodRetryError<E> {}

/// Why [`EngineHandle::new`] could not start the engine.
pub type EngineBootError = DefaultPeriodRetryError<EngineStartError>;

/// Why one engine start attempt failed.
#[derive(Debug)]
pub enum EngineStartError {
    /// The process has handed out every engine instance identity.
    IdentityExhausted,
    /// The audio thread or its output stream did not start.
    AudioThread(AudioThreadError),
}

impl core::fmt::Display for EngineStartError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::IdentityExhausted => f.write_str("Native engine instance identity exhausted"),
            Self::AudioThread(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for EngineStartError {}

impl From<AudioThreadError> for EngineStartError {
    fn from(error: AudioThreadError) -> Self {
        Self::AudioThread(error)
    }
}

/// Why the engine refused a graph command before it reached the ring.
///
/// Built on the control thread only: every refusal here is decided before a
/// command crosses to the callback, which counts its own refusals and never
/// reports one through this type.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommandError {
    /// The command ring has no free slot.
    QueueFull,
    /// The effect table already holds [`EFFECT_TABLE_CAPACITY`] entries.
    EffectTableFull,
    /// The captured input already feeds [`CRUMBS_CAPTURE_RESERVE`] consumers.
    CaptureBusFull,
    /// The plugin already receives the captured input.
    CaptureConsumerRegistered { plugin_id: usize },
    /// The retirement reclaimer a grown command channel needs is gone.
    ReclaimerGone,
    /// The callback did not drain the ring while a channel swap waited.
    ChannelSwapStalled,
    /// No built-in effect has this wire name.
    UnknownEffectType(String),
    /// The named built-in sounds notes and cannot sit on the master chain.
    NoteSinkOnMasterChain(&'static str),
    /// No built-in parameter has this wire name.
    UnknownParameter(String),
    /// The built-in body refused the engine's sample rate.
    Builtin(TransientShaperError),
}

impl core::fmt::Display for CommandError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::QueueFull => f.write_str("Audio command queue full"),
            Self::EffectTableFull => write!(
                f,
                "effect-table-full: the engine already holds its maximum of \
                 {EFFECT_TABLE_CAPACITY} native devices and plugins"
            ),
            Self::CaptureBusFull => write!(
                f,
                "capture-bus-full: the engine's captured input already feeds its maximum of \
                 {CRUMBS_CAPTURE_RESERVE} consumers"
            ),
            Self::CaptureConsumerRegistered { plugin_id } => write!(
                f,
                "capture-consumer-registered: plugin {plugin_id} already receives the engine's \
                 captured input"
            ),
            Self::ReclaimerGone => {
                f.write_str("engine-not-running: the retirement reclaimer is gone")
            }
            Self::ChannelSwapStalled => f.write_str(
                "command-queue-full: the engine did not drain its command ring while a channel \
                 swap waited",
            ),
            Self::UnknownEffectType(name) => write!(f, "unknown built-in effect type '{name}'"),
            Self::NoteSinkOnMasterChain(name) => write!(
                f,
                "built-in '{name}' sounds notes and belongs on a track chain, not the master \
                 insert chain"
            ),
            Self::UnknownParameter(name) => write!(f, "unknown built-in parameter '{name}'"),
            Self::Builtin(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for CommandError {}

impl From<TransientShaperError> for CommandError {
    fn from(error: TransientShaperError) -> Self {
        Self::Builtin(error)
    }
}

/// How [`EngineHandle::send_graph_batch`] failed.
///
/// The two variants carry the one fact a caller reporting a whole-or-nothing
/// contract needs: whether anything reached the engine.
#[derive(Debug)]
pub enum GraphBatchError {
    /// The batch was refused whole; nothing was pushed.
    Refused(CommandError),
    /// `pushed` of `total` commands were queued before a push failed.
    ///
    /// Unreachable by construction — admission verifies the whole batch fits
    /// before the first push, and only this handle pushes — but a partial
    /// application must never report itself as either whole or refused.
    Partial {
        pushed: usize,
        total: usize,
        error: CommandError,
    },
}

static NEXT_ENGINE_INSTANCE: AtomicU64 = AtomicU64::new(1);

fn reserve_engine_instance_id(next: &AtomicU64) -> Result<u64, EngineStartError> {
    next.try_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
        .map_err(|_| EngineStartError::IdentityExhausted)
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
    /// finally drops its effect — exactly the set [`final_dropped_effect_id`]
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
}

/// A bounded native input request in engine frames.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectTakeRequest {
    pub first_frame: u64,
    pub frame_count: u32,
    pub endpoints: Vec<ProjectTakeEndpoint>,
}

/// A stereo selection from a named input endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectTakeEndpoint {
    pub endpoint: String,
    pub left: u32,
    pub right: u32,
}

/// A completed take, in request endpoint order.
#[derive(Debug, PartialEq)]
pub struct ProjectTake {
    pub first_frame: u64,
    pub channels: Vec<Vec<f32>>,
}

/// A bounded set of track selections sharing qualified endpoint streams.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupedProjectTakeRequest {
    pub first_frame: u64,
    pub frame_count: u32,
    pub routes: Vec<GroupedProjectTakeRoute>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupedProjectTakeRoute {
    pub track_id: String,
    pub endpoint: String,
    pub selection: ProjectTakeSelection,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectTakeSelection {
    Mono(u32),
    Stereo(u32, u32),
}

#[derive(Debug, PartialEq)]
pub struct GroupedProjectTake {
    pub first_frame: u64,
    pub tracks: Vec<GroupedProjectTakeTrack>,
}

#[derive(Debug, PartialEq)]
pub struct GroupedProjectTakeTrack {
    pub track_id: String,
    pub channels: Vec<Vec<f32>>,
}

pub struct GroupedProjectTakeTicket {
    ticket: ProjectTakeTicket,
    tracks: Vec<(String, usize)>,
}

impl GroupedProjectTakeTicket {
    pub fn wait(self) -> Result<GroupedProjectTake, ProjectTakeError> {
        let take = self.ticket.wait()?;
        if take.channels.len() != self.tracks.iter().map(|(_, count)| count).sum::<usize>() {
            return Err(ProjectTakeError::InputFailed);
        }
        let mut channels = take.channels.into_iter();
        let tracks = self
            .tracks
            .into_iter()
            .map(|(track_id, count)| GroupedProjectTakeTrack {
                track_id,
                channels: channels.by_ref().take(count).collect(),
            })
            .collect();
        Ok(GroupedProjectTake {
            first_frame: take.first_frame,
            tracks,
        })
    }
}

/// Why a project take could not be captured.
#[derive(Debug, PartialEq, Eq)]
pub enum ProjectTakeError {
    InvalidRequest,
    UnqualifiedClock,
    Interrupted,
    Deadline,
    InputFailed,
    Overflow,
    Busy,
}

pub struct ProjectTakeTicket {
    receiver: std::sync::mpsc::Receiver<Result<ProjectTake, ProjectTakeError>>,
    cancel: Arc<AtomicBool>,
}

impl ProjectTakeTicket {
    pub fn wait(self) -> Result<ProjectTake, ProjectTakeError> {
        self.receiver
            .recv()
            .unwrap_or(Err(ProjectTakeError::Interrupted))
    }
}

impl Drop for ProjectTakeTicket {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}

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

impl EngineHandle {
    /// Enqueue a bounded take; dropping its ticket cancels the capture.
    pub fn request_project_take(
        &mut self,
        request: ProjectTakeRequest,
    ) -> Result<ProjectTakeTicket, ProjectTakeError> {
        validate_project_take(&request)?;
        self.enqueue_project_take(project_take::PendingRequest::Legacy(request))
    }

    fn enqueue_project_take(
        &mut self,
        request: project_take::PendingRequest,
    ) -> Result<ProjectTakeTicket, ProjectTakeError> {
        let (sender, receiver) = std::sync::mpsc::channel();
        let cancel = Arc::new(AtomicBool::new(false));
        let pending = project_take::PendingProjectTake {
            request,
            engine_epoch: self.instance_id,
            result: sender,
            cancel: Arc::clone(&cancel),
            active: Arc::new(AtomicBool::new(true)),
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(10),
        };
        self.audio_thread.request_project_take(pending)?;
        Ok(ProjectTakeTicket { receiver, cancel })
    }

    pub fn request_grouped_project_take(
        &mut self,
        request: GroupedProjectTakeRequest,
    ) -> Result<GroupedProjectTakeTicket, ProjectTakeError> {
        validate_project_take_window(request.first_frame, request.frame_count)?;
        if request.routes.is_empty() || request.routes.len() > GROUPED_TAKE_MAX_CHANNELS {
            return Err(ProjectTakeError::InvalidRequest);
        }
        let mut plan: Vec<project_take::EndpointPlan> = Vec::new();
        let mut tracks = Vec::new();
        let mut count = 0;
        for route in request.routes {
            if route.track_id.is_empty()
                || route.endpoint.is_empty()
                || tracks.iter().any(|(id, _)| id == &route.track_id)
            {
                return Err(ProjectTakeError::InvalidRequest);
            }
            let selection = match route.selection {
                ProjectTakeSelection::Mono(channel) => vec![channel],
                ProjectTakeSelection::Stereo(left, right) if left != right => vec![left, right],
                ProjectTakeSelection::Stereo(_, _) => return Err(ProjectTakeError::InvalidRequest),
            };
            let width = selection.len();
            if count + width > GROUPED_TAKE_MAX_CHANNELS {
                return Err(ProjectTakeError::InvalidRequest);
            }
            let index = match plan.iter().position(|p| p.endpoint == route.endpoint) {
                Some(index) => index,
                None => {
                    if plan.len() == PROJECT_TAKE_MAX_ENDPOINTS {
                        return Err(ProjectTakeError::InvalidRequest);
                    }
                    plan.push(project_take::EndpointPlan {
                        endpoint: route.endpoint,
                        selections: Vec::new(),
                    });
                    plan.len() - 1
                }
            };
            for channel in selection {
                plan[index].selections.push(project_take::ChannelSelection {
                    source: channel as usize,
                    destination: count,
                });
                count += 1;
            }
            tracks.push((route.track_id, width));
        }
        let pending = project_take::PendingRequest::Grouped {
            first_frame: request.first_frame,
            frame_count: request.frame_count,
            groups: plan,
        };
        let ticket = self.enqueue_project_take(pending)?;
        Ok(GroupedProjectTakeTicket { ticket, tracks })
    }

    pub fn instance_id(&self) -> u64 {
        self.instance_id
    }

    /// Boot the native audio engine (spawns the audio stream).
    ///
    /// Two attempts, the second without the negotiated buffer period — see
    /// [`spawn_with_fallback`] for why the retry exists and what it reports.
    pub fn new() -> Result<Self, EngineBootError> {
        spawn_with_fallback(Self::spawn)
    }

    /// Start the audio thread against a freshly built set of channels.
    ///
    /// Every channel is rebuilt per attempt because a failed stream build
    /// consumes the ends it was given: the command consumer went into the
    /// scheduler, the scheduler and the event producer went into the render
    /// and error callbacks, and the device backend drops those callbacks
    /// along with the stream it could not build. Reusing the producers held
    /// here would leave them writing to ends that no longer exist.
    /// `EngineHandle` is the only place that owns both halves of all three
    /// channels, which is why the retry lives here rather than inside
    /// `spawn_audio_thread`.
    fn spawn(force_default_buffer: bool) -> Result<Self, EngineStartError> {
        // Reserve before opening a stream. Failed construction burns an id;
        // retirement or a fallback start can never reuse an old receipt.
        let instance_id = reserve_engine_instance_id(&NEXT_ENGINE_INSTANCE)?;
        let (tx, rx) = RingBuffer::new(COMMAND_RING_CAPACITY);
        let (diagnostics_tx, diagnostics_reader) = active_midi_rt_diagnostics_channel();
        let (timeline_diagnostics_tx, timeline_diagnostics_reader) =
            timeline_rt_diagnostics_channel();
        let (graph_progress_tx, graph_progress_reader) = graph_progress_channel();
        let (transport_position_tx, transport_position_reader) = transport_position_channel();
        let (meter_tx, meter_reader) = meter_channel();
        let (engine_event_tx, engine_event_rx) = engine_event_channel();
        let (capture_event_tx, capture_event_rx) = engine_event_channel();
        let spawned = spawn_audio_thread_with_diagnostics(
            rx,
            diagnostics_tx,
            timeline_diagnostics_tx,
            graph_progress_tx,
            transport_position_tx,
            meter_tx,
            engine_event_tx,
            // Handing an event ring over here is the whole of asking for
            // capture, and it no longer opens anything: the ends an input
            // open needs are parked on the owner thread, and the first
            // consumer to register opens the device (`Self::push`). Starting
            // the engine therefore touches no input device at all, which is
            // what keeps a Bluetooth headset on its playback profile until a
            // musician actually records — the hands-free renegotiation an
            // input open forces takes the output stream down with it.
            //
            // A refused or absent input never fails engine start — capture is
            // additive (see `audio_thread::open_pending_capture`) — so a
            // refusal is a logged line plus an `Input`-side `EngineEvent`,
            // and the engine runs without capture. The event does not cross
            // the ring a mid-stream error would: a refusal can still be
            // discovered after `open.start` has already handed this producer
            // to a backend that goes on to drop it, so `capture_side` instead
            // stores the refused kind into a slot this handle also carries
            // (`capture_refusal`), and `Self::drain_engine_events` is what
            // turns that stored kind into the one reported `EngineEvent`. One
            // attempt is made per active holder period: another consumer
            // cannot retry a refusal, but a later period gets fresh ends.
            //
            // The open no longer shares the output's startup timeout, because
            // it no longer happens while the engine starts: it runs on the
            // owner thread's command loop instead. A backend that hangs
            // inside `open_default_input` therefore blocks that loop rather
            // than engine start — a `Shutdown` queued behind the request
            // waits until `AUDIO_STREAM_SHUTDOWN_TIMEOUT` gives up on it,
            // exactly as a stranded factory did. Neither the render callback
            // nor the liveness verdict is affected: the output stream is
            // already started, and the liveness verdict is published from
            // its own thread (`spawn_render_stall_watch`), which stays
            // outside the owner thread's path and survives a hung open. On
            // macOS a denied microphone
            // permission does not surface as a refusal at all — CoreAudio
            // opens the stream and delivers silence in place of real input
            // rather than an error, so a denial reads as capture that opened
            // but never carries audio.
            Some(capture_event_tx),
            force_default_buffer,
        )?;

        Ok(Self {
            instance_id,
            command_tx: tx,
            retired_adoption_tx: spawned.retired_adoption_tx,
            audio_thread: spawned.handle,
            next_plugin_id: 1000, // Start high to avoid collision with effect IDs
            effect_registrations: 0,
            // The zero baseline is exact: the diagnostics pair this handle
            // reads is built in this same `spawn` call, and both its ends
            // start from a zeroed snapshot.
            reconciled_effect_refusals: 0,
            capture_consumers: Vec::with_capacity(CRUMBS_CAPTURE_RESERVE),
            timeline_monitors_input: false,
            capture_period_requested: false,
            capture_period_used: false,
            capture_period_revoked: spawned.capture_period_revoked,
            capture_period: spawned.capture_period,
            retired_capture_events: Vec::new(),
            midi_rt_diagnostics: diagnostics_reader,
            timeline_rt_diagnostics: timeline_diagnostics_reader,
            graph_progress: graph_progress_reader,
            transport_position: transport_position_reader,
            meter: meter_reader,
            engine_events: engine_event_rx,
            capture_events: capture_event_rx,
            sample_rate: spawned.sample_rate,
            capture_clock: spawned.capture_clock,
            input_latency_frames: spawned.input_latency_frames,
            capture_refusal: spawned.capture_refusal,
            liveness: spawned.liveness,
            output_stream_fault: spawned.output_stream_fault,
            output_buffer_frames: spawned.output_buffer_frames,
            output_path_frames: spawned.output_path_frames,
            retrospective: spawned.retrospective,
            master_pcm_left_rx: spawned.master_pcm_left_rx,
            master_pcm_right_rx: spawned.master_pcm_right_rx,
        })
    }

    /// The sample rate the running stream renders at.
    pub const fn sample_rate(&self) -> f32 {
        self.sample_rate
    }

    /// Frames of latency the capture path is currently adding — the block the
    /// input device delivers plus the depth its ring settled at — or zero
    /// while capture is not serving.
    ///
    /// Zero means there is no figure, never that there is no delay. It reads
    /// zero when this engine opened no input stream, and it also reads zero
    /// after an open until the ring has filled to its settled depth, after a
    /// stall until it resettles, and while it refills after a block or a
    /// render callback larger than any since the last stall. The figure cannot
    /// be published at open, because it follows the block size the device
    /// turns out to deliver and the slice the render callback turns out to ask
    /// for; the reader writes it each time it settles on a cadence, against a
    /// depth it has just observed, and retracts it whenever it stops serving.
    ///
    /// A recording host offsets a take by this plus the output latency, the
    /// way Logic, Live and Reaper do: what the player hears and where the
    /// take is written are two quantities, and only the second one is this. A
    /// host must therefore wait for a non-zero reading before it trusts one,
    /// rather than compensating a take by zero.
    pub fn input_latency_frames(&self) -> usize {
        self.input_latency_frames.load(Ordering::Relaxed)
    }

    /// Arm retrospective audio retention for exactly one track.
    ///
    /// Allocates about sixty seconds of storage on this thread at the running
    /// stream's sample rate. A later arm replaces the previous target. A
    /// `channels` outside
    /// [`crate::retrospective::RETROSPECTIVE_CHANNEL_RANGE`] disarms instead.
    ///
    /// Opens the input after a successful arm so the capture callback runs —
    /// and fills the ring — before any record consumer registers. Without
    /// this open, pre-record audio never reaches
    /// [`crate::retrospective::RetrospectiveWriter::write_block`].
    pub fn arm_retrospective_capture(&mut self, track_id: usize, channels: usize) {
        if crate::retrospective::RETROSPECTIVE_CHANNEL_RANGE.contains(&channels) {
            self.prepare_capture_period();
        }
        self.retrospective.arm(track_id, self.sample_rate, channels);
        if self.retrospective.target_track_id().is_some() {
            self.request_capture_open();
        } else {
            self.close_unused_capture();
        }
    }

    fn prepare_capture_period(&mut self) {
        if self.capture_period_requested {
            return;
        }
        if self.capture_period_used {
            let (events_tx, events_rx) = engine_event_channel();
            let (control, writer) = crate::retrospective::retrospective_capture();
            let latency = audio_thread::new_input_latency_slot();
            let refusal = audio_thread::new_capture_refusal_slot();
            self.retired_capture_events.push((
                std::mem::replace(&mut self.capture_events, events_rx),
                std::mem::replace(&mut self.capture_refusal, Arc::clone(&refusal)),
            ));
            self.input_latency_frames = Arc::clone(&latency);
            self.retrospective = control;
            self.capture_period_revoked = Arc::new(AtomicBool::new(false));
            self.capture_period = CapturePeriodObservation::new();
            self.audio_thread
                .prepare_capture(audio_thread::CapturePeriod {
                    events: events_tx,
                    latency,
                    refusal,
                    retrospective: writer,
                    revoked: Arc::clone(&self.capture_period_revoked),
                    observation: self.capture_period.clone(),
                });
        }
        self.capture_period_used = false;
    }

    fn request_capture_open(&mut self) {
        if self.capture_period_requested {
            return;
        }
        self.prepare_capture_period();
        self.capture_period_used = true;
        self.capture_period_requested = true;
        self.audio_thread.request_capture_open();
    }

    /// Stop retrospective retention and release its input holder. Accepted
    /// recording consumers keep capture open until their own final release.
    pub fn disarm_retrospective_capture(&mut self) {
        self.retrospective.disarm();
        self.close_unused_capture();
    }

    /// The admitted timeline graph holds capture while any track monitors it.
    pub fn set_timeline_input_monitoring(&mut self, enabled: bool) {
        self.timeline_monitors_input = enabled;
        if enabled {
            self.request_capture_open();
        } else {
            self.close_unused_capture();
        }
    }

    pub fn timeline_input_monitor_ready(&self) -> bool {
        if !self.timeline_monitors_input {
            return false;
        }
        let period = self.capture_period.snapshot();
        self.capture_period.monitor_ready() && !period.closed && period.failure.is_none()
    }

    fn close_unused_capture(&mut self) {
        if !self.capture_period_requested
            || !self.capture_consumers.is_empty()
            || self.timeline_monitors_input
            || self.retrospective.target_track_id().is_some()
        {
            return;
        }
        // Revoke before a later registration can render, even while the
        // owner is still opening or closing this period's device.
        self.capture_period_revoked.store(true, Ordering::Release);
        self.capture_period_requested = false;
        // An in-flight old reader may still publish; detach its slot.
        self.input_latency_frames = audio_thread::new_input_latency_slot();
        self.audio_thread.request_capture_close();
    }

    /// The track id last passed to [`Self::arm_retrospective_capture`], if
    /// still armed from this side.
    pub fn retrospective_capture_target(&self) -> Option<usize> {
        self.retrospective.target_track_id()
    }

    /// Frames the output device's most recent callback asked for — a UI poll
    /// landing between callbacks reads the frame count of the last render,
    /// not a fixed or accumulated figure. Zero before the stream has rendered
    /// its first callback.
    pub fn output_buffer_frames(&self) -> usize {
        self.output_buffer_frames.load(Ordering::Relaxed)
    }

    /// The backend's whole output-path figure — the frames from a callback's
    /// invocation to its first sample reaching the device, as the backend
    /// reports it — published only once two consecutive callbacks agree on
    /// the same reading. Never a figure decided once when the stream opened:
    /// a default-output reroute the backend refreshes mid stream is
    /// reflected once the callbacks that follow it agree again.
    ///
    /// Zero means no figure, not no delay — the same reading rule
    /// [`Self::input_latency_frames`] documents for the capture side: a
    /// backend that reports none for this callback (WASAPI, today), or a
    /// reroute still decaying toward its new reading, reads zero or the
    /// last-agreed figure rather than a guess. A caller wanting what the
    /// device adds beyond its own buffer subtracts
    /// [`Self::output_buffer_frames`] from this.
    pub fn output_path_frames(&self) -> usize {
        self.output_path_frames.load(Ordering::Relaxed)
    }

    /// Whether the output stream's render callback is still being called.
    ///
    /// This is the watchdog's verdict (`audio_thread::RenderLiveness`), not
    /// an inference from the *kind* of error the stream last reported: a
    /// `DeviceChanged` reroute or a recovered WASAPI invalidation both leave
    /// this `true`, because the callback kept running through them. `false`
    /// means no render callback has advanced its counter for the watchdog's
    /// stall window: nothing pushed onto this engine's command ring will be
    /// heard until it renders again. This is state, not a drained event, so
    /// it is a plain `load` — every read after a stall keeps seeing it,
    /// unlike `drain_engine_events`'s one-shot reports.
    pub fn is_rendering(&self) -> bool {
        self.liveness.is_rendering()
    }

    /// Install a control-side callback for the next stalled-to-rendering
    /// transition and return the current rendering verdict.
    ///
    /// The callback runs outside the liveness observer lock once rendering
    /// flips from `false` to `true`, so it may acquire control-side locks
    /// safely. If this returns `true`, the stream is already rendering.
    pub fn observe_render_recovery(&self, on_recovered: impl Fn() + Send + Sync + 'static) -> bool {
        self.liveness
            .install_recovery_observer(Arc::new(on_recovered))
    }

    /// Remove any callback installed by [`Self::observe_render_recovery`].
    pub fn clear_render_recovery_observer(&self) {
        self.liveness.clear_recovery_observer();
    }

    /// The kind of the last non-xrun error the output stream reported, if
    /// any.
    ///
    /// Detail beside [`Self::is_rendering`], not a substitute for it: a
    /// fault can be `Some` while the stream still renders, so a caller that
    /// wants to know whether the engine hears anything reads
    /// `is_rendering`, and reads this only to explain a stall it already
    /// found.
    pub fn output_stream_fault(&self) -> Option<StreamErrorKind> {
        StreamErrorKind::from_slot(self.output_stream_fault.load(Ordering::Relaxed))
    }

    /// Force the render-liveness verdict without a device, for a fixture
    /// that needs to drive the code that reads [`Self::is_rendering`] and
    /// [`Self::output_stream_fault`].
    ///
    /// `fault` is stored beside the stall rather than implied by it: a
    /// caller can simulate a stall with no error to report, or attach the
    /// kind the stream last reported before it stalled.
    #[cfg(any(test, feature = "command-capture-fixture"))]
    pub fn mark_render_stalled(&self, fault: Option<StreamErrorKind>) {
        self.liveness.set_rendering(false);
        if let Some(kind) = fault {
            self.output_stream_fault
                .store(kind.to_slot(), Ordering::Relaxed);
        }
    }

    /// Restore the render-liveness verdict without a device, firing any
    /// installed recovery observer on the `false -> true` transition.
    #[cfg(any(test, feature = "command-capture-fixture"))]
    pub fn mark_render_recovered(&self) {
        self.liveness.set_rendering(true);
    }

    /// Publish one validated batch with all-or-nothing visibility.
    ///
    /// The typed methods below stay the ordinary path; this exists for callers
    /// that validate and build a whole *batch* of commands control-side (the
    /// `AudioGraphBackend` transport). The batch crosses the ring behind a
    /// [`scheduler::GraphCommand::BeginBatch`] fence the audio thread's drain
    /// respects: the callback applies either none of it or all of it between
    /// two rendered blocks, so a live block boundary can never observe half a
    /// topology — a strip without its frame-0 state write, a splice without
    /// its effect registration.
    ///
    /// Ring capacity never bounds an admitted batch: a batch larger than the
    /// ring — or one that finds it congested — reallocates the channel
    /// control-side and hands the engine the new ends through a lock-free
    /// swap fence (see [`EngineHandle::provision_command_channel`]).
    ///
    /// On [`GraphBatchError::Refused`] nothing of the batch was pushed. Only
    /// this handle pushes and only the audio thread pops, so once admission
    /// sees room for fence plus body the pushes cannot fail; the `Partial`
    /// variant exists so that even an impossible failure never reports a
    /// partial application as whole.
    pub fn send_graph_batch(&mut self, ops: Vec<GraphCommand>) -> Result<(), GraphBatchError> {
        self.send_graph_batch_with_headroom(ops, 0)
    }

    /// [`Self::send_graph_batch`], leaving `headroom` slots free behind the
    /// batch for pushes the caller makes immediately afterwards.
    ///
    /// A batch sizes the ring to exactly itself — fence plus body — and then
    /// fills every slot of it, so the next single push onto a ring this batch
    /// provisioned is refused as "queue full" whatever it is. That is a real
    /// outcome, not a theoretical one: the boot ring holds 256, so any batch
    /// from about sixty tracks upwards lands exactly full, and the graph
    /// apply's own follow-up push — the dormant plugin an engine start takes
    /// over — is refused on precisely the projects large enough for a musician
    /// to notice the plugin going silent.
    ///
    /// Reserving is the caller's to ask for, because only the caller knows how
    /// many pushes it is about to make. The reservation changes the provision
    /// arithmetic and nothing else: the batch still pushes fence plus body, so
    /// a caller that asks for headroom it does not use has only made the ring
    /// slightly larger.
    pub fn send_graph_batch_with_headroom(
        &mut self,
        ops: Vec<GraphCommand>,
        headroom: usize,
    ) -> Result<(), GraphBatchError> {
        // Effect-table admission comes before the ring is provisioned, so a
        // batch that cannot fit the shared table never reallocates a channel
        // to carry commands that will be refused one at a time on the way in.
        self.admit_effect_registrations(&ops)
            .map_err(GraphBatchError::Refused)?;
        self.admit_capture_registrations(&ops)
            .map_err(GraphBatchError::Refused)?;

        // The fence occupies a slot of its own alongside the body, and the
        // caller's reservation sits behind both.
        let needed = ops.len() + 1 + headroom;
        if self.command_tx.slots() < needed {
            self.provision_command_channel(needed)
                .map_err(GraphBatchError::Refused)?;
        }

        let total = ops.len();
        if let Err(error) = self.push(GraphCommand::BeginBatch { commands: total }) {
            return Err(GraphBatchError::Refused(error));
        }
        for (pushed, op) in ops.into_iter().enumerate() {
            if let Err(error) = self.push(op) {
                return Err(GraphBatchError::Partial {
                    pushed,
                    total,
                    error,
                });
            }
        }
        Ok(())
    }

    /// Make room for `headroom` single pushes the caller is about to make,
    /// with no batch in front of them.
    ///
    /// The reservation [`Self::send_graph_batch_with_headroom`] makes, for a
    /// caller that pushes outside a batch: a ring a batch left full refuses
    /// the next push as "queue full", so the room is provisioned first. The
    /// audio thread only pops, so room seen here can only grow while this
    /// handle stays borrowed. Nothing holds it once the borrow ends: every
    /// holder of the handle may push, so a caller that pushes under a later
    /// acquisition re-checks [`Self::has_command_headroom`] there.
    ///
    /// Provisioning may wait, boundedly, for the callback to drain the old
    /// ring; a caller must not hold anything else that waits across it.
    pub fn ensure_command_headroom(&mut self, headroom: usize) -> Result<(), CommandError> {
        if self.command_tx.slots() < headroom {
            self.provision_command_channel(headroom)?;
        }
        Ok(())
    }

    /// Whether the ring can take `headroom` more pushes right now. Never
    /// waits: the room only grows while this handle stays borrowed.
    pub fn has_command_headroom(&self, headroom: usize) -> bool {
        self.command_tx.slots() >= headroom
    }

    /// Reallocate the command channel to hold `needed` commands and hand the
    /// audio thread the new ends through a swap fence on the old ring.
    ///
    /// Everything heavy happens on this thread: both new rings are allocated
    /// here, and the callback's part is pointer work — pop the fence (by
    /// construction the old ring's last element, so the old ring is already
    /// drained dry), adopt the new consumer and retirement producer, and hand
    /// the old consumer to the reclaimer. The happens-before is rtrb's own:
    /// the new ends cross inside a command element, so the push that
    /// publishes the fence is the release the adopting pop acquires.
    ///
    /// The retirement ring is co-sized at capacity + 1 — one retirement per
    /// command in the worst case, plus the scheduler's reserved shutdown slot
    /// — preserving the arithmetic behind the boot-time
    /// `RETIREMENT_QUEUE_CAPACITY` at every size, which is what lets the
    /// drain's batch fence never defer an admitted batch for good.
    fn provision_command_channel(&mut self, needed: usize) -> Result<(), CommandError> {
        const SWAP_PUSH_WAIT: std::time::Duration = std::time::Duration::from_secs(1);
        const SWAP_PUSH_INTERVAL: std::time::Duration = std::time::Duration::from_millis(2);

        let capacity = needed.max(self.command_tx.buffer().capacity());
        let (command_tx, command_rx) = RingBuffer::new(capacity);
        let (retired_tx, retired_rx) = RingBuffer::new(capacity + 1);
        self.retired_adoption_tx
            .send(retired_rx)
            .map_err(|_| CommandError::ReclaimerGone)?;

        // The swap fence needs one slot on the old ring. The callback drains
        // the ring every device period, so a full ring frees within
        // milliseconds; one still full after the whole wait means the engine
        // is not draining at all, and the batch refuses rather than blocking
        // the control thread forever. The wait is a wall-clock deadline, not
        // a count of sleeps: a loaded host oversleeps every interval, and a
        // count of them held the caller's engine lock for seconds.
        let mut swap = GraphCommand::SwapCommandChannel {
            commands: command_rx,
            retired_tx,
        };
        let deadline = std::time::Instant::now() + SWAP_PUSH_WAIT;
        loop {
            match self.command_tx.push(swap) {
                Ok(()) => {
                    // Dropping the old producer marks the old ring abandoned,
                    // which is what lets the reclaimer free it once the
                    // callback hands the old consumer over.
                    self.command_tx = command_tx;
                    return Ok(());
                }
                Err(PushError::Full(returned)) => {
                    if std::time::Instant::now() >= deadline {
                        return Err(CommandError::ChannelSwapStalled);
                    }
                    swap = returned;
                    std::thread::sleep(SWAP_PUSH_INTERVAL);
                }
            }
        }
    }

    /// Read the latest fixed numeric MIDI diagnostics outside the audio
    /// callback.
    ///
    /// Reading is also the effect-table ledger's reconciliation point: each
    /// observation returns to [`Self::effect_registrations`] the slots whose
    /// registrations the callback refused since the last one. See
    /// [`Self::return_refused_effect_slots`] for why the diagnostics read is
    /// the seam.
    pub fn midi_rt_diagnostics_snapshot(&mut self) -> ActiveMidiRtDiagnosticsSnapshot {
        let snapshot = self.midi_rt_diagnostics.snapshot();
        self.return_refused_effect_slots(
            snapshot
                .effect_id_collisions
                .saturating_add(snapshot.unsupported_effect_additions),
        );
        snapshot
    }

    /// Return to the ledger the slots whose registrations the callback
    /// refused, by diffing the sum of the cumulative `effect_id_collisions`
    /// and `unsupported_effect_additions` counters against the part of that
    /// sum whose slots have already been returned.
    ///
    /// Both are cumulative refusals the callback counts after this ledger
    /// incremented — a colliding id, and a note-sink built-in refused onto
    /// the master chain — so summing them and diffing once is exact: a
    /// cumulative counter's sum with another is itself cumulative.
    ///
    /// Why the diagnostics read is the seam and not a message from the
    /// callback: the command ring runs control → audio, so it cannot carry a
    /// correction for control-side state, while the diagnostics triple buffer
    /// already runs audio → control and the render callback publishes it
    /// every block.
    ///
    /// Every refusal the callback counts was a registration that crossed
    /// [`Self::push`] and incremented the ledger first — only this handle
    /// pushes — so the diff is exact and the ledger returns to the table
    /// population the callback actually holds. The subtraction saturates
    /// anyway: a count the ledger cannot answer can only come from a counter
    /// that drifted, and clamping at zero merely over-grants headroom the
    /// control side re-refuses on the next observation, where a wrap would
    /// grant it out of nothing.
    ///
    /// The baseline of zero at construction misses no refusal: the channel
    /// pair is built in the same spawn as the scheduler that publishes into
    /// it, both ends start zeroed, and one handle owns one pair — a second
    /// handle is a second engine with its own scheduler and its own
    /// refusals.
    fn return_refused_effect_slots(&mut self, effect_refusals: u64) {
        let refused = effect_refusals.saturating_sub(self.reconciled_effect_refusals);
        if refused == 0 {
            return;
        }
        self.reconciled_effect_refusals = self.reconciled_effect_refusals.saturating_add(refused);
        self.effect_registrations = self
            .effect_registrations
            .saturating_sub(usize::try_from(refused).unwrap_or(usize::MAX));
    }

    /// Read the latest fixed numeric timeline diagnostics outside the audio
    /// callback. Every counter is a timeline command the graph refused, and a
    /// refusal is the alternative to allocating inside the audio deadline.
    pub fn timeline_rt_diagnostics_snapshot(&mut self) -> TimelineRtDiagnosticsSnapshot {
        self.timeline_rt_diagnostics.snapshot()
    }

    /// Read the audio thread's latest progress echo outside the callback.
    ///
    /// This is the control-side queue ledger's release evidence: see
    /// [`GraphProgressSnapshot`] for the happens-before it guarantees and the
    /// lag it may carry. A consumer subtracts only what the snapshot proves
    /// landed, so a lagging echo over-refuses and never under-refuses.
    pub fn graph_progress_snapshot(&mut self) -> GraphProgressSnapshot {
        self.graph_progress.snapshot()
    }

    /// Read where the transport stands, outside the callback.
    ///
    /// Deliberately its own channel rather than a second reading of
    /// [`Self::graph_progress_snapshot`]: that one is the queue ledger's
    /// release evidence and its meaning is a happens-before, not a position a
    /// cursor may draw. Reading it at UI rate would tie the ledger's contract
    /// to the cursor's refresh rate.
    ///
    /// The snapshot may lag by up to one callback, which is what a cursor
    /// wants: it is the last position the engine actually rendered, never a
    /// position it predicts.
    pub fn transport_position_snapshot(&mut self) -> TransportPositionSnapshot {
        self.transport_position.snapshot()
    }

    /// Same monotonic epoch as the callback date, for a caller's query bracket.
    pub fn capture_clock_now(&self) -> (u64, f64) {
        self.capture_clock.now()
    }

    /// Read what the engine's master output, and every timeline track's own
    /// strip, measured, outside the callback.
    ///
    /// Its own channel rather than a field on the transport snapshot, for the
    /// reason [`MeterSnapshot`] gives: a level makes none of the
    /// happens-before claims the position's fields make, and pairing it with
    /// them would say it did.
    ///
    /// Every peak is already held at the engine, so a poll at UI rate reads
    /// the loudest thing each was handed inside the hold window rather than
    /// whichever callback the poll happened to land after.
    pub fn meter_snapshot(&mut self) -> MeterSnapshot {
        self.meter.snapshot()
    }

    /// Pop up to the shorter of `left` and `right` (and the fewer frames both
    /// master PCM rings hold) non-shadowed master samples into planar buffers,
    /// returning the number of frames written to each.
    ///
    /// Consuming, not peeking, and bounded by both rings' `slots()` before
    /// either is popped so the two channels never lose frame alignment even if
    /// a caller's buffers are smaller than the backlog. Runs on the control
    /// side, never in the audio callback.
    pub fn read_master_pcm(&mut self, left: &mut [f32], right: &mut [f32]) -> usize {
        let frames = left
            .len()
            .min(right.len())
            .min(self.master_pcm_left_rx.slots())
            .min(self.master_pcm_right_rx.slots());
        if frames == 0 {
            return 0;
        }
        if self
            .master_pcm_left_rx
            .pop_entire_slice(&mut left[..frames])
            .is_err()
            || self
                .master_pcm_right_rx
                .pop_entire_slice(&mut right[..frames])
                .is_err()
        {
            return 0;
        }
        frames
    }

    /// Discard queued master PCM frames from both analysis rings with EQUAL
    /// cumulative pops on L and R, so global frame alignment never skews when
    /// the callback is preempted between its left and right half-pushes.
    /// A momentary one-channel remainder is left in place for its partner half
    /// to arrive; the bounded iteration cap keeps a stalled producer from
    /// spinning the control caller forever. Never called from the audio callback.
    pub fn clear_master_pcm(&mut self) {
        const MASTER_PCM_CLEAR_CHUNK_FRAMES: usize = 4_096;
        const MASTER_PCM_CLEAR_MAX_ITERS: usize = 64;
        let mut scratch = vec![0.0f32; MASTER_PCM_CLEAR_CHUNK_FRAMES];
        // Paired loop: cumulative L and R popped counts advance by equal frames
        // on every iteration, so stereo global frame IDs can never skew.
        for _ in 0..MASTER_PCM_CLEAR_MAX_ITERS {
            let left_slots = self.master_pcm_left_rx.slots();
            let right_slots = self.master_pcm_right_rx.slots();
            let frames = left_slots
                .min(right_slots)
                .min(MASTER_PCM_CLEAR_CHUNK_FRAMES);
            if frames > 0 {
                if self
                    .master_pcm_left_rx
                    .pop_entire_slice(&mut scratch[..frames])
                    .is_err()
                {
                    break;
                }
                if self
                    .master_pcm_right_rx
                    .pop_entire_slice(&mut scratch[..frames])
                    .is_err()
                {
                    break;
                }
                continue;
            }
            if left_slots == 0 && right_slots == 0 {
                break;
            }
        }
    }

    /// Take every engine event published since the last drain, output-side
    /// ring events, then input-side ring events, then a capture refusal if
    /// one is waiting.
    ///
    /// Consuming, not peeking: an event reported once is reported once. This
    /// runs on the control side, never in the audio callback, so allocating the
    /// `Vec` here — and draining two rings into it — is safe. Two rings
    /// because the output and input backends run their error callbacks on
    /// different threads and `EngineEvent`'s ring is SPSC (see
    /// `audio_thread::PendingCapture`).
    ///
    /// A capture refusal is not on either ring: it is read from
    /// `capture_refusal`, the slot `audio_thread::capture_side` stores into
    /// because a refusal can be discovered after the ring's own producer is
    /// already gone. The swap both clears the slot and reads it atomically,
    /// so a refusal is turned into exactly one trailing `StreamError` on the
    /// first drain after it is stored, and every later drain sees zero.
    pub fn drain_engine_events(&mut self) -> Vec<EngineEvent> {
        let mut events = engine_events::drain_engine_events(&mut self.engine_events);
        events.extend(engine_events::drain_engine_events(&mut self.capture_events));

        let refusal = self.capture_refusal.swap(0, Ordering::Relaxed);
        if let Some(kind) = StreamErrorKind::from_slot(refusal) {
            events.push(EngineEvent::StreamError {
                side: StreamSide::Input,
                kind,
            });
        }

        self.retired_capture_events.retain_mut(|(ring, refusal)| {
            // Observe completion before draining: the owner may still be
            // publishing a refusal after the backend dropped its event sink.
            let complete = ring.is_abandoned() && Arc::strong_count(refusal) == 1;
            events.extend(engine_events::drain_engine_events(ring));
            if let Some(kind) = StreamErrorKind::from_slot(refusal.swap(0, Ordering::Relaxed)) {
                events.push(EngineEvent::StreamError {
                    side: StreamSide::Input,
                    kind,
                });
            }
            !complete
        });
        events
    }

    /// Add a built-in effect to the native rendering graph.
    ///
    /// The type name resolves to a fixed-size address here, on the control
    /// side: the command that crosses the ring may not carry a heap allocation
    /// onto the audio thread (ADR 0020), so an unknown name is refused where
    /// it can be reported rather than counted on the callback after the fact.
    ///
    /// The instance itself is also built here, on the same contract as the
    /// `Box<dyn NativePlugin>` that [`Self::add_plugin`] carries: the audio
    /// thread that applies the command installs or retires it and never
    /// constructs one (`KneadEngine::new` performs its heap allocations on
    /// this thread instead). It is built against `self.sample_rate` — the
    /// rate the stream that this handle commands actually opened at — and
    /// that rate cannot be stale or missing: an `EngineHandle` exists only
    /// after the stream build reported it, so there is no handle to call this
    /// on before the negotiation, exactly as there is no handle to push an
    /// `AddPlugin` onto before one exists.
    ///
    /// A built-in that sounds notes is refused here too: the master insert
    /// chain this method registers onto is effects-only, so an instrument
    /// body belongs on a track chain's generator pass instead of here.
    pub fn add_effect(&mut self, id: usize, plugin_type: &str) -> Result<(), CommandError> {
        let plugin_type = BuiltinEffectType::from_name(plugin_type)
            .ok_or_else(|| CommandError::UnknownEffectType(plugin_type.to_string()))?;
        if plugin_type.sounds_notes() {
            return Err(CommandError::NoteSinkOnMasterChain(plugin_type.name()));
        }
        // A built-in that sounds notes was already refused above, so a
        // built-in reaching this push never sounds notes and carries no
        // store.
        self.push(GraphCommand::AddEffect(
            id,
            PluginCore::builtin(plugin_type, self.sample_rate)?,
            None,
        ))
    }

    /// Update an effect parameter natively. The name resolves to a fixed-size
    /// address on the control side, for the reason given on
    /// [`Self::add_effect`].
    pub fn set_effect_param(
        &mut self,
        id: usize,
        param: &str,
        value: f32,
    ) -> Result<(), CommandError> {
        let param = DeviceParam::from_name(param)
            .ok_or_else(|| CommandError::UnknownParameter(param.to_string()))?;
        self.push(GraphCommand::SetParam(id, param, value))
    }

    /// Bypass or un-bypass an effect or plugin on the native graph.
    ///
    /// A bypassed entry keeps its instance and its state — the professional
    /// convention, so re-enabling it does not reload the plugin — but stops
    /// processing: the signal passes through the device's own latency, and
    /// MIDI queued while bypassed is discarded rather than banked into a burst
    /// of stale note-ons at the moment it is re-enabled.
    pub fn set_bypass(&mut self, id: usize, bypassed: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBypass(id, bypassed))
    }

    /// Add a native plugin (CLAP/VST3) to the audio thread's processing chain.
    /// Returns the assigned plugin ID for future reference.
    pub fn add_plugin(&mut self, plugin: Box<dyn NativePlugin>) -> Result<usize, CommandError> {
        let id = self.reserve_plugin_id();
        self.add_plugin_with_id(id, plugin)?;
        Ok(id)
    }

    /// Reserve a native plugin ID before all runtime-side state is registered.
    pub fn reserve_plugin_id(&mut self) -> usize {
        let id = self.next_plugin_id;
        self.next_plugin_id += 1;
        id
    }

    /// Add a native plugin with an already reserved plugin ID.
    ///
    /// No note store: this route registers a device that transforms a signal
    /// rather than one that plays notes. An instrument arrives through
    /// [`Self::add_hosted_plugin`], or over a batch that ships its own store.
    pub fn add_plugin_with_id(
        &mut self,
        id: usize,
        plugin: Box<dyn NativePlugin>,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AddPlugin(id, plugin, None))
    }

    /// Register a hosted plugin instance, homed detached.
    ///
    /// A hosted instance belongs to the load that created it, not to the
    /// master insert chain: homed there it would render the whole mix through
    /// the instance the moment a user took it off a strip. Homing it detached
    /// means releasing it from a chain returns it to a placement that runs
    /// nowhere.
    ///
    /// The note store travels with the registration, built here because the
    /// audio thread may not allocate one: a hosted instrument that arrived
    /// without one could never be scheduled against.
    pub fn add_hosted_plugin(
        &mut self,
        id: usize,
        plugin: Box<dyn NativePlugin>,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AddHostedPlugin(
            id,
            plugin,
            MidiNoteStore::new(),
        ))
    }

    /// Remove a native plugin from the audio thread.
    pub fn remove_plugin(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemovePlugin(id))
    }

    /// State how many frames a registered device delays its own output by, so
    /// the graph compensates every route that device sits on.
    ///
    /// The dry line the device runs while bypassed is built here, against the
    /// declared figure, because the audio thread may not allocate one.
    pub fn set_effect_latency(
        &mut self,
        effect_id: usize,
        latency_frames: usize,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetEffectLatency {
            effect_id,
            latency_frames,
            dry_delay: CompensationDelay::for_latency(latency_frames),
        })
    }

    /// Feed a native plugin the audio the input device captures, block by
    /// block, alongside the graph audio it already renders.
    ///
    /// Refused before the command crosses the ring — by [`Self::push`], which
    /// holds the ceiling for every route onto it — when the bus is full or
    /// already carries this id. The callback refuses on the same two
    /// conditions but can only count its refusal, and a consumer that was
    /// never registered is indistinguishable from one whose input is silent.
    ///
    /// The plugin need not be on the graph yet. One batch may carry the
    /// registration ahead of the `AddPlugin` that answers it, and until the id
    /// resolves the callback skips it.
    pub fn register_capture_consumer(&mut self, plugin_id: usize) -> Result<(), CommandError> {
        self.prepare_capture_consumer_registration(plugin_id)?
            .commit()
            .map(|_| ())
    }

    /// Reserve the single producer's next registration without publishing a
    /// graph command or acquiring input. The borrower binds its take before
    /// committing, so a render callback cannot outrun that preparation.
    pub fn prepare_capture_consumer_registration(
        &mut self,
        plugin_id: usize,
    ) -> Result<PreparedCaptureRegistration<'_>, CommandError> {
        if self.capture_consumers.contains(&plugin_id) {
            return Err(CommandError::CaptureConsumerRegistered { plugin_id });
        }
        if self.capture_consumers.len() >= CRUMBS_CAPTURE_RESERVE {
            return Err(CommandError::CaptureBusFull);
        }
        if self.command_tx.slots() == 0 {
            return Err(CommandError::QueueFull);
        }
        self.prepare_capture_period();
        let period = self.capture_period.clone();
        Ok(PreparedCaptureRegistration {
            engine: self,
            plugin_id,
            period,
        })
    }

    pub fn is_current_capture_period(&self, expected: &CapturePeriodObservation) -> bool {
        self.capture_period.same_period(expected)
    }

    /// Adopt one weakly owned take service before acquiring its capture holder.
    pub fn adopt_capture_completion_service(
        &self,
        service: Box<dyn CaptureCompletionService>,
    ) -> Result<(), AudioThreadError> {
        self.audio_thread.adopt_capture_completion_service(service)
    }

    /// Stop feeding a native plugin the captured input.
    ///
    /// The ledger slot comes back only if the command reaches the ring: a
    /// failed push leaves the callback still feeding that consumer, and a
    /// ledger that freed the slot anyway would admit a registration the
    /// callback then refuses where nobody can hear it.
    pub fn unregister_capture_consumer(&mut self, plugin_id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::UnregisterCaptureConsumer(plugin_id))
    }

    /// Take an id off the capture ledger, wherever it leaves the bus from.
    fn prune_capture_consumer(&mut self, plugin_id: usize) {
        if let Some(slot) = self
            .capture_consumers
            .iter()
            .position(|held| *held == plugin_id)
        {
            self.capture_consumers.swap_remove(slot);
            self.close_unused_capture();
        }
    }

    /// Send a MIDI note event to a specific plugin (lock-free).
    ///
    /// The live path: the note reaches the plugin at the head of the next
    /// block it is handed. A note that has a timeline position of its own goes
    /// through [`Self::schedule_midi_notes`], which delivers it on the sample
    /// that renders that position.
    pub fn send_midi_note(
        &mut self,
        plugin_id: usize,
        event: plugin_slot::MidiNoteEvent,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SendMidiNote(plugin_id, event))
    }

    /// Write timeline-addressed notes into an instrument's note store.
    ///
    /// The batch is boxed here, on the control thread, because the audio
    /// thread that copies it into the store may neither allocate nor free
    /// (ADR 0020). It lands whole or not at all: a plugin registered without a
    /// store, or a batch past that store's free capacity, is refused on the
    /// callback and counted in
    /// [`ActiveMidiRtDiagnosticsSnapshot::midi_note_batches_refused`], because
    /// only the callback knows what the store is already holding.
    ///
    /// The batch is put in frame order here, and stably, so two notes a
    /// producer wrote for the same sample keep the order it wrote them in. A
    /// plugin must be handed a block's events in non-decreasing time, and the
    /// sort allocates its scratch half — so it belongs on this side of the
    /// ring, and the store refuses a batch that arrives unordered.
    ///
    /// A rewrite is a [`Self::clear_midi_notes`] and this call together. One
    /// [`Self::send_graph_batch`] makes the pair visible to the callback
    /// together, which is what keeps the clear from settling against a store
    /// the replacement has not reached yet: pushed one at a time the two can
    /// land in different drains, and the clear then settles too early —
    /// releasing a note the rewrite only meant to move.
    ///
    /// Visible together is not the same as succeeding together. The clear
    /// cannot fail, but this call still can — refused by the store on the
    /// same terms as any other batch: over capacity, unordered, or naming a
    /// note the store cannot address — and counted in
    /// [`ActiveMidiRtDiagnosticsSnapshot::midi_note_batches_refused`]. A
    /// refusal leaves the clear applied and the window empty regardless: the
    /// sounding note it stripped a note-off from is released at the head of
    /// whatever renders next, exactly as an unreplaced clear would release
    /// it.
    pub fn schedule_midi_notes(
        &mut self,
        plugin_id: usize,
        mut notes: Box<[TimedMidiNote]>,
    ) -> Result<(), CommandError> {
        notes.sort_by_key(|note| note.at_frame);
        self.push(GraphCommand::ScheduleMidiNotes { plugin_id, notes })
    }

    /// Drop an instrument's scheduled notes in the half-open frame window
    /// `from_frame..to_frame`; `0..u64::MAX` clears the store.
    ///
    /// A sounding note whose note-off this window takes away is not released
    /// here. The callback records it and settles it once the whole drain has
    /// applied, against the store that drain left — so a rewrite that moves
    /// the note-off keeps the note sounding, and one that deletes it releases
    /// the note at the head of whatever renders next. That settlement reads
    /// the store the drain ends with, so a clear and its replacement batch
    /// arrive together only when they travel in one
    /// [`Self::send_graph_batch`] — see [`Self::schedule_midi_notes`] for what
    /// a refused replacement leaves behind.
    pub fn clear_midi_notes(
        &mut self,
        plugin_id: usize,
        from_frame: u64,
        to_frame: u64,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::ClearMidiNotes {
            plugin_id,
            from_frame,
            to_frame,
        })
    }

    /// Add a timeline track.
    ///
    /// The track is built here, on the control thread, with every buffer it
    /// will ever need already sized, because the audio thread that installs it
    /// may not allocate.
    pub fn add_track(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::AddTrack(TimelineTrack::new(id)))
    }

    /// Remove a track. It leaves the audio thread over the retirement channel
    /// with every clip it owns; its devices stay loaded but stop processing
    /// until they are placed on another track or removed.
    pub fn remove_track(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveTrack(id))
    }

    /// Route a track's output at the master, a bus, or another track.
    pub fn set_track_output(&mut self, id: usize, target: RouteTarget) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackOutput(id, target))
    }

    /// Mute a track. The mute sits after the fader and before the panner, so a
    /// pre-fader send keeps feeding its bus — the behaviour a cue or monitor
    /// mix depends on.
    pub fn set_track_mute(&mut self, id: usize, muted: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackMute(id, muted))
    }

    /// Close or open a track's pre-fader solo gate — the gate that silences
    /// the tracks the engineer is not soloing. It sits ahead of the send taps,
    /// so a gated track stops feeding its cue and return buses too, which is
    /// what mute deliberately does not do.
    pub fn set_track_solo_gate(&mut self, id: usize, gated: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackSoloGate(id, gated))
    }

    pub fn set_track_solo(&mut self, id: usize, soloed: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackSolo(id, soloed))
    }

    pub fn set_track_solo_safe(&mut self, id: usize, solo_safe: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackSoloSafe(id, solo_safe))
    }

    pub fn set_track_vca(
        &mut self,
        track_id: usize,
        vca_id: Option<usize>,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackVca(track_id, vca_id))
    }

    /// Splice an already registered effect into a track's device chain.
    ///
    /// The line that holds a generator to the depth of the strip's input is
    /// built here, on the control thread, because the audio thread may not
    /// allocate one.
    pub fn insert_track_device(
        &mut self,
        track_id: usize,
        entry: ChainEntry,
        index: usize,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::InsertTrackDevice {
            track_id,
            entry,
            index,
            hold: entry.input_hold(),
        })
    }

    /// Take an effect out of a track's chain without unloading it. A built-in
    /// effect body returns to the master insert chain; a hosted plugin and an
    /// instrument body run nowhere until a chain takes them again, because a
    /// hosted plugin belongs to the load that created it and the master chain
    /// runs effects only.
    pub fn remove_track_device(
        &mut self,
        track_id: usize,
        effect_id: usize,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveTrackDevice {
            track_id,
            effect_id,
        })
    }

    /// Splice an already registered effect into a bus's device chain — the
    /// reverb or delay a send bus exists to host, or the instrument a bus
    /// holds on the same terms a track does, input hold included.
    pub fn insert_bus_device(
        &mut self,
        bus_id: usize,
        entry: ChainEntry,
        index: usize,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::InsertBusDevice {
            bus_id,
            entry,
            index,
            hold: entry.input_hold(),
        })
    }

    pub fn remove_bus_device(
        &mut self,
        bus_id: usize,
        effect_id: usize,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveBusDevice { bus_id, effect_id })
    }

    /// Add a send from a track to a bus at the given tap.
    ///
    /// The send's compensation delay is built here, on the control thread,
    /// because the audio thread may not allocate one.
    pub fn add_send(
        &mut self,
        track_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AddSend {
            track_id,
            bus_id,
            tap,
            level,
            delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
        })
    }

    pub fn remove_send(&mut self, track_id: usize, bus_id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveSend { track_id, bus_id })
    }

    /// Add a bus. A bus may feed the master, another bus, or a track.
    pub fn add_bus(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::AddBus(TimelineBus::new(id)))
    }

    pub fn remove_bus(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveBus(id))
    }

    pub fn set_bus_output(&mut self, id: usize, target: RouteTarget) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusOutput(id, target))
    }

    /// Mute a bus. The mute sits after the fader and before the panner, the
    /// same place it sits on a track.
    pub fn set_bus_mute(&mut self, id: usize, muted: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusMute(id, muted))
    }

    /// Close or open a bus's pre-fader solo gate — the same law as
    /// [`EngineHandle::set_track_solo_gate`].
    pub fn set_bus_solo_gate(&mut self, id: usize, gated: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusSoloGate(id, gated))
    }

    pub fn set_bus_solo(&mut self, id: usize, soloed: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusSolo(id, soloed))
    }

    pub fn set_bus_solo_safe(&mut self, id: usize, solo_safe: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusSoloSafe(id, solo_safe))
    }

    pub fn set_bus_vca(
        &mut self,
        bus_id: usize,
        vca_id: Option<usize>,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusVca(bus_id, vca_id))
    }

    pub fn add_vca(&mut self, vca: TimelineVca) -> Result<(), CommandError> {
        self.push(GraphCommand::AddVca(vca))
    }

    pub fn remove_vca(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveVca(id))
    }

    pub fn set_vca_gain(&mut self, id: usize, gain: f32) -> Result<(), CommandError> {
        self.push(GraphCommand::SetVcaGain(id, gain))
    }

    pub fn set_vca_mute(&mut self, id: usize, muted: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetVcaMute(id, muted))
    }

    pub fn set_vca_solo(&mut self, id: usize, soloed: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetVcaSolo(id, soloed))
    }

    /// Place a clip on a track. `right` may be empty for mono material, which
    /// plays to both outputs. The channels are shared source material and are
    /// never written to again: an edit moves the placement instead, and every
    /// other clip cut from the same take holds this same allocation.
    pub fn add_clip(
        &mut self,
        track_id: usize,
        clip_id: usize,
        left: Arc<[f32]>,
        right: Arc<[f32]>,
        placement: ClipPlacement,
        playback: ClipPlayback,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AddClip(
            track_id,
            TimelineClip::new(clip_id, left, right, placement, playback),
        ))
    }

    pub fn remove_clip(&mut self, track_id: usize, clip_id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveClip(track_id, clip_id))
    }

    /// Move or trim a clip without touching its source material.
    pub fn set_clip_placement(
        &mut self,
        track_id: usize,
        clip_id: usize,
        placement: ClipPlacement,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetClipPlacement(track_id, clip_id, placement))
    }

    /// Re-state a clip's level, fades and rate without touching its source
    /// material.
    pub fn set_clip_playback(
        &mut self,
        track_id: usize,
        clip_id: usize,
        playback: ClipPlayback,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetClipPlayback(track_id, clip_id, playback))
    }

    /// Place the playhead at an absolute timeline frame.
    pub fn seek_frames(&mut self, frame: u64) -> Result<(), CommandError> {
        self.push(GraphCommand::SeekFrames(frame))
    }

    /// Write a mixer parameter at an absolute timeline frame. The stamp is
    /// authoritative, so the same command stream renders the same automation
    /// however the blocks fall; the write's own form decides whether it joins
    /// what is queued or replaces it.
    pub fn automate_param(
        &mut self,
        target: AutomationTarget,
        write: AutomationWrite,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AutomateParam { target, write })
    }

    /// Schedule a built-in device parameter change at an absolute timeline
    /// frame.
    pub fn automate_device_param(
        &mut self,
        effect_id: usize,
        param: DeviceParam,
        value: f32,
        at_frame: u64,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AutomateDeviceParam {
            effect_id,
            param: DeviceParamTarget::Builtin(param),
            value: f64::from(value),
            at_frame,
        })
    }

    /// How many of the scheduler's effect-table slots this handle's ledger
    /// counts — a prediction reconciled against the callback's refusals. See
    /// [`EngineHandle::effect_registrations`].
    pub const fn registered_effect_count(&self) -> usize {
        self.effect_registrations
    }

    /// Refuse now if the shared effect table has no room for `additional`
    /// more registrations.
    ///
    /// A producer that has other state to set up — a plugin instance to keep
    /// in a side map — calls this *before* it
    /// registers any of it, so a full table is reported as an `Err` the user
    /// sees rather than as a registration that appears to succeed and then
    /// dies on the callback. [`EngineHandle::push`] enforces the same ceiling
    /// unconditionally, so skipping this call cannot let a registration past;
    /// it only costs the caller the cleanup it now has to unwind.
    ///
    /// `additional` comes from the caller, so the sum is checked rather than
    /// added: a release build wraps a large request back under the ceiling and
    /// admits it. An overflowing request is a request the table can never hold,
    /// so it reads as the refusal it is.
    pub fn ensure_effect_table_headroom(&self, additional: usize) -> Result<(), CommandError> {
        let requested = self
            .effect_registrations
            .checked_add(additional)
            .ok_or(CommandError::EffectTableFull)?;
        if requested > EFFECT_TABLE_CAPACITY {
            return Err(CommandError::EffectTableFull);
        }
        Ok(())
    }

    /// Walk `ops` in the order the callback will apply them and refuse the
    /// batch if it would ever push the shared effect table past capacity.
    ///
    /// Order matters and netting does not: a batch that retires a device and
    /// registers another fits at capacity, while one that registers first does
    /// not, and the callback applies the batch in exactly this order. Pure
    /// check — [`EngineHandle::push`] commits each delta as its command goes
    /// onto the ring, so counting here as well would double the ledger.
    fn admit_effect_registrations(&self, ops: &[GraphCommand]) -> Result<(), CommandError> {
        let mut count = self.effect_registrations;
        for op in ops {
            match op.effect_table_delta() {
                delta if delta > 0 => {
                    if count + delta as usize > EFFECT_TABLE_CAPACITY {
                        return Err(CommandError::EffectTableFull);
                    }
                    count += delta as usize;
                }
                delta if delta < 0 => count = count.saturating_sub(delta.unsigned_abs()),
                _ => {}
            }
        }
        Ok(())
    }

    /// Walk `ops` the same way and refuse the batch if it would put the input
    /// bus past its reserve, or register an id the bus already carries.
    ///
    /// `GraphCommand` and [`EngineHandle::send_graph_batch`] are both public,
    /// so a batch is a second door onto the bus beside
    /// [`EngineHandle::register_capture_consumer`]. This walk exists for the
    /// same reason [`EngineHandle::admit_effect_registrations`] does: whole-batch
    /// admission, so a batch that would overflow the bus partway through is
    /// refused whole by [`EngineHandle::send_graph_batch`] rather than
    /// reported as [`GraphBatchError::Partial`] once some of it already
    /// reached the ring.
    ///
    /// Order matters and netting does not, for the reason given on
    /// [`EngineHandle::admit_effect_registrations`]; the walk carries the
    /// batch's own unregistrations and removals so a batch that frees a slot
    /// before reusing it is admitted, exactly as the callback will apply it.
    fn admit_capture_registrations(&self, ops: &[GraphCommand]) -> Result<(), CommandError> {
        let mut held = self.capture_consumers.clone();
        for op in ops {
            match capture_ledger_effect(op) {
                Some(CaptureLedgerEffect::Register(id)) => {
                    if held.contains(&id) {
                        return Err(CommandError::CaptureConsumerRegistered { plugin_id: id });
                    }
                    if held.len() >= CRUMBS_CAPTURE_RESERVE {
                        return Err(CommandError::CaptureBusFull);
                    }
                    held.push(id);
                }
                Some(CaptureLedgerEffect::Release(id)) => {
                    if let Some(slot) = held.iter().position(|current| *current == id) {
                        held.swap_remove(slot);
                    }
                }
                None => {}
            }
        }
        Ok(())
    }

    /// The one route onto the command ring, and with it the one place the
    /// effect-table ledger and the capture ledger are kept.
    ///
    /// Both ceilings are enforced here rather than pushed past — the effect
    /// table's and the input bus's. The audio thread's own refusal is a counter
    /// it cannot return to anyone, so past this point the instance is loaded,
    /// reports success, and passes dry audio forever with nothing saying it was
    /// refused.
    ///
    /// [`Self::send_graph_batch`] admits both ledgers whole before it pushes
    /// anything, so a batch that would overflow either one is refused whole
    /// rather than reported as [`GraphBatchError::Partial`] after part of it
    /// already crossed the ring. The effect-table pre-check belongs to the
    /// caller that builds other state before it pushes — a plugin instance —
    /// not to the typed method: [`Self::ensure_effect_table_headroom`] has to
    /// run before that id and that instance exist, so `commands/plugins.rs` is
    /// the route that calls it today, ahead of [`Self::reserve_plugin_id`].
    /// [`Self::add_plugin_with_id`] and
    /// [`Self::add_hosted_plugin`] push straight through with no check
    /// of their own, exactly as [`Self::register_capture_consumer`] does;
    /// all three rely on this push as the ceiling, regardless of whether a
    /// caller checked first.
    fn push(&mut self, command: GraphCommand) -> Result<(), CommandError> {
        let delta = command.effect_table_delta();
        if delta > 0 && self.effect_registrations + delta as usize > EFFECT_TABLE_CAPACITY {
            return Err(CommandError::EffectTableFull);
        }
        // Read before the command is moved onto the ring, applied only once it
        // is: both ledgers follow what actually crossed. Every route onto the
        // ring passes here, including `send_graph_batch`, so a batch cannot
        // move the callback's bus without the ledger seeing it.
        let capture_effect = capture_ledger_effect(&command);
        if let Some(CaptureLedgerEffect::Register(id)) = capture_effect {
            if self.capture_consumers.contains(&id) {
                return Err(CommandError::CaptureConsumerRegistered { plugin_id: id });
            }
            if self.capture_consumers.len() >= CRUMBS_CAPTURE_RESERVE {
                return Err(CommandError::CaptureBusFull);
            }
        }
        self.command_tx
            .push(command)
            .map_err(|_| CommandError::QueueFull)?;
        match capture_effect {
            // The refusals above proved the id absent and the reserve unspent,
            // so this never duplicates an entry nor grows past the capacity
            // the vector was built with.
            Some(CaptureLedgerEffect::Register(id)) => {
                self.capture_consumers.push(id);
                // Every route onto the ring passes here, so this is the one
                // place a consumer's arrival is known, and a registration
                // that was refused above never reaches it. The owner thread
                // opens once per active holder period; additional consumers
                // share the existing capture and its refusal, if any.
                self.request_capture_open();
            }
            Some(CaptureLedgerEffect::Release(id)) => self.prune_capture_consumer(id),
            None => {}
        }
        if delta >= 0 {
            self.effect_registrations += delta as usize;
        } else {
            // Saturating for the floor alone, and the floor is not where the
            // risk is. Every retirement is conditional on the callback finding
            // its target (see [`GraphCommand::effect_table_delta`]), and one
            // that finds nothing leaves the ledger at N-1 while the table
            // stays at N: the drift *grants* headroom that does not exist, so
            // the next registration is admitted here and then refused silently
            // on the callback — the exact failure this ledger removes. What
            // keeps the two in step is the precondition on the sender, not
            // this subtraction: a retirement is only ever sent for a target
            // already resolved against the project the sender holds.
            self.effect_registrations = self
                .effect_registrations
                .saturating_sub(delta.unsigned_abs());
        }
        Ok(())
    }
}

/// An exclusive producer borrow, not an acquired input holder. Dropping it
/// leaves the graph and capture ledger untouched.
pub struct PreparedCaptureRegistration<'engine> {
    engine: &'engine mut EngineHandle,
    plugin_id: usize,
    period: CapturePeriodObservation,
}

impl PreparedCaptureRegistration<'_> {
    pub fn period(&self) -> &CapturePeriodObservation {
        &self.period
    }

    pub fn commit(self) -> Result<CapturePeriodObservation, CommandError> {
        self.engine
            .push(GraphCommand::RegisterCaptureConsumer(self.plugin_id))?;
        Ok(self.period)
    }
}

/// The effect a command finally drops, if it drops one.
///
/// These are exactly the commands [`GraphCommand::effect_table_delta`] scores
/// `-1`: the ones whose target the scheduler removes from the effect table
/// rather than merely detaching, and so the ones whose target it also prunes
/// off the input bus. The control-side capture ledger tracks that set, because
/// an id left on it after its plugin went would refuse a later registration
/// the callback would have taken.
fn final_dropped_effect_id(command: &GraphCommand) -> Option<usize> {
    match command {
        GraphCommand::RemovePlugin(id) => Some(*id),
        GraphCommand::RemoveTrackDeviceRetired { effect_id, .. }
        | GraphCommand::RemoveBusDeviceRetired { effect_id, .. } => Some(*effect_id),
        _ => None,
    }
}

/// What a command does to the capture ledger once it reaches the ring.
enum CaptureLedgerEffect {
    Register(usize),
    Release(usize),
}

/// Classify a command for the capture ledger.
///
/// One classifier, read twice: [`EngineHandle::push`] applies it to what
/// crossed, and [`EngineHandle::admit_capture_registrations`] replays it over a
/// batch before any of it does. A command that moves the callback's bus and is
/// missing here moves it behind the ledger's back, which is the whole failure
/// this classification exists to prevent.
fn capture_ledger_effect(command: &GraphCommand) -> Option<CaptureLedgerEffect> {
    match command {
        GraphCommand::RegisterCaptureConsumer(id) => Some(CaptureLedgerEffect::Register(*id)),
        GraphCommand::UnregisterCaptureConsumer(id) => Some(CaptureLedgerEffect::Release(*id)),
        other => final_dropped_effect_id(other).map(CaptureLedgerEffect::Release),
    }
}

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
fn engine_handle_fixture(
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
    })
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
/// and [`scheduler::AudioScheduler`], which a test can drive directly.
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
) -> Result<(EngineHandle, CaptureLifecycleDriver), EngineStartError> {
    capture_lifecycle_fixture_at_rate(capacity, refuse_input, 48_000.0)
}

#[cfg(feature = "command-capture-fixture")]
pub fn capture_lifecycle_fixture_at_rate(
    capacity: usize,
    refuse_input: bool,
    sample_rate: f32,
) -> Result<(EngineHandle, CaptureLifecycleDriver), EngineStartError> {
    let (command_tx, commands) = RingBuffer::new(capacity);
    let (retired_tx, retired_rx) = RingBuffer::new(scheduler::RETIREMENT_QUEUE_CAPACITY);
    let (retired_adoption_tx, retired_adoptions) = std::sync::mpsc::channel();
    let (midi_tx, midi_reader) = active_midi_rt_diagnostics_channel();
    let (timeline_tx, timeline_reader) = timeline_rt_diagnostics_channel();
    let (progress_tx, progress_reader) = graph_progress_channel();
    let (position_tx, position_reader) = transport_position_channel();
    let (meter_tx, meter_reader) = meter_channel();
    let scheduler = scheduler::AudioScheduler::with_rt_diagnostics(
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
    driver.engine_clock = Some(device::EngineClockObservation {
        domain_id: 1,
        domain_frame: 1000,
        engine_frame: 12,
        engine_epoch: engine.instance_id(),
        valid: true,
    });
    Ok((engine, driver))
}

#[cfg(test)]
mod tests {
    use super::{
        engine_handle_fixture, engine_handle_for_command_capture, reserve_engine_instance_id,
        spawn_with_fallback, CommandError, DefaultPeriodRetryError, EngineStartError,
        GraphBatchError, CRUMBS_CAPTURE_RESERVE, EFFECT_TABLE_CAPACITY,
    };
    use crate::audio_thread::{observed_audio_thread_handle, OwnerCommand};
    use crate::engine_events::{engine_event_channel, EngineEvent, StreamErrorKind, StreamSide};
    use crate::midi::diagnostics::{
        active_midi_rt_diagnostics_channel, ActiveMidiRtDiagnosticsSnapshot,
    };
    use crate::midi::note_store::MidiNoteStore;
    use crate::plugin_slot::NativePlugin;
    use crate::scheduler::{
        graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler,
        BuiltinEffectType, GraphCommand, PluginCore,
    };
    use crate::timeline::timeline_rt_diagnostics_channel;
    use crate::timeline::{ChainEntry, DeviceKind, DeviceParam, TimelineTrack};
    use crate::EngineHandle;
    use rtrb::{Consumer, Producer, RingBuffer};
    use std::any::Any;
    use std::cell::RefCell;
    use std::sync::atomic::Ordering;
    use triple_buffer::Input;

    #[test]
    fn native_grinder_model_engine_identity_is_unique_for_actual_handle_recreation() {
        let (first, _, _) = engine_handle_for_command_capture(8).unwrap();
        let id = first.instance_id();
        drop(first);
        let (next, _, _) = engine_handle_for_command_capture(8).unwrap();
        assert!(next.instance_id() > id);
        let exhausted = std::sync::atomic::AtomicU64::new(u64::MAX);
        assert!(matches!(
            reserve_engine_instance_id(&exhausted),
            Err(EngineStartError::IdentityExhausted)
        ));
        assert_eq!(
            exhausted.load(std::sync::atomic::Ordering::Relaxed),
            u64::MAX
        );
    }

    #[test]
    fn read_master_pcm_pops_matched_planar_frames_and_never_skews_channels() {
        let (mut handle, _, _) = engine_handle_for_command_capture(8).unwrap();
        let (mut left_tx, left_rx) = RingBuffer::new(16);
        let (mut right_tx, right_rx) = RingBuffer::new(16);
        handle.master_pcm_left_rx = left_rx;
        handle.master_pcm_right_rx = right_rx;

        left_tx.push_entire_slice(&[0.25, 0.5, 0.75]).unwrap();
        right_tx.push_entire_slice(&[-0.25, -0.5]).unwrap();

        let mut left = [0.0f32; 4];
        let mut right = [0.0f32; 4];
        let frames = handle.read_master_pcm(&mut left, &mut right);
        assert_eq!(frames, 2);
        assert_eq!(&left[..2], &[0.25, 0.5]);
        assert_eq!(&right[..2], &[-0.25, -0.5]);

        // Left holds one unpaired sample; neither channel advances without the other.
        assert_eq!(handle.read_master_pcm(&mut left, &mut right), 0);

        right_tx.push_entire_slice(&[-0.75]).unwrap();
        left_tx.push_entire_slice(&[1.0, 2.0]).unwrap();
        right_tx.push_entire_slice(&[-1.0, -2.0]).unwrap();

        // Output slice length (2) bounds a ring backlog of 3 frames on both channels.
        let short_frames = handle.read_master_pcm(&mut left[..2], &mut right[..2]);
        assert_eq!(short_frames, 2);
        assert_eq!(left[..2], [0.75, 1.0]);
        assert_eq!(right[..2], [-0.75, -1.0]);
        assert_eq!(handle.master_pcm_left_rx.slots(), 1);
        assert_eq!(handle.master_pcm_right_rx.slots(), 1);
    }

    #[test]
    fn clear_master_pcm_drains_asymmetric_and_multichunk_backlog_for_clean_alignment() {
        let (mut handle, _, _) = engine_handle_for_command_capture(8).unwrap();
        let (mut left_tx, left_rx) = RingBuffer::new(32_000);
        let (mut right_tx, right_rx) = RingBuffer::new(32_000);
        handle.master_pcm_left_rx = left_rx;
        handle.master_pcm_right_rx = right_rx;

        // Empty rings are a no-op.
        handle.clear_master_pcm();
        assert_eq!(handle.master_pcm_left_rx.slots(), 0);
        assert_eq!(handle.master_pcm_right_rx.slots(), 0);

        // (a) Equal multichunk backlog (> one 4_096 chunk) drains both rings to 0.
        let left_backlog = vec![0.5f32; 9_000];
        let right_backlog = vec![-0.5f32; 9_000];
        left_tx.push_entire_slice(&left_backlog).unwrap();
        right_tx.push_entire_slice(&right_backlog).unwrap();

        handle.clear_master_pcm();
        assert_eq!(handle.master_pcm_left_rx.slots(), 0);
        assert_eq!(handle.master_pcm_right_rx.slots(), 0);

        // (b) Producer preempted mid-chunk: 8_000 equal frames pushed, then only the
        // left half of the next 512 frames before clear_master_pcm runs.
        let mut next_value = 0.0f32;
        for _ in 0..8_000 {
            left_tx.push(next_value).unwrap();
            right_tx.push(-next_value).unwrap();
            next_value += 1.0;
        }
        for _ in 0..512 {
            left_tx.push(next_value).unwrap();
            next_value += 1.0;
        }
        assert_eq!(handle.master_pcm_left_rx.slots(), 8_512);
        assert_eq!(handle.master_pcm_right_rx.slots(), 8_000);

        handle.clear_master_pcm();

        // Equal pops advanced both consumers by 8_000: the 512 left-only frames of
        // global IDs 8_000..8_511 remain in L, paired by R once its half lands.
        assert_eq!(handle.master_pcm_left_rx.slots(), 512);
        assert_eq!(handle.master_pcm_right_rx.slots(), 0);

        // Producer completes R's half of IDs 8_000..8_511 with matching values and
        // then pushes the next 4_096 equal frames to both channels.
        let mut late_right_value = 8_000.0f32;
        for _ in 0..512 {
            right_tx.push(-late_right_value).unwrap();
            late_right_value += 1.0;
        }
        for _ in 0..4_096 {
            left_tx.push(next_value).unwrap();
            right_tx.push(-next_value).unwrap();
            next_value += 1.0;
        }

        // Every returned pair must be the same global frame (L = v, R = -v with
        // consecutive values differing by 1.0, so even a 1-frame skew fails).
        let total_expected = 512 + 4_096;
        let mut left_out = [0.0f32; 1_000];
        let mut right_out = [0.0f32; 1_000];
        let mut expected_value = 8_000.0f32;
        let mut total_read = 0usize;
        while total_read < total_expected {
            let frames = handle.read_master_pcm(&mut left_out, &mut right_out);
            assert!(frames > 0, "stalled PCM read after {total_read} frames");
            for index in 0..frames {
                assert_eq!(left_out[index], expected_value);
                assert_eq!(right_out[index], -expected_value);
                assert_eq!(left_out[index], -right_out[index]);
                expected_value += 1.0;
            }
            total_read += frames;
        }
        assert_eq!(total_read, total_expected);
        assert_eq!(expected_value, next_value);
        assert_eq!(handle.read_master_pcm(&mut left_out, &mut right_out), 0);
    }

    /// The pre-built instance a detached-effect batch carries, built here on
    /// the control side exactly as [`crate::EngineHandle::add_effect`] builds
    /// its own — the rate below is the one the capture handle reports.
    fn knead_instance() -> PluginCore {
        PluginCore::builtin(BuiltinEffectType::Knead, 48_000.0).unwrap()
    }

    /// Overwrites whatever it is handed, so a block it never touched is
    /// distinguishable from one it processed.
    struct OverwritingPlugin;

    impl NativePlugin for OverwritingPlugin {
        fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
            for index in 0..num_samples {
                left[index] = 0.25;
                right[index] = 0.25;
            }
        }

        fn name(&self) -> &str {
            "overwriting-plugin"
        }

        fn as_any(&self) -> &dyn Any {
            self
        }

        fn as_any_mut(&mut self) -> &mut dyn Any {
            self
        }
    }

    /// The bypass a user toggles on a natively hosted plugin has to reach the
    /// audio thread to mean anything: the whole point is that the plugin keeps
    /// its instance and its state while its audio passes it by.
    #[test]
    fn set_bypass_reaches_the_scheduler_and_leaves_the_block_untouched() {
        let (mut engine, command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();
        let (retired_tx, _retired_rx) = RingBuffer::new(16);
        let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);

        engine
            .add_plugin_with_id(42, Box::new(OverwritingPlugin))
            .expect("the plugin should reach the graph");
        engine
            .set_bypass(42, true)
            .expect("the bypass should reach the graph");
        scheduler.update_graph();

        let mut left = [0.5f32; 4];
        let mut right = [0.5f32; 4];
        scheduler.process_block(&mut left, &mut right, 4);
        assert_eq!(
            &left, &[0.5; 4],
            "a bypassed plugin must not process the block"
        );

        // And the toggle is a toggle: releasing bypass puts the same instance
        // back on the signal path without reloading it.
        engine
            .set_bypass(42, false)
            .expect("the bypass release should reach the graph");
        scheduler.update_graph();

        let mut left = [0.5f32; 4];
        let mut right = [0.5f32; 4];
        scheduler.process_block(&mut left, &mut right, 4);
        assert_eq!(&left, &[0.25; 4]);
    }

    /// A full-project sync can exceed any fixed ring, and splitting it would
    /// surrender atomicity. Admission must provision instead of refusing: the
    /// channel is reallocated control-side, the scheduler adopts the new ends
    /// through the swap fence, and the whole batch — larger than the boot
    /// ring — applies against an idle engine in one drain.
    #[test]
    fn a_batch_larger_than_the_command_ring_applies_whole_against_an_idle_engine() {
        let (mut engine, command_rx, retired_adoption_rx) =
            engine_handle_for_command_capture(256).unwrap();
        let (retired_tx, _old_retired_rx) = RingBuffer::new(257);
        let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);

        // 150 add/remove pairs plus a survivor: 301 commands, over the 256
        // boot capacity, and every removal exercises the co-sized retirement
        // provisioning too.
        let mut ops = Vec::new();
        for id in 0..150usize {
            ops.push(GraphCommand::AddTrack(TimelineTrack::new(id)));
            ops.push(GraphCommand::RemoveTrack(id));
        }
        ops.push(GraphCommand::AddTrack(TimelineTrack::new(999)));
        assert!(ops.len() + 1 > 256);

        engine
            .send_graph_batch(ops)
            .expect("capacity must be provisioned, not refused");

        // The freshly provisioned retirement ring reached the reclaimer's
        // adoption channel before the swap was published.
        let mut new_retired_rx = retired_adoption_rx
            .try_recv()
            .expect("the swapped-in retirement ring");

        // One drain: swap fence, then the whole batch, atomically. The debug
        // allocator also rejects freeing the abandoned ring on the callback.
        #[cfg(debug_assertions)]
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        #[cfg(not(debug_assertions))]
        scheduler.update_graph();

        assert_eq!(scheduler.timeline().track_count(), 1);
        assert!(scheduler.timeline().track(999).is_some());

        // Everything the batch gave up crossed the new retirement ring: the
        // 150 removed tracks plus the swapped-out old command consumer.
        let retirements = std::thread::spawn(move || {
            let mut count = 0;
            while new_retired_rx.pop().is_ok() {
                count += 1;
            }
            count
        })
        .join()
        .expect("the retirement reclaimer must finish");
        assert_eq!(retirements, 151);
    }

    /// A batch sizes the ring to exactly itself and then fills it, so the next
    /// single push onto that ring is refused however small it is. A caller with
    /// a push of its own to make immediately afterwards — the graph apply, which
    /// hands the engine every plugin loaded before it started — asks for the
    /// slot up front, and the reservation is provisioned rather than pushed.
    #[test]
    fn a_batch_leaves_the_headroom_its_caller_reserved() {
        let boot_capacity = 256;
        let (mut engine, _command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(boot_capacity).unwrap();

        // Fence plus body is exactly the boot ring: without a reservation this
        // batch fits without provisioning and leaves nothing behind it.
        let ops: Vec<GraphCommand> = (0..255usize)
            .map(|id| GraphCommand::AddTrack(TimelineTrack::new(id)))
            .collect();
        assert_eq!(ops.len() + 1, boot_capacity);

        engine
            .send_graph_batch_with_headroom(ops, 1)
            .expect("capacity must be provisioned, not refused");

        assert!(
            engine.command_tx.slots() >= 1,
            "the caller's reserved slot must survive the batch, got {}",
            engine.command_tx.slots()
        );
    }

    /// The typed handle resolves effect type and parameter names to
    /// fixed-size addresses before anything crosses the ring: a command
    /// carrying a `String` would have its allocation freed on the audio
    /// thread when consumed (ADR 0020). An unknown name refuses here, where
    /// it can be reported, instead of being counted on the callback after
    /// the fact — the replacement for the unsupported-type and unmapped-name
    /// counters that path used to feed.
    #[test]
    fn unknown_effect_types_and_parameter_names_refuse_control_side() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();

        assert!(engine.add_effect(7, "not-a-real-effect").is_err());
        assert!(engine.set_effect_param(7, "not_a_real_param", 1.0).is_err());
        assert!(
            command_rx.pop().is_err(),
            "a refused name must not cross the ring"
        );

        // The known names still do — carrying the instance the control side
        // built, for the scheduler to install rather than construct.
        engine
            .add_effect(7, "knead")
            .expect("knead is a built-in type");
        engine
            .set_effect_param(7, "shift_semitones", 3.0)
            .expect("shift_semitones is a knead parameter");
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::AddEffect(id, PluginCore::Knead(_), None)) if id == 7
        ));
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::SetParam(id, DeviceParam::ShiftSemitones, value))
                if id == 7 && value == 3.0
        ));
    }

    /// A built-in that sounds notes is refused control-side, before anything
    /// crosses the ring: the master insert chain [`EngineHandle::add_effect`]
    /// registers onto is effects-only, and an instrument body under its
    /// dry-line contract would shift the chain signal by its declared
    /// latency on every bypass toggle. The refused registration touches
    /// neither the ring nor the ledger, and a plain built-in still lands.
    #[test]
    fn add_effect_refuses_a_built_in_that_sounds_notes() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();

        let before = engine.registered_effect_count();
        let error = engine
            .add_effect(7, "fermenter")
            .expect_err("a note-sink built-in must not register on the master chain");
        assert_eq!(error, CommandError::NoteSinkOnMasterChain("fermenter"));
        assert!(
            error.to_string().contains("master insert chain"),
            "the error must name why the built-in was refused, got: {error}"
        );
        assert_eq!(
            engine.registered_effect_count(),
            before,
            "a refused registration must not touch the ledger"
        );
        assert!(
            command_rx.pop().is_err(),
            "a refused built-in must not cross the ring"
        );

        engine
            .add_effect(7, "knead")
            .expect("knead does not sound notes and still registers");
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::AddEffect(id, PluginCore::Knead(_), None)) if id == 7
        ));
    }

    /// The input tap's ceiling is enforced where the caller hears it. The
    /// callback refuses on the same two conditions, but all it can do is count
    /// the refusal: past that point a consumer that was never registered is
    /// indistinguishable from one whose input happens to be silent.
    #[test]
    fn a_capture_consumer_past_the_reserve_or_already_on_the_bus_refuses_before_the_ring() {
        let (mut engine, command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();

        for id in 0..CRUMBS_CAPTURE_RESERVE {
            engine
                .register_capture_consumer(id)
                .expect("the reserve admits this one");
        }
        let admitted = command_rx.slots();

        let full = engine
            .register_capture_consumer(CRUMBS_CAPTURE_RESERVE)
            .expect_err("the bus is full");
        let duplicate = engine
            .register_capture_consumer(0)
            .expect_err("the bus already holds this id");

        assert_eq!(full, CommandError::CaptureBusFull);
        assert_eq!(
            duplicate,
            CommandError::CaptureConsumerRegistered { plugin_id: 0 }
        );
        assert_eq!(
            command_rx.slots(),
            admitted,
            "a refused registration must not cross the ring"
        );
    }

    #[test]
    fn unregistering_a_capture_consumer_frees_the_ledger_slot_it_held() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();

        for id in 0..CRUMBS_CAPTURE_RESERVE {
            engine
                .register_capture_consumer(id)
                .expect("the reserve admits this one");
        }
        engine
            .unregister_capture_consumer(0)
            .expect("an id on the bus comes off it");
        engine
            .register_capture_consumer(CRUMBS_CAPTURE_RESERVE)
            .expect("the freed slot takes the next consumer");

        let mut sent = Vec::new();
        while let Ok(command) = command_rx.pop() {
            match command {
                GraphCommand::RegisterCaptureConsumer(id) => sent.push((true, id)),
                GraphCommand::UnregisterCaptureConsumer(id) => sent.push((false, id)),
                _ => panic!("the bus methods push nothing else onto the ring"),
            }
        }

        // In order and complete: the callback keeps its own bus by replaying
        // exactly this sequence, so a ledger that agreed only on counts would
        // still leave the two holding different ids.
        let mut expected: Vec<(bool, usize)> =
            (0..CRUMBS_CAPTURE_RESERVE).map(|id| (true, id)).collect();
        expected.push((false, 0));
        expected.push((true, CRUMBS_CAPTURE_RESERVE));
        assert_eq!(sent, expected);
    }

    /// Removing a plugin takes it off the bus on the callback, so the ledger
    /// that guards the bus has to let it go too. A ledger that did not would
    /// refuse the id for the life of the session, on behalf of a consumer the
    /// callback stopped feeding the moment the removal drained.
    #[test]
    fn removing_a_plugin_frees_the_capture_ledger_slot_its_consumer_held() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();

        engine
            .register_capture_consumer(7)
            .expect("an empty bus takes the first consumer");
        engine.remove_plugin(7).expect("the plugin comes off");
        engine
            .register_capture_consumer(7)
            .expect("the removal freed the id, so it registers again");

        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::RegisterCaptureConsumer(7))
        ));
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::RemovePlugin(7))
        ));
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::RegisterCaptureConsumer(7))
        ));
    }

    /// A consumer registering is what opens the input device, so the arrival
    /// of one has to reach the owner thread. A registration this handle
    /// refuses must not: the callback will never feed that consumer, and an
    /// engine that opened a microphone for it would raise the macOS
    /// permission prompt — and renegotiate a Bluetooth headset's profile —
    /// on behalf of a consumer that does not exist. The final accepted release
    /// closes that period; a later registration prepares a fresh period.
    #[test]
    fn registering_a_capture_consumer_requests_the_capture_open() {
        let (mut engine, _command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();
        let (audio_thread, owner_rx) = observed_audio_thread_handle();
        engine.audio_thread = audio_thread;

        engine
            .register_capture_consumer(7)
            .expect("an empty bus takes the first consumer");

        assert!(matches!(owner_rx.try_recv(), Ok(OwnerCommand::OpenCapture)));
        assert!(
            owner_rx.try_recv().is_err(),
            "one registration asks exactly once"
        );

        engine
            .unregister_capture_consumer(7)
            .expect("the consumer comes off the bus");

        assert!(matches!(
            owner_rx.try_recv(),
            Ok(OwnerCommand::CloseCapture)
        ));

        engine
            .register_capture_consumer(7)
            .expect("the release freed the id");
        assert!(matches!(
            owner_rx.try_recv(),
            Ok(OwnerCommand::PrepareCapture(_))
        ));
        assert!(matches!(owner_rx.try_recv(), Ok(OwnerCommand::OpenCapture)));

        engine
            .register_capture_consumer(7)
            .expect_err("an id already on the bus is refused");

        assert!(
            owner_rx.try_recv().is_err(),
            "a refused registration asks for no input device"
        );
    }

    #[test]
    fn only_the_last_accepted_capture_release_closes_input() {
        let (mut engine, mut commands, _retired) = engine_handle_for_command_capture(16).unwrap();
        let (audio_thread, owner) = observed_audio_thread_handle();
        engine.audio_thread = audio_thread;
        engine.register_capture_consumer(7).unwrap();
        engine.register_capture_consumer(8).unwrap();
        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
        assert!(
            owner.try_recv().is_err(),
            "second consumer shares the input"
        );
        engine.unregister_capture_consumer(7).unwrap();
        engine.unregister_capture_consumer(7).unwrap();
        assert!(
            owner.try_recv().is_err(),
            "partial and duplicate release do not close"
        );
        while engine
            .push(GraphCommand::AddTrack(TimelineTrack::new(99)))
            .is_ok()
        {}
        engine
            .unregister_capture_consumer(8)
            .expect_err("full graph ring refuses release");
        assert!(
            owner.try_recv().is_err(),
            "refused release keeps input alive"
        );
        while commands.pop().is_ok() {}
        engine.push(GraphCommand::RemovePlugin(8)).unwrap();
        assert!(
            matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)),
            "Crumbs destroy uses RemovePlugin"
        );
        assert!(owner.try_recv().is_err());
        engine.push(GraphCommand::RemovePlugin(8)).unwrap();
        assert!(
            owner.try_recv().is_err(),
            "duplicate removal cannot close twice"
        );
    }

    /// Arming retrospective capture must open the input even when no record
    /// consumer is on the bus: otherwise the capture callback never runs and
    /// pre-record audio never reaches the ring.
    #[test]
    fn arming_retrospective_capture_opens_input_without_a_capture_consumer() {
        let (mut engine, _command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();
        let (audio_thread, owner_rx) = observed_audio_thread_handle();
        engine.audio_thread = audio_thread;

        assert!(
            engine.capture_consumers.is_empty(),
            "this arm must not depend on a registered capture consumer"
        );

        engine.arm_retrospective_capture(3, 2);

        assert_eq!(engine.retrospective_capture_target(), Some(3));
        assert!(matches!(owner_rx.try_recv(), Ok(OwnerCommand::OpenCapture)));
        assert!(
            engine.capture_consumers.is_empty(),
            "arming must not invent a capture consumer"
        );
        assert!(
            owner_rx.try_recv().is_err(),
            "one successful arm asks exactly once"
        );
    }

    #[test]
    fn arm_only_disarm_closes_capture_and_reopens_a_fresh_period() {
        let (mut engine, _commands, _retired) = engine_handle_for_command_capture(16).unwrap();
        let (audio_thread, owner) = observed_audio_thread_handle();
        engine.audio_thread = audio_thread;
        engine.arm_retrospective_capture(3, 2);
        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
        engine.input_latency_frames.store(512, Ordering::Relaxed);

        engine.disarm_retrospective_capture();

        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)));
        assert_eq!(engine.retrospective_capture_target(), None);
        assert_eq!(engine.input_latency_frames(), 0);
        engine.disarm_retrospective_capture();
        assert!(
            owner.try_recv().is_err(),
            "duplicate disarm cannot close twice"
        );

        engine.arm_retrospective_capture(4, 1);
        assert!(matches!(
            owner.try_recv(),
            Ok(OwnerCommand::PrepareCapture(_))
        ));
        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
        assert_eq!(engine.retrospective_capture_target(), Some(4));
        assert!(owner.try_recv().is_err());
    }

    #[test]
    fn arm_then_take_disarm_keeps_capture_until_the_take_releases() {
        let (mut engine, _commands, _retired) = engine_handle_for_command_capture(16).unwrap();
        let (audio_thread, owner) = observed_audio_thread_handle();
        engine.audio_thread = audio_thread;
        engine.arm_retrospective_capture(3, 2);
        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
        engine.register_capture_consumer(7).unwrap();
        assert!(owner.try_recv().is_err(), "the take shares the armed input");
        engine.input_latency_frames.store(512, Ordering::Relaxed);

        engine.disarm_retrospective_capture();

        assert!(owner.try_recv().is_err(), "disarm must not cut the take");
        assert_eq!(engine.input_latency_frames(), 512);
        engine.unregister_capture_consumer(7).unwrap();
        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)));
        assert_eq!(engine.input_latency_frames(), 0);
        assert!(owner.try_recv().is_err());
    }

    #[test]
    fn take_then_arm_release_keeps_capture_until_the_arm_disarms() {
        let (mut engine, _commands, _retired) = engine_handle_for_command_capture(16).unwrap();
        let (audio_thread, owner) = observed_audio_thread_handle();
        engine.audio_thread = audio_thread;
        engine.register_capture_consumer(7).unwrap();
        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
        engine.arm_retrospective_capture(3, 2);
        assert!(
            owner.try_recv().is_err(),
            "arm must not replace the take's input"
        );
        engine.input_latency_frames.store(512, Ordering::Relaxed);
        engine.unregister_capture_consumer(7).unwrap();
        assert!(
            owner.try_recv().is_err(),
            "the arm independently holds capture"
        );
        assert_eq!(engine.input_latency_frames(), 512);

        engine.disarm_retrospective_capture();

        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)));
        assert_eq!(engine.input_latency_frames(), 0);
        assert!(owner.try_recv().is_err());
    }

    #[test]
    fn repeated_and_refused_retrospective_arms_hold_only_one_capture_period() {
        let (mut engine, _commands, _retired) = engine_handle_for_command_capture(16).unwrap();
        let (audio_thread, owner) = observed_audio_thread_handle();
        engine.audio_thread = audio_thread;
        engine.arm_retrospective_capture(0, 2);
        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
        for track_id in 1..16 {
            engine.arm_retrospective_capture(track_id, 2);
        }
        assert!(
            engine.retrospective_capture_target().unwrap() < 15,
            "an undrained ring eventually refuses a replacement arm"
        );
        assert!(
            owner.try_recv().is_err(),
            "rearms never replace the live input"
        );

        engine.disarm_retrospective_capture();

        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)));
        assert_eq!(engine.retrospective_capture_target(), None);
        engine.disarm_retrospective_capture();
        assert!(
            owner.try_recv().is_err(),
            "one successful arm period releases once"
        );
    }

    #[test]
    fn invalid_retrospective_arm_releases_only_its_previous_holder() {
        for take_active in [false, true] {
            let (mut engine, _commands, _retired) = engine_handle_for_command_capture(16).unwrap();
            let (audio_thread, owner) = observed_audio_thread_handle();
            engine.audio_thread = audio_thread;
            engine.arm_retrospective_capture(3, 2);
            assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
            if take_active {
                engine.register_capture_consumer(7).unwrap();
            }

            engine.arm_retrospective_capture(4, 0);

            assert_eq!(engine.retrospective_capture_target(), None);
            if take_active {
                assert!(owner.try_recv().is_err(), "invalid arm cannot cut a take");
                engine.unregister_capture_consumer(7).unwrap();
            }
            assert!(matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)));
            assert!(owner.try_recv().is_err());
        }
    }

    /// A failed arm (zero channels) leaves the ring disarmed and must not
    /// open the input on behalf of a target that was never installed.
    #[test]
    fn a_failed_retrospective_capture_arm_asks_the_owner_thread_for_nothing() {
        let (mut engine, _command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();
        let (audio_thread, owner_rx) = observed_audio_thread_handle();
        engine.audio_thread = audio_thread;

        engine.arm_retrospective_capture(3, 0);

        assert_eq!(engine.retrospective_capture_target(), None);
        assert!(
            owner_rx.try_recv().is_err(),
            "a refused arm asks for no input device"
        );
    }

    /// The owner thread hears about a registration only once the command has
    /// actually crossed the ring. A refused push leaves the callback with no
    /// consumer to feed, so an engine that asked anyway would raise the macOS
    /// permission prompt — and renegotiate a Bluetooth headset's profile —
    /// on behalf of a consumer that does not exist, and the ledger would hold
    /// an id the callback was never handed. Mutation: move
    /// `request_capture_open` ahead of the `command_tx.push` in
    /// [`EngineHandle::push`] — the owner receiver below then carries an
    /// `OpenCapture`.
    #[test]
    fn a_register_the_ring_refuses_asks_the_owner_thread_for_nothing() {
        let (mut engine, _command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(4).unwrap();
        let (audio_thread, owner_rx) = observed_audio_thread_handle();
        engine.audio_thread = audio_thread;

        // Ordinary commands, so the ring is the only ceiling this reaches:
        // `AddTrack` spends no effect-table slot and touches no capture
        // ledger.
        let mut filled = 0usize;
        while engine
            .push(GraphCommand::AddTrack(TimelineTrack::new(filled)))
            .is_ok()
        {
            filled += 1;
        }

        engine
            .register_capture_consumer(7)
            .expect_err("a full command ring refuses the registration");

        assert!(
            owner_rx.try_recv().is_err(),
            "a registration the ring refused asks for no input device"
        );
        assert!(
            !engine.capture_consumers.contains(&7),
            "a registration the ring refused leaves the ledger holding nothing"
        );
    }

    /// The reserve is a running capacity, not a lifetime budget: a session
    /// that opens and closes recorders one at a time must keep working.
    #[test]
    fn the_capture_reserve_survives_a_full_cycle_of_removals() {
        let (mut engine, _command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(64).unwrap();

        for id in 0..=CRUMBS_CAPTURE_RESERVE {
            engine
                .register_capture_consumer(id)
                .unwrap_or_else(|error| panic!("consumer {id} should register: {error}"));
            engine
                .remove_plugin(id)
                .unwrap_or_else(|error| panic!("plugin {id} should be removable: {error}"));
        }
    }

    /// A batch is the second door onto the bus. Consumers that entered through
    /// it must occupy ledger slots, or the typed path hands out a third
    /// registration the callback silently refuses.
    #[test]
    fn consumers_registered_by_a_batch_fill_the_capture_ledger_the_typed_path_reads() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(64).unwrap();

        engine
            .send_graph_batch(
                (0..CRUMBS_CAPTURE_RESERVE)
                    .map(GraphCommand::RegisterCaptureConsumer)
                    .collect(),
            )
            .expect("a batch that exactly fills the reserve is admitted");
        while command_rx.pop().is_ok() {}

        let refusal = engine
            .register_capture_consumer(CRUMBS_CAPTURE_RESERVE)
            .expect_err("the batch took every slot, so the typed path has none");

        assert_eq!(refusal, CommandError::CaptureBusFull);
        assert_eq!(
            command_rx.slots(),
            0,
            "a refused registration must not cross the ring"
        );
    }

    /// The batch is refused whole, before the ring is provisioned: a batch
    /// applied halfway would leave the callback holding consumers the ledger
    /// never counted.
    #[test]
    fn a_batch_that_overruns_the_capture_reserve_is_refused_before_the_ring() {
        let (mut engine, command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(64).unwrap();
        let untouched = command_rx.slots();

        let overrun = engine
            .send_graph_batch(
                (0..=CRUMBS_CAPTURE_RESERVE)
                    .map(GraphCommand::RegisterCaptureConsumer)
                    .collect(),
            )
            .expect_err("one registration past the reserve refuses the batch");
        assert!(
            matches!(
                &overrun,
                GraphBatchError::Refused(CommandError::CaptureBusFull)
            ),
            "{overrun:?}"
        );

        let duplicate = engine
            .send_graph_batch(vec![
                GraphCommand::RegisterCaptureConsumer(4),
                GraphCommand::RegisterCaptureConsumer(4),
            ])
            .expect_err("a batch may not register one id twice");
        assert!(
            matches!(
                &duplicate,
                GraphBatchError::Refused(CommandError::CaptureConsumerRegistered { plugin_id: 4 })
            ),
            "{duplicate:?}"
        );

        assert_eq!(
            command_rx.slots(),
            untouched,
            "a refused batch puts nothing on the ring, not even its fence"
        );
    }

    #[test]
    fn a_batch_unregistration_frees_the_capture_ledger_slot_it_held() {
        let (mut engine, _command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(64).unwrap();

        engine
            .send_graph_batch(
                (0..CRUMBS_CAPTURE_RESERVE)
                    .map(GraphCommand::RegisterCaptureConsumer)
                    .collect(),
            )
            .expect("a batch that exactly fills the reserve is admitted");
        engine
            .send_graph_batch(vec![GraphCommand::UnregisterCaptureConsumer(0)])
            .expect("an unregistration is always admitted");

        engine
            .register_capture_consumer(CRUMBS_CAPTURE_RESERVE)
            .expect("the freed slot takes the next consumer");
    }

    /// The text each command refusal carries to a host, pinned exactly:
    /// renderer code and specs match several of these prefixes.
    #[test]
    fn command_errors_print_their_messages() {
        let cases = [
            (
                CommandError::QueueFull,
                "Audio command queue full".to_string(),
            ),
            (
                CommandError::EffectTableFull,
                format!(
                    "effect-table-full: the engine already holds its maximum of \
                     {EFFECT_TABLE_CAPACITY} native devices and plugins"
                ),
            ),
            (
                CommandError::CaptureBusFull,
                format!(
                    "capture-bus-full: the engine's captured input already feeds its maximum \
                     of {CRUMBS_CAPTURE_RESERVE} consumers"
                ),
            ),
            (
                CommandError::CaptureConsumerRegistered { plugin_id: 42 },
                "capture-consumer-registered: plugin 42 already receives the engine's captured \
                 input"
                    .to_string(),
            ),
            (
                CommandError::ReclaimerGone,
                "engine-not-running: the retirement reclaimer is gone".to_string(),
            ),
            (
                CommandError::ChannelSwapStalled,
                "command-queue-full: the engine did not drain its command ring while a channel \
                 swap waited"
                    .to_string(),
            ),
            (
                CommandError::UnknownEffectType("wobble".to_string()),
                "unknown built-in effect type 'wobble'".to_string(),
            ),
            (
                CommandError::NoteSinkOnMasterChain("fermenter"),
                "built-in 'fermenter' sounds notes and belongs on a track chain, not the master \
                 insert chain"
                    .to_string(),
            ),
            (
                CommandError::UnknownParameter("wobble".to_string()),
                "unknown built-in parameter 'wobble'".to_string(),
            ),
            (
                CommandError::Builtin(
                    daw_dsp::toaster::transient::TransientShaperError::InvalidSampleRate,
                ),
                "Transient Shaper requires a positive finite sample rate".to_string(),
            ),
        ];
        for (error, message) in cases {
            assert_eq!(error.to_string(), message);
        }
        assert_eq!(
            EngineStartError::IdentityExhausted.to_string(),
            "Native engine instance identity exhausted"
        );
        assert_eq!(
            EngineStartError::from(crate::AudioThreadError::StartupTimedOut).to_string(),
            "Timed out waiting for audio stream startup"
        );
    }

    /// The wire names reach the variant that names them, so a caller reading
    /// the refusal sees the name it sent.
    #[test]
    fn unknown_wire_names_are_refused_with_the_name_sent() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();

        assert_eq!(
            engine.add_effect(1, "wobble"),
            Err(CommandError::UnknownEffectType("wobble".to_string()))
        );
        assert_eq!(
            engine.set_effect_param(1, "wobble", 0.5),
            Err(CommandError::UnknownParameter("wobble".to_string()))
        );
        assert!(command_rx.pop().is_err(), "a refused name crosses nothing");
    }

    #[test]
    fn a_start_that_negotiates_its_period_is_the_only_attempt_made() {
        let requests = RefCell::new(Vec::new());

        let started = spawn_with_fallback(|force_default_buffer| {
            requests.borrow_mut().push(force_default_buffer);
            Ok::<&str, String>("engine on the negotiated period")
        });

        assert_eq!(started, Ok("engine on the negotiated period"));
        // One attempt, and it asked for the negotiated period: a retry here
        // would rebuild a stream that already runs.
        assert_eq!(*requests.borrow(), vec![false]);
    }

    #[test]
    fn a_refused_period_is_retried_once_with_the_device_default() {
        let requests = RefCell::new(Vec::new());

        let started = spawn_with_fallback(|force_default_buffer| {
            requests.borrow_mut().push(force_default_buffer);
            if force_default_buffer {
                Ok("engine on the device default period")
            } else {
                Err("requested period unsupported".to_string())
            }
        });

        assert_eq!(started, Ok("engine on the device default period"));
        assert_eq!(*requests.borrow(), vec![false, true]);
    }

    #[test]
    fn a_start_that_fails_both_ways_reports_both_failures() {
        let requests = RefCell::new(Vec::new());

        let started = spawn_with_fallback(|force_default_buffer| {
            requests.borrow_mut().push(force_default_buffer);
            Err::<(), String>(if force_default_buffer {
                "no output device available".to_string()
            } else {
                "requested period unsupported".to_string()
            })
        });

        // The first failure is the one that describes the request the user's
        // settings made; dropping it for the retry's message would leave the
        // rejected period invisible.
        assert_eq!(
            started,
            Err(DefaultPeriodRetryError {
                negotiated: "requested period unsupported".to_string(),
                default_period: "no output device available".to_string(),
            })
        );
        assert_eq!(
            started.unwrap_err().to_string(),
            concat!(
                "requested period unsupported (retrying with the device default ",
                "period also failed: no output device available)"
            )
        );
        assert_eq!(*requests.borrow(), vec![false, true]);
    }

    /// Drain everything the handle has queued and report how much there was.
    fn drained(command_rx: &mut Consumer<GraphCommand>) -> usize {
        let mut count = 0;
        while command_rx.pop().is_ok() {
            count += 1;
        }
        count
    }

    /// Fill the ledger with `count` registrations the cheap way: hosted
    /// plugin boxes, one small allocation each. A fill through `add_effect`
    /// builds a real `KneadEngine` per slot — half a megabyte of buffers — so
    /// a capacity-sized fill of those is gigabytes, and the ledger counts a
    /// registration identically whichever population made it. None of the
    /// tests that fill this way read the instances back.
    fn fill_with_cheap_registrations(engine: &mut EngineHandle, count: usize) {
        for id in 0..count {
            engine
                .add_plugin_with_id(900_000 + id, Box::new(OverwritingPlugin))
                .expect("a registration inside the table's capacity must land");
        }
    }

    /// The scheduler holds *one* effect table and three producers fill it: the
    /// project's graph devices, engine-owned plugin instances, and the crumbs
    /// capture slot. A ceiling that counts one of them bounds a strict subset
    /// of what the callback holds, so it lets the other two straight past —
    /// and the audio thread's own refusal is a counter it cannot hand back to
    /// the caller who asked, so a plugin refused there still loads, still
    /// opens its editor, still moves its knobs, and passes dry audio forever
    /// with nothing anywhere saying it was refused.
    ///
    /// Fill the table entirely, then ask for one more: the registration has
    /// to fail control-side, where `load_plugin` propagates the error to the
    /// user, and has to put nothing on the ring for the callback to refuse.
    /// The fill's population is immaterial to the ledger, so it uses the
    /// cheap plugin fill.
    #[test]
    fn a_plugin_past_the_shared_effect_table_is_refused_before_it_is_registered() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(EFFECT_TABLE_CAPACITY + 8).unwrap();

        fill_with_cheap_registrations(&mut engine, EFFECT_TABLE_CAPACITY);
        assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY);

        // The pre-check a producer with state to unwind consults *before* it
        // reserves an id.
        let refused = engine
            .ensure_effect_table_headroom(1)
            .expect_err("a table filled by devices must refuse the next plugin");
        assert_eq!(refused, CommandError::EffectTableFull);
        assert!(
            refused
                .to_string()
                .contains(&EFFECT_TABLE_CAPACITY.to_string()),
            "the refusal must name the ceiling it hit, got: {refused}"
        );

        // And the ledger refuses the registration itself, so a producer that
        // never calls the pre-check still cannot get past the ceiling.
        let registration = engine
            .add_hosted_plugin(9_000, Box::new(OverwritingPlugin))
            .expect_err("the registration itself must be refused, not just the pre-check");
        assert_eq!(registration, refused);

        // Nothing of the refused plugin reached the ring: only the devices
        // are queued, so the callback has nothing to refuse silently.
        assert_eq!(
            drained(&mut command_rx),
            EFFECT_TABLE_CAPACITY,
            "a refused registration must not be pushed"
        );
        assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY);
    }

    /// A ceiling that never gives slots back ratchets downward over a session:
    /// a user who has loaded and unloaded plugins all afternoon hits a limit
    /// that is not there.
    #[test]
    fn retiring_a_plugin_returns_its_slot_to_the_shared_effect_table() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(EFFECT_TABLE_CAPACITY + 8).unwrap();

        fill_with_cheap_registrations(&mut engine, EFFECT_TABLE_CAPACITY - 1);
        engine
            .add_hosted_plugin(9_000, Box::new(OverwritingPlugin))
            .expect("the last slot takes the plugin");
        assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY);
        assert!(engine.ensure_effect_table_headroom(1).is_err());

        engine
            .remove_plugin(9_000)
            .expect("a retirement is never refused for capacity");
        assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY - 1);

        engine
            .add_hosted_plugin(9_001, Box::new(OverwritingPlugin))
            .expect("the retired slot must be available again");
        assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY);
        drained(&mut command_rx);
    }

    /// A graph batch is admitted against the whole table, not against the
    /// devices it happens to carry: plugins loaded through a different command
    /// occupy the same slots. The refusal is whole — the batch's atomicity
    /// means a partial admission is not an option — so not even the fence may
    /// be published.
    #[test]
    fn a_graph_batch_is_admitted_against_the_whole_effect_table() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(EFFECT_TABLE_CAPACITY + 8).unwrap();

        // What matters is that the table is full, not which population
        // filled it.
        fill_with_cheap_registrations(&mut engine, EFFECT_TABLE_CAPACITY);
        assert_eq!(drained(&mut command_rx), EFFECT_TABLE_CAPACITY);

        let refusal = engine
            .send_graph_batch(vec![GraphCommand::AddDetachedEffect(
                2_000_000,
                knead_instance(),
                None,
            )])
            .expect_err("a batch that cannot fit the shared table must be refused");
        assert!(
            matches!(refusal, GraphBatchError::Refused(_)),
            "the refusal must be whole, got: {refusal:?}"
        );
        assert_eq!(
            drained(&mut command_rx),
            0,
            "a refused batch must publish neither its fence nor its body"
        );
    }

    /// Admission walks the batch in the order the callback will apply it, so a
    /// batch that retires a device before registering its replacement fits at
    /// capacity while the same two commands the other way round do not. Net
    /// counting would admit both and let the second one die on the callback.
    #[test]
    fn batch_admission_follows_the_order_the_callback_will_apply() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(EFFECT_TABLE_CAPACITY + 8).unwrap();

        fill_with_cheap_registrations(&mut engine, EFFECT_TABLE_CAPACITY - 1);
        // The retirement below has to be one the callback would really apply,
        // on both ends: `RemoveTrackDeviceRetired` frees a slot only when the
        // strip it names holds the effect it names, and the effect has to be
        // one the table really holds — the cheap fill's hosted ids never join
        // a chain, so a retirement naming one of them would free nothing on
        // the callback while the ledger still decremented, and the ordering
        // assertion would bless a stream the callback refuses. Effect 0 is
        // registered for real, then spliced onto a track, so the retirement
        // is genuine on both ends.
        engine
            .add_plugin_with_id(0, Box::new(OverwritingPlugin))
            .expect("the last slot takes the spliced effect");
        engine.add_track(1).expect("the track registers");
        engine
            .insert_track_device(
                1,
                ChainEntry {
                    effect_id: 0,
                    kind: DeviceKind::Effect,
                },
                0,
            )
            .expect("the splice registers");
        assert_eq!(drained(&mut command_rx), EFFECT_TABLE_CAPACITY + 2);

        engine
            .send_graph_batch(vec![
                GraphCommand::AddDetachedEffect(2_000_000, knead_instance(), None),
                GraphCommand::RemoveTrackDeviceRetired {
                    track_id: 1,
                    effect_id: 0,
                },
            ])
            .expect_err("registering before the retirement lands does not fit");
        assert_eq!(drained(&mut command_rx), 0);

        engine
            .send_graph_batch(vec![
                GraphCommand::RemoveTrackDeviceRetired {
                    track_id: 1,
                    effect_id: 0,
                },
                GraphCommand::AddDetachedEffect(2_000_000, knead_instance(), None),
            ])
            .expect("retiring first frees the slot the registration needs");
        assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY);
        assert_eq!(drained(&mut command_rx), 3, "the fence and both commands");
    }

    /// `additional` is the caller's number and the ceiling check used to add
    /// it unchecked, so a release build wrapped a large request back under the
    /// ceiling and granted headroom for a table that could never hold it. A
    /// request that cannot even be counted is a request to refuse, in the same
    /// wording every other ceiling refusal uses so the caller has one message
    /// to report.
    #[test]
    fn a_headroom_request_too_large_to_count_is_refused() {
        let (mut engine, mut command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(16).unwrap();

        // Any non-zero ledger makes `effect_registrations + usize::MAX`
        // overflow rather than merely exceed the ceiling.
        engine.add_effect(0, "knead").expect("device registers");
        assert_eq!(engine.registered_effect_count(), 1);

        let refused = engine
            .ensure_effect_table_headroom(usize::MAX)
            .expect_err("a request too large to count must be refused, not wrapped");
        assert_eq!(refused, CommandError::EffectTableFull);
        assert!(
            refused
                .to_string()
                .contains(&EFFECT_TABLE_CAPACITY.to_string()),
            "the refusal must name the ceiling it hit, got: {refused}"
        );
        drained(&mut command_rx);
    }

    /// The ledger's whole claim is that it counts the callback's effect table.
    /// Every other assertion in this module reads it against the capacity
    /// constant or against itself, and the scheduler's own tests build their
    /// rings by hand and never involve an `EngineHandle` — so a
    /// [`GraphCommand::effect_table_delta`] arm that names the wrong sign
    /// still compiles, still passes, and silently walks the ceiling away from
    /// the table it bounds. Exhaustiveness makes an author write an arm; only
    /// this comparison makes them write the right one.
    ///
    /// The stream carries one of everything the classification has to tell
    /// apart: registrations, placements that move an effect without
    /// registering one, the whole detach-and-release vocabulary — a chain
    /// removal and a strip removal on both the track and the bus side, each
    /// leaving the effect registered — and retirements that really free a slot
    /// because the strips they name really hold the effects they name.
    #[test]
    fn the_ledger_matches_the_scheduler_effect_table_it_counts() {
        let (mut engine, command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(64).unwrap();
        let (retired_tx, _retired_rx) = RingBuffer::new(64);
        let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);

        engine.add_track(1).expect("the track registers");
        engine.add_bus(50).expect("the bus registers");
        // Two strips that exist to be removed with a device still on them.
        engine.add_track(2).expect("the track registers");
        engine.add_bus(51).expect("the bus registers");

        // Seven registrations: six built-in devices and one hosted plugin,
        // which take their slots from the same table.
        for id in 7..=12 {
            engine.add_effect(id, "knead").expect("device registers");
        }
        engine
            .add_hosted_plugin(9_000, Box::new(OverwritingPlugin))
            .expect("the plugin registers");

        // Placements. A splice moves an effect between chains; it registers
        // nothing, so it must move neither count.
        for (index, effect_id) in (7..=9usize).enumerate() {
            engine
                .insert_track_device(
                    1,
                    ChainEntry {
                        effect_id,
                        kind: DeviceKind::Effect,
                    },
                    index,
                )
                .expect("the track splice registers");
        }
        engine
            .insert_bus_device(
                50,
                ChainEntry {
                    effect_id: 10,
                    kind: DeviceKind::Effect,
                },
                0,
            )
            .expect("the bus splice registers");
        engine
            .insert_track_device(
                2,
                ChainEntry {
                    effect_id: 11,
                    kind: DeviceKind::Effect,
                },
                0,
            )
            .expect("the track splice registers");
        engine
            .insert_bus_device(
                51,
                ChainEntry {
                    effect_id: 12,
                    kind: DeviceKind::Effect,
                },
                0,
            )
            .expect("the bus splice registers");

        // The detach-and-release vocabulary, constructed directly: the graph
        // layer never sends these plain forms — its remove-device retires in
        // one command, because a removal followed by a retirement would run
        // the device over the master mix for the blocks in between. Each
        // leaves its effect registered — returned to the master chain, or
        // detached off a strip that no longer exists — so each must move
        // neither count.
        engine
            .remove_bus_device(50, 10)
            .expect("the bus chain removal registers");
        engine.remove_track(2).expect("the track removal registers");
        engine.remove_bus(51).expect("the bus removal registers");

        scheduler.update_graph();

        assert!(
            scheduler.timeline().track(2).is_none() && scheduler.timeline().bus(51).is_none(),
            "the strip removals must have applied, or the counts below observe nothing"
        );
        assert!(
            scheduler
                .timeline()
                .bus(50)
                .expect("the bus applied")
                .device_chain()
                .is_empty(),
            "the bus chain removal must have applied"
        );
        assert_eq!(
            scheduler.effect_table_len(),
            7,
            "a bus chain removal and two strip removals must free no slot"
        );
        assert_eq!(
            engine.registered_effect_count(),
            7,
            "the ledger must read all three removals as neutral"
        );

        // Effect 10 goes back onto the bus it was taken from, so the
        // retirement below lands on a strip that really holds it.
        engine
            .insert_bus_device(
                50,
                ChainEntry {
                    effect_id: 10,
                    kind: DeviceKind::Effect,
                },
                0,
            )
            .expect("the bus splice registers");

        // Two chain removals that keep the effect registered: it returns to
        // the master insert chain rather than leaving the table.
        engine
            .remove_track_device(1, 8)
            .expect("the chain removal registers");
        engine
            .remove_track_device(1, 9)
            .expect("the chain removal registers");

        // Two retirements that really free their slots.
        engine
            .send_graph_batch(vec![
                GraphCommand::RemoveTrackDeviceRetired {
                    track_id: 1,
                    effect_id: 7,
                },
                GraphCommand::RemoveBusDeviceRetired {
                    bus_id: 50,
                    effect_id: 10,
                },
            ])
            .expect("two retirements against a table with room must be admitted");

        scheduler.update_graph();

        // The two retirements landed on strips that held them, so the table
        // really did give two slots back — without which the equality below
        // could hold on a stream the callback ignored.
        assert_eq!(
            scheduler.effect_table_len(),
            5,
            "the retirements must free exactly the two slots they named"
        );
        assert!(
            scheduler
                .timeline()
                .track(1)
                .expect("the track applied")
                .device_chain()
                .is_empty(),
            "both chain removals and the track retirement must have applied"
        );
        assert!(scheduler
            .timeline()
            .bus(50)
            .expect("the bus applied")
            .device_chain()
            .is_empty());

        assert_eq!(
            engine.registered_effect_count(),
            scheduler.effect_table_len(),
            "the control-side ledger must equal the table it claims to count"
        );
    }

    /// The capture ledger's whole claim is that it holds the ids the
    /// callback's bus holds. Every other capture assertion in this module
    /// reads the ledger against the reserve or against itself, and the
    /// scheduler's own bus tests build their rings by hand and never involve
    /// an `EngineHandle` — so a [`capture_ledger_effect`] arm that classifies
    /// a command as neutral when the callback treats it as a release still
    /// compiles, still passes, and silently walks the two apart. Only this
    /// comparison makes an author write the right arm.
    ///
    /// The stream carries one of everything the classification has to tell
    /// apart: registrations by both doors, a removal that names the plugin
    /// directly, and the two retirements that free an effect through a strip
    /// rather than by name — each landing on a chain that really holds the
    /// effect it names, so the callback really does drop it.
    #[test]
    fn the_capture_ledger_matches_the_bus_it_claims_to_hold() {
        let (mut engine, command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(64).unwrap();
        let (retired_tx, _retired_rx) = RingBuffer::new(64);
        let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);

        // Sorted, because the two sides swap-remove independently: the sets
        // are what must agree, never the order either one happens to hold.
        fn assert_agree(engine: &EngineHandle, scheduler: &AudioScheduler, step: &str) {
            let mut ledger = engine.capture_consumers.clone();
            let mut bus = scheduler.capture_consumers().to_vec();
            ledger.sort_unstable();
            bus.sort_unstable();
            assert_eq!(
                ledger, bus,
                "the ledger must hold exactly the bus it counts, after {step}"
            );
        }

        engine.add_track(1).expect("the track registers");
        engine.add_bus(50).expect("the bus registers");

        // Two plugins that will leave through a strip retirement, and one that
        // leaves by name. The reserve is smaller than that, so they cycle.
        for id in 7..=9usize {
            engine
                .add_hosted_plugin(id, Box::new(OverwritingPlugin))
                .expect("the plugin registers");
        }
        engine
            .insert_track_device(
                1,
                ChainEntry {
                    effect_id: 7,
                    kind: DeviceKind::Effect,
                },
                0,
            )
            .expect("the track splice registers");
        engine
            .insert_bus_device(
                50,
                ChainEntry {
                    effect_id: 8,
                    kind: DeviceKind::Effect,
                },
                0,
            )
            .expect("the bus splice registers");
        scheduler.update_graph();
        assert_agree(
            &engine,
            &scheduler,
            "the graph is built and nothing is on the bus",
        );

        // Door one: the typed method.
        engine
            .register_capture_consumer(7)
            .expect("an empty bus takes the first consumer");
        scheduler.update_graph();
        assert_agree(&engine, &scheduler, "a typed registration");

        // A retirement through the track chain. The handle never names the
        // plugin, so only the classification connects this to the bus.
        engine
            .send_graph_batch(vec![GraphCommand::RemoveTrackDeviceRetired {
                track_id: 1,
                effect_id: 7,
            }])
            .expect("a retirement against a chain that holds it is admitted");
        scheduler.update_graph();
        assert_eq!(
            scheduler.effect_table_len(),
            2,
            "the retirement must really free its slot, or the bus below is compared against nothing"
        );
        assert_agree(&engine, &scheduler, "a track-device retirement");

        // Door two: a batch, filling the reserve.
        engine
            .send_graph_batch(vec![
                GraphCommand::RegisterCaptureConsumer(8),
                GraphCommand::RegisterCaptureConsumer(9),
            ])
            .expect("a batch that exactly fills the reserve is admitted");
        scheduler.update_graph();
        assert_agree(&engine, &scheduler, "a batch registration");

        // A retirement through the bus chain, same argument as the track one.
        engine
            .send_graph_batch(vec![GraphCommand::RemoveBusDeviceRetired {
                bus_id: 50,
                effect_id: 8,
            }])
            .expect("a retirement against a chain that holds it is admitted");
        scheduler.update_graph();
        assert_eq!(
            scheduler.effect_table_len(),
            1,
            "the retirement must really free its slot"
        );
        assert_agree(&engine, &scheduler, "a bus-device retirement");

        // A removal that names the plugin, and an unregistration by batch.
        engine.remove_plugin(9).expect("the plugin comes off");
        scheduler.update_graph();
        assert_agree(&engine, &scheduler, "a plugin removal");

        engine
            .register_capture_consumer(7)
            .expect("the freed slots take a consumer again");
        engine
            .send_graph_batch(vec![GraphCommand::UnregisterCaptureConsumer(7)])
            .expect("an unregistration is always admitted");
        scheduler.update_graph();
        assert_agree(&engine, &scheduler, "a batch unregistration");

        assert!(
            engine.capture_consumers.is_empty(),
            "the stream ended with every consumer gone, so an equality that \
             held on two empty sets throughout would prove nothing"
        );
    }

    /// A capture handle whose diagnostics input stays live beside it.
    ///
    /// [`engine_handle_for_command_capture`] drops the publishing end of the
    /// handle's diagnostics channel, so nothing a test does can ever make
    /// that handle observe anything. Here the input is handed back instead —
    /// to give the scheduler through [`AudioScheduler::with_midi_rt_diagnostics`]
    /// or to write directly — pairing the handle's reader with a publishing
    /// side exactly as a live callback is paired.
    fn handle_with_live_diagnostics_input(
        capacity: usize,
    ) -> (
        EngineHandle,
        Consumer<GraphCommand>,
        Input<ActiveMidiRtDiagnosticsSnapshot>,
    ) {
        let (command_tx, command_rx) = RingBuffer::new(capacity);
        let (diagnostics_tx, diagnostics_reader) = active_midi_rt_diagnostics_channel();
        let (_timeline_diagnostics_tx, timeline_diagnostics_reader) =
            timeline_rt_diagnostics_channel();
        let (_graph_progress_tx, graph_progress_reader) = graph_progress_channel();
        let (_transport_position_tx, transport_position_reader) = transport_position_channel();
        let (_meter_tx, meter_reader) = meter_channel();
        let (_engine_event_tx, engine_event_rx) = engine_event_channel();
        let (_capture_event_tx, capture_event_rx) = engine_event_channel();
        let (retired_adoption_tx, _retired_adoption_rx) = std::sync::mpsc::channel();

        (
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
                crate::audio_thread::new_capture_refusal_slot(),
                crate::audio_thread::new_render_liveness(),
                crate::audio_thread::new_output_stream_fault_slot(),
            )
            .unwrap(),
            command_rx,
            diagnostics_tx,
        )
    }

    /// A collision the ledger counted must give its slot back. The callback
    /// refuses a colliding id before the table takes the instance and returns
    /// the carried instance through the retirement channel, so no retirement
    /// the handle sends will ever name it: without a route back from the
    /// callback the counted slot was permanent, the ledger over-counted
    /// forever, and the shared-table ceiling ratcheted down one registration
    /// per collision.
    #[test]
    fn a_refused_collision_returns_its_ledger_slot_on_the_next_observation() {
        let (mut engine, command_rx, diagnostics_tx) = handle_with_live_diagnostics_input(16);
        let (retired_tx, _retired_rx) = RingBuffer::new(16);
        let mut scheduler = AudioScheduler::with_midi_rt_diagnostics(
            command_rx,
            retired_tx,
            48_000.0,
            diagnostics_tx,
        );

        engine.add_effect(7, "knead").expect("the device registers");
        scheduler.update_graph();
        assert_eq!(engine.registered_effect_count(), 1);

        // A second producer names the same id. The ledger counts the
        // registration — it is a prediction, and the callback has not yet
        // answered — and the callback refuses it before the table moves.
        engine
            .add_plugin_with_id(7, Box::new(OverwritingPlugin))
            .expect("the colliding registration crosses the ring");
        assert_eq!(
            engine.registered_effect_count(),
            2,
            "before the callback answers, the prediction stands"
        );
        scheduler.update_graph();
        assert_eq!(
            scheduler.effect_table_len(),
            1,
            "the colliding id took no table slot"
        );

        // The refusal record crosses as diagnostics — published the way the
        // render callback publishes it after its drain — and the handle's
        // regular diagnostics read is the observation that returns the slot.
        scheduler.publish_midi_rt_diagnostics();
        let snapshot = engine.midi_rt_diagnostics_snapshot();
        assert_eq!(snapshot.effect_id_collisions, 1);
        assert_eq!(
            engine.registered_effect_count(),
            scheduler.effect_table_len(),
            "the refused registration's slot returns on observation"
        );

        // The returned slot is real headroom again, not just a lower number.
        engine
            .add_plugin_with_id(8, Box::new(OverwritingPlugin))
            .expect("the freed slot admits a fresh registration");
        scheduler.update_graph();
        assert_eq!(scheduler.effect_table_len(), 2);
    }

    /// A note-sink built-in refused onto the master chain must give its
    /// ledger slot back too, on the same seam a collision does: a raw
    /// `AddEffect` pushed through `push`/`send_graph_batch` (bypassing
    /// [`crate::EngineHandle::add_effect`]'s own control-side refusal, as a
    /// producer sending a `GraphCommand` batch directly would) still counts
    /// against the ledger as a prediction, and the callback refuses it after
    /// the fact — so without a route back the counted slot would be
    /// permanent.
    #[test]
    fn a_refused_master_chain_sink_returns_its_ledger_slot_on_the_next_observation() {
        let (mut engine, command_rx, diagnostics_tx) = handle_with_live_diagnostics_input(16);
        let (retired_tx, _retired_rx) = RingBuffer::new(16);
        let mut scheduler = AudioScheduler::with_midi_rt_diagnostics(
            command_rx,
            retired_tx,
            48_000.0,
            diagnostics_tx,
        );

        let before = engine.registered_effect_count();
        engine
            .push(GraphCommand::AddEffect(
                7,
                PluginCore::builtin(BuiltinEffectType::Fermenter, 48_000.0).unwrap(),
                Some(MidiNoteStore::new()),
            ))
            .expect("the raw registration crosses the ring");
        assert_eq!(
            engine.registered_effect_count(),
            before + 1,
            "before the callback answers, the prediction stands"
        );
        scheduler.update_graph();
        assert_eq!(
            scheduler.effect_table_len(),
            0,
            "the note-sink took no table slot"
        );

        // The refusal record crosses as diagnostics, exactly as a collision's
        // does, and the handle's regular diagnostics read is the observation
        // that returns the slot.
        scheduler.publish_midi_rt_diagnostics();
        let snapshot = engine.midi_rt_diagnostics_snapshot();
        assert_eq!(snapshot.unsupported_effect_additions, 1);
        assert_eq!(
            engine.registered_effect_count(),
            before,
            "the refused registration's slot must return to the ledger"
        );
    }

    /// Repeated collisions, observed round by round, leave the ledger exactly
    /// on the table population the callback holds — never below it — so a
    /// session of collisions cannot ratchet the shared ceiling down. That
    /// ratchet is the failure mode this ledger exists to prevent, running in
    /// the other direction.
    #[test]
    fn repeated_collisions_leave_the_ledger_on_the_table_population_it_counts() {
        let (mut engine, command_rx, diagnostics_tx) = handle_with_live_diagnostics_input(32);
        let (retired_tx, _retired_rx) = RingBuffer::new(32);
        let mut scheduler = AudioScheduler::with_midi_rt_diagnostics(
            command_rx,
            retired_tx,
            48_000.0,
            diagnostics_tx,
        );

        for id in 7..=8 {
            engine
                .add_effect(id, "knead")
                .expect("the device registers");
        }
        scheduler.update_graph();
        assert_eq!(engine.registered_effect_count(), 2);

        for _ in 0..3 {
            for id in 7..=8 {
                engine
                    .add_plugin_with_id(id, Box::new(OverwritingPlugin))
                    .expect("each colliding registration crosses the ring");
            }
            scheduler.update_graph();
            scheduler.publish_midi_rt_diagnostics();
            engine.midi_rt_diagnostics_snapshot();
            assert_eq!(
                engine.registered_effect_count(),
                scheduler.effect_table_len(),
                "after each round, the ledger still equals the table it counts"
            );
        }

        // The ceiling itself has not moved: the table holds two, and the
        // headroom arithmetic reads exactly those two.
        assert!(engine
            .ensure_effect_table_headroom(EFFECT_TABLE_CAPACITY - 2)
            .is_ok());
        assert!(engine
            .ensure_effect_table_headroom(EFFECT_TABLE_CAPACITY - 1)
            .is_err());
    }

    /// The return saturates. Every collision the callback counts was a
    /// registration the ledger counted first, so a count larger than the
    /// ledger cannot come from a real callback — but a wrap on a drifted
    /// counter would manufacture headroom out of nothing, the one failure
    /// this ledger exists to prevent. The clamp holds the ledger at zero
    /// instead, and a later observation of the same cumulative count returns
    /// nothing further.
    #[test]
    fn a_collision_count_beyond_the_ledger_clamps_at_zero() {
        let (mut engine, _command_rx, mut diagnostics_tx) = handle_with_live_diagnostics_input(16);

        engine.add_effect(7, "knead").expect("the device registers");
        assert_eq!(engine.registered_effect_count(), 1);

        let published = ActiveMidiRtDiagnosticsSnapshot {
            effect_id_collisions: u64::MAX,
            ..Default::default()
        };
        diagnostics_tx.write(published);

        engine.midi_rt_diagnostics_snapshot();
        assert_eq!(
            engine.registered_effect_count(),
            0,
            "a count the ledger cannot answer clamps at zero rather than wrapping"
        );

        // The emptied ledger is still a ledger: headroom reads zero held, not
        // a wrapped holding, and re-observing the same cumulative count
        // returns nothing further.
        assert!(engine
            .ensure_effect_table_headroom(EFFECT_TABLE_CAPACITY)
            .is_ok());
        engine.midi_rt_diagnostics_snapshot();
        assert_eq!(engine.registered_effect_count(), 0);
    }

    /// A handle whose two event producers stay live, for a test that pushes
    /// onto them directly rather than through a running audio thread.
    ///
    /// Neither [`engine_handle_for_command_capture`] nor
    /// `handle_with_live_diagnostics_input` hands its event producers back —
    /// both drop them, because nothing else in this module writes to either
    /// ring by hand. This exists for the one test that does.
    fn engine_handle_with_live_event_producers(
        capacity: usize,
    ) -> (EngineHandle, Producer<EngineEvent>, Producer<EngineEvent>) {
        let (command_tx, _command_rx) = RingBuffer::new(capacity);
        let (_diagnostics_tx, diagnostics_reader) = active_midi_rt_diagnostics_channel();
        let (_timeline_diagnostics_tx, timeline_diagnostics_reader) =
            timeline_rt_diagnostics_channel();
        let (_graph_progress_tx, graph_progress_reader) = graph_progress_channel();
        let (_transport_position_tx, transport_position_reader) = transport_position_channel();
        let (_meter_tx, meter_reader) = meter_channel();
        let (engine_event_tx, engine_event_rx) = engine_event_channel();
        let (capture_event_tx, capture_event_rx) = engine_event_channel();
        let (retired_adoption_tx, _retired_adoption_rx) = std::sync::mpsc::channel();

        (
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
                crate::audio_thread::new_capture_refusal_slot(),
                crate::audio_thread::new_render_liveness(),
                crate::audio_thread::new_output_stream_fault_slot(),
            )
            .unwrap(),
            engine_event_tx,
            capture_event_tx,
        )
    }

    /// [`EngineHandle::drain_engine_events`] merges two rings — output and
    /// input each run their error callback on a different backend thread, so
    /// one `Producer<EngineEvent>` cannot serve both (see
    /// `audio_thread::PendingCapture`). An output-side event pushed first
    /// must still come back before an input-side one pushed after it: the
    /// merge is output-then-input, not push order across the two rings.
    #[test]
    fn drain_engine_events_reports_output_before_input() {
        let (mut engine, mut engine_event_tx, mut capture_event_tx) =
            engine_handle_with_live_event_producers(16);

        engine_event_tx
            .push(EngineEvent::StreamError {
                side: StreamSide::Output,
                kind: StreamErrorKind::Xrun,
            })
            .expect("an empty ring should accept the output-side event");
        capture_event_tx
            .push(EngineEvent::StreamError {
                side: StreamSide::Input,
                kind: StreamErrorKind::DeviceNotAvailable,
            })
            .expect("an empty ring should accept the input-side event");

        assert_eq!(
            engine.drain_engine_events(),
            vec![
                EngineEvent::StreamError {
                    side: StreamSide::Output,
                    kind: StreamErrorKind::Xrun,
                },
                EngineEvent::StreamError {
                    side: StreamSide::Input,
                    kind: StreamErrorKind::DeviceNotAvailable,
                },
            ],
            "the output-side event must be reported before the input-side one"
        );
    }

    /// A capture refusal is not on either ring — `capture_side` cannot always
    /// reach a producer to push into (see its doc) — so it crosses through
    /// `capture_refusal` instead: [`EngineHandle::drain_engine_events`] swaps
    /// the slot back to zero on read and turns a non-zero value into one
    /// trailing `Input`-side `StreamError`, after whatever the two rings
    /// held. A drain that finds the slot already zero reports nothing for
    /// it, so a stored refusal surfaces exactly once. Mutation: replace the
    /// `self.capture_refusal.swap(0, Ordering::Relaxed)` call in
    /// `drain_engine_events` with a `load` — the first drain still reports
    /// the refusal, but the second drain this test also checks then repeats
    /// it instead of coming back empty, and this goes red.
    #[test]
    fn drain_engine_events_reports_a_capture_refusal_once() {
        let (command_tx, _command_rx) = RingBuffer::new(1);
        let (_diagnostics_tx, diagnostics_reader) = active_midi_rt_diagnostics_channel();
        let (_timeline_diagnostics_tx, timeline_diagnostics_reader) =
            timeline_rt_diagnostics_channel();
        let (_graph_progress_tx, graph_progress_reader) = graph_progress_channel();
        let (_transport_position_tx, transport_position_reader) = transport_position_channel();
        let (_meter_tx, meter_reader) = meter_channel();
        let (_engine_event_tx, engine_event_rx) = engine_event_channel();
        let (_capture_event_tx, capture_event_rx) = engine_event_channel();
        let (retired_adoption_tx, _retired_adoption_rx) = std::sync::mpsc::channel();
        let capture_refusal = crate::audio_thread::new_capture_refusal_slot();
        capture_refusal.store(
            StreamErrorKind::DeviceNotAvailable.to_slot(),
            std::sync::atomic::Ordering::Relaxed,
        );

        let mut engine = engine_handle_fixture(
            command_tx,
            retired_adoption_tx,
            diagnostics_reader,
            timeline_diagnostics_reader,
            graph_progress_reader,
            transport_position_reader,
            meter_reader,
            engine_event_rx,
            capture_event_rx,
            capture_refusal,
            crate::audio_thread::new_render_liveness(),
            crate::audio_thread::new_output_stream_fault_slot(),
        )
        .unwrap();

        assert_eq!(
            engine.drain_engine_events(),
            vec![EngineEvent::StreamError {
                side: StreamSide::Input,
                kind: StreamErrorKind::DeviceNotAvailable,
            }],
            "a stored refusal is the whole of the first drain when both rings are empty"
        );
        assert!(
            engine.drain_engine_events().is_empty(),
            "the slot swaps back to zero, so a second drain reports nothing further"
        );
    }

    /// A caller pushing outside a batch onto a ring a batch nearly filled gets
    /// the room it reserved: the loose pushes that follow all land. Mutation:
    /// make `ensure_command_headroom` return `Ok(())` without provisioning, and
    /// the second push is refused as `QueueFull`.
    #[test]
    fn command_headroom_makes_room_for_the_loose_pushes_that_follow() {
        let (mut engine, _command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(4).unwrap();
        for id in 0..3 {
            engine
                .remove_plugin(id)
                .expect("the ring has room for three");
        }

        engine
            .ensure_command_headroom(2)
            .expect("a ring with one slot left can swap in a larger one");

        engine.remove_plugin(10).expect("the first reserved slot");
        engine.remove_plugin(11).expect("the second reserved slot");
    }

    /// A fresh fixture starts rendering with no fault recorded — the same
    /// baseline a freshly opened stream has — and `mark_render_stalled`
    /// clears both, proving [`EngineHandle::is_rendering`] and
    /// [`EngineHandle::output_stream_fault`] read the fixture's own slots
    /// rather than some independent default. Mutation: have
    /// `mark_render_stalled` skip storing the fault when one is given, and
    /// this goes red on the second assertion.
    #[test]
    fn is_rendering_reads_the_flag_the_fixture_clears() {
        let (engine, _command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(64).unwrap();
        assert!(engine.is_rendering());
        assert_eq!(engine.output_stream_fault(), None);

        engine.mark_render_stalled(Some(StreamErrorKind::DeviceChanged));

        assert!(!engine.is_rendering());
        assert_eq!(
            engine.output_stream_fault(),
            Some(StreamErrorKind::DeviceChanged)
        );
    }

    #[test]
    fn observe_render_recovery_notifies_only_on_stall_to_rendering_transitions() {
        let (engine, _command_rx, _retired_adoption_rx) =
            engine_handle_for_command_capture(64).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let observer = move || {
            let _ = tx.send(());
        };

        assert!(engine.observe_render_recovery(observer.clone()));
        assert!(rx.try_recv().is_err());

        engine.mark_render_stalled(None);
        assert!(!engine.observe_render_recovery(observer));
        assert!(rx.try_recv().is_err());

        engine.mark_render_recovered();
        assert!(rx.try_recv().is_ok());
        assert!(rx.try_recv().is_err());

        engine.mark_render_recovered();
        assert!(rx.try_recv().is_err());

        engine.mark_render_stalled(None);
        engine.clear_render_recovery_observer();
        engine.mark_render_recovered();
        assert!(rx.try_recv().is_err());
    }
}
