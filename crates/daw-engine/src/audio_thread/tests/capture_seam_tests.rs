use super::capture::{attach_capture, capture_side, take_capture_feed, CaptureFeedReceiver};
use super::handle::spawn_owned_audio_stream;
use super::stream::{open_requested_capture, PendingCapture};
use super::{
    new_capture_refusal_slot, new_input_latency_slot, new_output_stream_fault_slot,
    new_render_liveness, AudioThreadHandle,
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
    super::stream::answer_capture_command::<AbsentInput>(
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
        super::stream::answer_capture_command::<B>(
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

        fn open_default_input(_request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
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
    let (shutdown, _adopt) = super::handle::spawn_retirement_reclaimer(plugin_rx).unwrap();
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
    completed.expect("capture completion is independent from arbitrary plugin destructor stalls");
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
    let (mut engine, mut commands, _retired) = crate::engine_handle_for_command_capture(1).unwrap();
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
    pending.publication_gate = Some(super::capture::FeedPublicationGate {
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
    super::stream::stream_error_sink(StreamSide::Input, tx, new_output_stream_fault_slot())
}

/// The ownership handoff `build_audio_stream` builds, in the shape a test
/// can hold both ends of.
fn feed_channel() -> (
    super::capture::CaptureFeedSender,
    super::capture::CaptureFeedReceiver,
) {
    super::capture::capture_feed_channel()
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
fn owner_thread_over<B>(pending: Option<PendingCapture>) -> (AudioThreadHandle, mpsc::Receiver<()>)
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
                    super::super::stream::answer_capture_command::<LifecycleInput>(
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
            let scheduler = crate::scheduler::AudioScheduler::new(commands, retired, ENGINE_RATE);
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
            super::stream::stream_error_sink(StreamSide::Input, tx, new_output_stream_fault_slot()),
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

        fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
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
        super::stream::stream_error_sink(StreamSide::Input, tx, new_output_stream_fault_slot());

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
    let mut sink = super::stream::stream_error_sink(StreamSide::Output, tx, Arc::clone(&slot));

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
    let mut sink = super::stream::stream_error_sink(StreamSide::Output, tx, Arc::clone(&slot));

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
    let mut sink = super::stream::stream_error_sink(StreamSide::Input, tx, Arc::clone(&slot));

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
