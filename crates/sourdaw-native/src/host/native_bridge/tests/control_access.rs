//! The control gate, access seam and blocking-body handoff.

use super::support::*;
use super::*;

#[test]
fn control_access_hands_the_wrapper_over_while_the_seam_is_free() {
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
    let shared = SharedHostedPlugin::new(wrapper);

    let name = shared
        .with_control(Duration::from_millis(50), |plugin| {
            Ok::<_, String>(plugin.get_name().to_string())
        })
        .expect("an idle seam must hand the wrapper straight to the operation");

    assert_eq!(name, "fixture");
    assert_eq!(
        shared.access_state.load(Ordering::Acquire),
        PLUGIN_ACCESS_IDLE,
        "the seam must be released once the operation returns"
    );
}

#[test]
fn control_access_times_out_while_the_audio_thread_holds_the_seam() {
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
    let shared = SharedHostedPlugin::new(wrapper);
    shared
        .access_state
        .store(PLUGIN_ACCESS_PROCESSING, Ordering::Release);

    let started = Instant::now();
    let outcome = shared.with_control(Duration::from_millis(60), |_| Ok::<_, String>(()));

    assert_eq!(
        outcome,
        Err(PluginControlError::Refused(
            PluginControlRefusal::TimedOut {
                plugin: "fixture".to_string()
            }
        ))
    );
    assert_eq!(
        outcome.unwrap_err().to_string(),
        "Timed out waiting for plugin control access: fixture"
    );
    assert!(
        started.elapsed() >= Duration::from_millis(60),
        "the waiter must poll to its deadline before giving up, gave up after {:?}",
        started.elapsed()
    );
    assert_eq!(
        shared.access_state.load(Ordering::Acquire),
        PLUGIN_ACCESS_PROCESSING,
        "a timed-out waiter must never take the seam from the audio thread"
    );
}

/// The control seam is a blocking wait and every public entry point is
/// reached from an async command body. On a multi-threaded runtime the wait
/// must release its worker: parking it parks every other command queued
/// behind it for the whole control timeout — up to 2 s of unrelated IPC,
/// including the per-quantum worklet audio relay.
#[test]
fn a_contended_control_wait_does_not_park_unrelated_work_on_the_runtime() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .build()
        .expect("multi-threaded test runtime");

    runtime.block_on(async {
        let wrapper =
            ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
        let shared = Arc::new(SharedHostedPlugin::new(wrapper));
        shared
            .access_state
            .store(PLUGIN_ACCESS_PROCESSING, Ordering::Release);

        let waiting_plugin = Arc::clone(&shared);
        let waiter = tokio::spawn(async move {
            waiting_plugin.with_control(Duration::from_secs(2), |_| Ok::<_, String>(()))
        });

        // The waiter holds the non-RT gate for as long as it is spinning, so
        // a refused try_lock is the signal that it has reached the wait on
        // the runtime's only worker. Bounded: an unreached gate must name
        // the waiter instead of dying by harness timeout.
        let probe_deadline = Instant::now() + Duration::from_secs(5);
        while shared.non_rt_control_lock.try_lock().is_ok() {
            if Instant::now() >= probe_deadline {
                panic!(
                    "the contended control waiter never reached its wait on the runtime's only worker"
                );
            }
            thread::sleep(Duration::from_millis(2));
        }

        let progressed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let unrelated_flag = Arc::clone(&progressed);
        let started = Instant::now();
        tokio::spawn(async move {
            unrelated_flag.store(true, Ordering::Release);
        })
        .await
        .expect("unrelated task must not be cancelled");

        assert!(progressed.load(Ordering::Acquire));
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "unrelated runtime work waited {:?} behind a contended plugin control wait",
            started.elapsed()
        );

        shared
            .access_state
            .store(PLUGIN_ACCESS_IDLE, Ordering::Release);
        let _ = waiter.await;
    });
}

/// The companion to the contended test above: the *uncontended* claim is
/// the ordinary case, and `operation` is third-party CLAP code of unbounded
/// duration (`set_state` on a large preset, `open_gui`). The whole control
/// body must be handed over, not just the contended wait — otherwise an
/// ordinary uncontended call still parks the worker for the entire plugin
/// call.
#[test]
fn an_uncontended_control_operation_does_not_park_unrelated_work_on_the_runtime() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .build()
        .expect("multi-threaded test runtime");

    runtime.block_on(async {
        let wrapper =
            ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
        let shared = Arc::new(SharedHostedPlugin::new(wrapper));

        let operating_plugin = Arc::clone(&shared);
        let operation = tokio::spawn(async move {
            operating_plugin.with_control(Duration::from_secs(2), |_| {
                thread::sleep(Duration::from_millis(600));
                Ok::<_, String>(())
            })
        });

        // The operation holds the non-RT gate while its body blocks, so a
        // refused try_lock is the signal that the body is running on the
        // runtime's only worker. Bounded: an unreached gate must name the
        // operation instead of dying by harness timeout.
        let probe_deadline = Instant::now() + Duration::from_secs(5);
        while shared.non_rt_control_lock.try_lock().is_ok() {
            if Instant::now() >= probe_deadline {
                panic!(
                    "the uncontended control operation never reached its body on the runtime's only worker"
                );
            }
            thread::sleep(Duration::from_millis(2));
        }

        let progressed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let unrelated_flag = Arc::clone(&progressed);
        let started = Instant::now();
        tokio::spawn(async move {
            unrelated_flag.store(true, Ordering::Release);
        })
        .await
        .expect("unrelated task must not be cancelled");

        assert!(progressed.load(Ordering::Acquire));
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "unrelated runtime work waited {:?} behind an uncontended plugin control operation",
            started.elapsed()
        );

        operation
            .await
            .expect("control operation task must not be cancelled")
            .expect("an uncontended control operation must succeed");
    });
}

/// Ordinary contention is not a hang: a holder that lets go inside the
/// deadline hands the gate to the waiter, which runs and leaves the
/// instance usable.
#[test]
fn a_control_call_behind_a_holder_that_finishes_in_time_takes_the_gate() {
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
    let shared = Arc::new(
        SharedHostedPlugin::new(wrapper).with_control_gate_deadline(Duration::from_secs(2)),
    );
    let (release, holder) = hold_control_gate_until_released(&shared);

    let waiting = Arc::clone(&shared);
    let releasing = thread::spawn(move || {
        thread::sleep(Duration::from_millis(30));
        let _ = release.send(());
    });
    let waited = answer_within(Duration::from_secs(5), move || {
        waiting
            .with_unload_control(Duration::from_secs(2), |_| Ok(()))
            .map_err(PluginControlError::into_refusal)
    });

    releasing
        .join()
        .expect("the releasing thread must not panic");
    let _ = holder.join();
    let (outcome, _) = waited.expect("the waiter must answer once the holder lets go");
    assert_eq!(outcome, Ok(()));
    assert_eq!(
        shared
            .with_control(Duration::from_secs(2), |_| Ok(()))
            .map_err(PluginControlError::into_refusal),
        Ok(()),
        "contention resolved inside the deadline must not mark the instance unresponsive"
    );
}

/// The recovery must not reintroduce a wait: the audio path declines a
/// held seam and returns, and the control path's release is what unblocks
/// it. The barrier here is causal — the control thread holds the seam
/// until the process call has already returned — so a callback that ever
/// waited on the seam hangs this test instead of passing it.
#[test]
fn the_audio_path_does_not_wait_for_a_control_path_barrier() {
    let (mut slot, shared, notes) = seam_recording_slot();
    let (callback_done_tx, callback_done_rx) = std::sync::mpsc::channel::<()>();
    let control = std::thread::spawn(move || {
        let _guard = shared
            .try_claim_control()
            .expect("the control path takes a free seam");
        callback_done_tx
            .send(())
            .expect("the audio path is still running");
        // Hold the seam until after the audio path was observed to return.
        std::thread::sleep(Duration::from_millis(50));
    });

    callback_done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("the control thread takes the seam");

    render_block_with_events(&mut slot, &[engine_note(60, 100, 0, false, 0)]);
    assert_eq!(
        notes.lock().expect("the note log").len(),
        0,
        "the bypassed block returned without invoking the runtime"
    );

    control
        .join()
        .expect("the control thread releases the seam");
    render_block_with_events(&mut slot, &[]);
    assert_eq!(
        *notes.lock().expect("the note log"),
        vec![(60, 100, 0, false, 0)],
        "the retained note-off is delivered on the first block after release"
    );
}
