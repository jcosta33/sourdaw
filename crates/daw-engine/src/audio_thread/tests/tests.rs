use super::handle::{
    spawn_owned_audio_stream, spawn_owned_audio_stream_with_timeout, spawn_retirement_reclaimer,
    AUDIO_STREAM_SHUTDOWN_TIMEOUT,
};
use super::stream::StreamWithReclaimerShutdown;
use super::{
    new_render_liveness, AudioThreadError, AudioThreadHandle, AudioWorker, RenderLivenessPolicy,
    RenderStallWatch, RENDER_LIVENESS_POLICY,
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

    super::render::write_interleaved(&mut chunk, &left, &right, 2, 3);

    assert_eq!(chunk, [0.25, -0.25, 0.5, -0.5, 0.75, -0.75]);
}

#[test]
fn a_mono_device_downmixes_as_the_average_of_both_channels() {
    let left = [1.0_f32, 0.0];
    let right = [-1.0_f32, 0.5];
    let mut chunk = [0.0_f32; 2];

    super::render::write_interleaved(&mut chunk, &left, &right, 1, 2);

    // (1.0 + -1.0) / 2 = 0.0, (0.0 + 0.5) / 2 = 0.25
    assert_eq!(chunk, [0.0, 0.25]);
}

#[test]
fn a_multichannel_device_gets_the_stereo_pair_on_the_first_two_channels_and_silence_elsewhere() {
    let left = [0.6_f32];
    let right = [0.3_f32];
    // A 6-channel (5.1) device: one frame is 6 interleaved samples.
    let mut chunk = [9.0_f32; 6];

    super::render::write_interleaved(&mut chunk, &left, &right, 6, 1);

    assert_eq!(chunk, [0.6, 0.3, 0.0, 0.0, 0.0, 0.0]);
}

#[test]
fn audio_thread_handle_uses_only_derived_thread_traits() {
    let source = concat!(
        include_str!("../mod.rs"),
        include_str!("../handle.rs"),
        include_str!("../liveness.rs"),
        include_str!("../capture.rs"),
        include_str!("../capture_fixture.rs"),
        include_str!("../stream.rs"),
        include_str!("../render.rs"),
    );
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
    dropped_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("the owner must finish dropping its stream while the reclaimer is still blocked");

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
fn the_liveness_thread_clears_rendering_on_a_stalled_stream_and_restores_it_when_callbacks_resume()
{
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
            request: crate::ProjectTakeRequest {
                first_frame: 0,
                frame_count: 1,
                endpoints: vec![],
            },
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
        CaptureFn, InputBackend, InputOpenRefusal, InputOpenRequest, NegotiatedInput, OpenInput,
        StreamErrorFn,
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
            super::stream::answer_project_or_capture::<Backend>(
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
                request: crate::ProjectTakeRequest {
                    first_frame: 0,
                    frame_count: 1,
                    endpoints: vec![crate::ProjectTakeEndpoint {
                        endpoint: "first".into(),
                        left: 0,
                        right: 1,
                    }],
                },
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
        CaptureFn, InputBackend, InputOpenRefusal, InputOpenRequest, NegotiatedInput, OpenInput,
        SourceQualification, StreamErrorFn,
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
            super::stream::answer_project_or_capture::<Backend>(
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
    let (mut engine, _commands, _retired) = crate::engine_handle_for_command_capture(8).unwrap();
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
