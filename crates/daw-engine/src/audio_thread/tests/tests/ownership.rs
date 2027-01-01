use super::*;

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
