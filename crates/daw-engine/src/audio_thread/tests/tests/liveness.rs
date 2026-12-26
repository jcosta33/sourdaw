use super::super::liveness::RecoveryObserver;
use super::*;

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
fn render_liveness_notifies_only_on_false_to_true_transitions() {
    let liveness = new_render_liveness();
    let (tx, rx) = mpsc::channel();
    let observed_in_hook = liveness.clone();
    let observer: RecoveryObserver = Arc::new(move || {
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
