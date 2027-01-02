use super::*;

pub(super) const ENGINE_RATE: f32 = 48_000.0;
pub(super) const DEVICE_CHANNELS: usize = 2;

/// What the device advertises, and what it actually runs. The gap is the
/// ordinary CoreAudio case and the reason the ring observes its cadence.
pub(super) const ADVERTISED_CEILING: usize = 4096;
pub(super) const DELIVERED_BLOCK: usize = 512;
pub(super) const RENDER_READ: usize = 512;

/// Blocks the fake device hands over as soon as its stream starts. Enough
/// to carry the ring past the depth it settles at for that cadence.
pub(super) const BLOCKS_AT_START: usize = 8;

pub(super) fn lifecycle_renderer(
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

/// A machine with no input device.
pub(super) struct AbsentInput;

/// A machine with one, running the engine's own rate.
pub(super) struct PresentInput;

/// One that counts every time it is asked to open, so a test can observe
/// an open that must never happen.
pub(super) struct CountedInput;

/// The same counting open on a machine with no input device, for the
/// tests about what a refusal leaves behind.
pub(super) struct CountedAbsentInput;

pub(super) static OPENS_ATTEMPTED: AtomicUsize = AtomicUsize::new(0);

/// Held for the whole of every test that reads [`OPENS_ATTEMPTED`].
///
/// The counter is one static shared by the whole binary, so a reading
/// taken before a test and compared after it would count the opens of any
/// other test the runner scheduled alongside it. Holding this lock — and
/// zeroing the counter under it — is what makes an absolute count the
/// honest assertion it reads as.
pub(super) static OPEN_COUNTER: Mutex<()> = Mutex::new(());

/// A failing test poisons the lock, and a poisoned lock would fail every
/// later test for a reason that is not its own, so the guard is taken
/// through the poison rather than around it.
pub(super) fn counted_opens() -> MutexGuard<'static, ()> {
    let guard = OPEN_COUNTER.lock().unwrap_or_else(PoisonError::into_inner);
    OPENS_ATTEMPTED.store(0, Ordering::Relaxed);
    guard
}

pub(super) struct OpenTestInput(pub(super) NegotiatedInput);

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
            device_id: None,
            device_name: None,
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
pub(super) struct PanickingInput;

impl InputBackend for PanickingInput {
    type Open = OpenTestInput;

    fn open_default_input(_request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
        panic!("a device backend panicked inside open_default_input");
    }
}

impl OpenInput for OpenTestInput {
    type Stream = ();

    fn negotiated(&self) -> NegotiatedInput {
        self.0.clone()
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

pub(super) fn error_sink() -> StreamErrorFn {
    let (tx, _rx) = engine_event_channel();
    super::stream::stream_error_sink(StreamSide::Input, tx, new_output_stream_fault_slot())
}

/// The ownership handoff `build_audio_stream` builds, in the shape a test
/// can hold both ends of.
pub(super) fn feed_channel() -> (
    super::capture::CaptureFeedSender,
    super::capture::CaptureFeedReceiver,
) {
    super::capture::capture_feed_channel()
}

/// What `build_audio_stream` leaves behind for a caller that asked for
/// capture, with both ends of everything the open publishes into.
pub(super) struct PendingUnderTest {
    pub(super) pending: PendingCapture,
    pub(super) refusal_slot: Arc<AtomicU8>,
    pub(super) feed_rx: CaptureFeedReceiver,
}

pub(super) fn pending_capture() -> PendingUnderTest {
    let (capture_event_tx, _events_rx) = engine_event_channel();
    let (feed_tx, feed_rx) = feed_channel();
    let refusal_slot = new_capture_refusal_slot();

    PendingUnderTest {
        pending: PendingCapture {
            capture_event_tx: Some(capture_event_tx),
            sample_rate: ENGINE_RATE,
            requested_input_device: None,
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
pub(super) struct TestStreams {
    pub(super) capture: Option<()>,
    pub(super) pending: Option<PendingCapture>,
    pub(super) dropped_tx: mpsc::Sender<()>,
}

impl Drop for TestStreams {
    fn drop(&mut self) {
        let _ = self.dropped_tx.send(());
    }
}

/// Start an owner thread over a stream carrying `pending`, answering
/// capture requests through the production handler on backend `B`.
pub(super) fn owner_thread_over<B>(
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
            super::stream::answer_capture_command::<B>(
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
pub(super) fn wait_for_teardown(dropped_rx: &mpsc::Receiver<()>) {
    dropped_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("the owner thread should drop its stream once its queue drains");
}

pub(super) static INPUT_DROPS: AtomicUsize = AtomicUsize::new(0);
pub(super) static OUTPUT_DROPS: AtomicUsize = AtomicUsize::new(0);
pub(super) static WRONG_DROP_THREAD: AtomicBool = AtomicBool::new(false);
pub(super) static REFUSE_SECOND: AtomicUsize = AtomicUsize::new(0);

pub(super) struct LifecycleInput;
pub(super) struct LifecycleOpen(pub(super) NegotiatedInput);
pub(super) struct LifecycleStream {
    pub(super) _capture: CaptureFn,
    pub(super) _errors: StreamErrorFn,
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
        self.0.clone()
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
pub(super) struct LifecycleStreams {
    pub(super) capture: Option<LifecycleStream>,
    pub(super) pending: Option<PendingCapture>,
}
impl Drop for LifecycleStreams {
    fn drop(&mut self) {
        OUTPUT_DROPS.fetch_add(1, Ordering::SeqCst);
        if std::thread::current().name() != Some("sourdaw-audio-owner") {
            WRONG_DROP_THREAD.store(true, Ordering::SeqCst);
        }
    }
}
pub(super) fn lifecycle_engine(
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
    let (mut engine, commands, _retired) = crate::engine_handle_for_command_capture(64).unwrap();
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
            super::stream::answer_capture_command::<LifecycleInput>(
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
pub(super) fn owner_settled(engine: &crate::EngineHandle) {
    let (tx, rx) = mpsc::channel();
    engine
        .audio_thread
        .owner_tx
        .send(super::OwnerCommand::Barrier(tx))
        .unwrap();
    rx.recv_timeout(Duration::from_secs(2))
        .expect("owner commands completed");
}

/// A machine whose input device opens cleanly but whose stream refuses
/// to start — the shape every remaining start-route refusal takes now
/// that the format check moved into `open_default_input`
/// (`cpal_backend::CpalInputBackend::open_default_input`): a backend
/// build error or a play error, both discovered only once `start` runs.
pub(super) struct BusyStartInput;

pub(super) struct BusyStartOpen(pub(super) OpenTestInput);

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

pub(super) const OWNER_WAIT: Duration = Duration::from_secs(5);
