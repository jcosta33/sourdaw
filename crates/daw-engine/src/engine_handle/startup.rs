use crate::audio_thread::{
    spawn_audio_thread_with_diagnostics, AudioThreadError, AudioThreadOpenConfig,
};
use crate::device::{
    assess_clock_drift_warning_for_platform, BufferSizeRange, InputOutputClockWarning,
    OutputDeviceFallbackNotice, OutputFallbackReason, RequestedAudioDevice,
};
use crate::engine_events::{engine_event_channel, StreamErrorKind};
use crate::midi::diagnostics::active_midi_rt_diagnostics_channel;
use crate::scheduler::graph_progress_channel;
use crate::scheduler::meter_channel;
use crate::scheduler::transport_position_channel;
use crate::scheduler::CRUMBS_CAPTURE_RESERVE;
use crate::timeline::timeline_rt_diagnostics_channel;
use crate::EngineHandle;
use crate::COMMAND_RING_CAPACITY;
use rtrb::RingBuffer;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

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
pub(super) fn spawn_with_fallback<T, E>(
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

pub(super) static NEXT_ENGINE_INSTANCE: AtomicU64 = AtomicU64::new(1);

pub(super) fn reserve_engine_instance_id(next: &AtomicU64) -> Result<u64, EngineStartError> {
    next.try_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
        .map_err(|_| EngineStartError::IdentityExhausted)
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EngineOpenOptions {
    pub requested_buffer_frames: Option<usize>,
    pub requested_output_device: Option<RequestedAudioDevice>,
    pub requested_input_device: Option<RequestedAudioDevice>,
    pub preferred_sample_rate: Option<u32>,
}

pub(crate) fn spawn_with_rate_fallback<T, E>(
    preferred_sample_rate: Option<u32>,
    mut spawn: impl FnMut(Option<u32>) -> Result<T, E>,
    mark_requested: impl FnOnce(&mut T, u32),
) -> Result<T, E> {
    match spawn(preferred_sample_rate) {
        Ok(handle) => Ok(handle),
        Err(primary_err) => {
            let Some(requested_rate) = preferred_sample_rate else {
                return Err(primary_err);
            };
            let mut handle = spawn(None)?;
            mark_requested(&mut handle, requested_rate);
            Ok(handle)
        }
    }
}

impl EngineHandle {
    pub fn instance_id(&self) -> u64 {
        self.instance_id
    }

    /// Boot the native audio engine (spawns the audio stream).
    ///
    /// Two attempts, the second without the negotiated buffer period — see
    /// [`spawn_with_fallback`] for why the retry exists and what it reports.
    pub fn new() -> Result<Self, EngineBootError> {
        Self::open(EngineOpenOptions::default())
    }

    fn spawn_for_device(options: EngineOpenOptions) -> Result<Self, EngineBootError> {
        spawn_with_rate_fallback(
            options.preferred_sample_rate,
            |rate| {
                let attempt = EngineOpenOptions {
                    preferred_sample_rate: rate,
                    ..options.clone()
                };
                spawn_with_fallback(|force_default| Self::spawn(attempt.clone(), force_default))
            },
            |handle, requested_rate| {
                handle.requested_sample_rate = Some(requested_rate);
            },
        )
    }

    /// Boot the native audio engine with explicit open options, falling back to
    /// the device default sample rate, buffer period, or output device if needed.
    pub fn open(options: EngineOpenOptions) -> Result<Self, EngineBootError> {
        let requested_output = options.requested_output_device.clone();
        match Self::spawn_for_device(options.clone()) {
            Ok(handle) => Ok(handle),
            Err(primary_err) => {
                let Some(requested) = requested_output else {
                    return Err(primary_err);
                };
                let fallback_options = EngineOpenOptions {
                    requested_output_device: None,
                    ..options
                };
                let mut handle = Self::spawn_for_device(fallback_options)?;
                handle.requested_output_device = Some(requested.clone());
                handle.output_fallback_notice = Some(OutputDeviceFallbackNotice {
                    requested_device_id: requested.id,
                    requested_device_name: requested.name,
                    granted_device_id: handle.granted_output_device_id.clone(),
                    granted_device_name: handle.granted_output_device_name.clone(),
                    reason: OutputFallbackReason::OpenFailed,
                });
                Ok(handle)
            }
        }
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
    fn spawn(
        options: EngineOpenOptions,
        force_default_buffer: bool,
    ) -> Result<Self, EngineStartError> {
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
            AudioThreadOpenConfig {
                requested_buffer_frames: options.requested_buffer_frames,
                force_default_buffer,
                requested_output_device: options.requested_output_device.clone(),
                requested_input_device: options.requested_input_device.clone(),
                preferred_sample_rate: options.preferred_sample_rate,
            },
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
            requested_buffer_frames: options.requested_buffer_frames,
            negotiated_buffer_frames: spawned.negotiated_buffer_frames,
            supported_buffer_size_range: spawned.supported_buffer_size_range,
            requested_output_device: options.requested_output_device,
            granted_output_device_id: spawned.output_device_id,
            granted_output_device_name: spawned.output_device_name,
            output_fallback_notice: spawned.output_fallback_notice,
            requested_input_device: options.requested_input_device,
            requested_sample_rate: options.preferred_sample_rate,
            supported_sample_rates: spawned.supported_sample_rates,
            active_project_takes: Vec::new(),
        })
    }

    /// The sample rate the running stream renders at.
    pub const fn sample_rate(&self) -> f32 {
        self.sample_rate
    }

    /// The sample rate asked of the device when opening, if any.
    pub const fn requested_sample_rate(&self) -> Option<u32> {
        self.requested_sample_rate
    }

    /// Sample rates advertised as supported by the opened output device.
    pub fn supported_sample_rates(&self) -> &[u32] {
        &self.supported_sample_rates
    }

    /// The preferred buffer size in frames asked of the device when opening.
    pub const fn requested_buffer_frames(&self) -> Option<usize> {
        self.requested_buffer_frames
    }

    /// The buffer size in frames negotiated at stream open, if fixed/known.
    pub const fn negotiated_buffer_frames(&self) -> Option<usize> {
        self.negotiated_buffer_frames
    }

    /// The granted output buffer size in frames: live callback period once
    /// callbacks have arrived, else the size negotiated at open.
    pub fn granted_buffer_frames(&self) -> Option<usize> {
        let live = self.output_buffer_frames();
        if live > 0 {
            Some(live)
        } else {
            self.negotiated_buffer_frames
        }
    }

    /// The device's advertised buffer-size range and step, when reported.
    pub const fn supported_buffer_size_range(&self) -> Option<BufferSizeRange> {
        self.supported_buffer_size_range
    }

    pub fn requested_output_device(&self) -> Option<&RequestedAudioDevice> {
        self.requested_output_device.as_ref()
    }

    pub fn output_device_id(&self) -> Option<&str> {
        self.granted_output_device_id.as_deref()
    }

    pub fn output_device_name(&self) -> Option<&str> {
        self.granted_output_device_name.as_deref()
    }

    pub fn output_fallback_notice(&self) -> Option<&OutputDeviceFallbackNotice> {
        self.output_fallback_notice.as_ref()
    }

    pub fn requested_input_device(&self) -> Option<&RequestedAudioDevice> {
        self.requested_input_device.as_ref()
    }

    pub fn clock_drift_warning(&self) -> Option<InputOutputClockWarning> {
        let requested_input = self.requested_input_device.as_ref()?;
        assess_clock_drift_warning_for_platform(
            self.output_device_id(),
            self.output_device_name(),
            Some(requested_input.id.as_str()),
            requested_input.name.as_deref(),
        )
    }

    /// Whether this engine handle currently owns an active capture consumer or
    /// an in-flight project take.
    pub fn has_active_recording(&self) -> bool {
        !self.capture_consumers.is_empty()
            || self
                .active_project_takes
                .iter()
                .any(|active| active.load(Ordering::Acquire))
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

    /// Same monotonic epoch as the callback date, for a caller's query bracket.
    pub fn capture_clock_now(&self) -> (u64, f64) {
        self.capture_clock.now()
    }
}
