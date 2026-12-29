//! Take retirement, incarnation races, terminal publication and the
//! engine-stopped/abandoned paths.

use super::support::*;
use super::*;

#[test]
fn delayed_arm_does_not_record_on_recreated_instance() {
    let mut f = NativeFixture::new(false);
    let state = Arc::clone(&f.state);
    let app = Arc::clone(&f.app);
    let events = f.events.clone();
    let old_incarnation = f.snapshot("sampler").instance_incarnation;
    let pending = arm_recording(
        ArmRecordingRequest {
            instance_id: "sampler".into(),
            threshold: 0.1,
            target_pad: 0,
            max_duration_secs: 1.0,
            expected_incarnation: old_incarnation.clone(),
        },
        &state,
        &app,
        events,
    );
    crate::block_on_test(destroy_crumbs("sampler".into(), &f.state, &f.app)).unwrap();
    f.create("sampler");
    let before = f.snapshot("sampler");
    assert_ne!(old_incarnation, before.instance_incarnation);
    assert_eq!(before.phase, "idle");
    let result = crate::block_on_test(pending);
    f.driver.service_owner_commands();
    let after = f.snapshot("sampler");
    let input_unopened = f.driver.deliver_input(&[0.0; 1024], 2).is_err();
    assert!(
        result.is_err(),
        "old arm admitted take {:?}; replacement phase {}, take {}, input unopened {}",
        result.ok().map(|take| take.take_id),
        after.phase,
        after.take_id,
        input_unopened
    );
    assert_eq!(after.phase, "idle");
    assert_eq!(after.take_id, before.take_id);
    assert!(input_unopened);
    for invalid in ["", "0", "01", "+1", "18446744073709551616"] {
        let error = crate::block_on_test(arm_recording(
            ArmRecordingRequest {
                instance_id: "sampler".into(),
                threshold: 0.1,
                target_pad: 0,
                max_duration_secs: 1.0,
                expected_incarnation: invalid.into(),
            },
            &f.state,
            &f.app,
            f.events.clone(),
        ))
        .unwrap_err();
        assert_eq!(error, "Invalid Crumbs incarnation");
        let snapshot = f.snapshot("sampler");
        assert_eq!(snapshot.phase, "idle");
        assert_eq!(snapshot.take_id, before.take_id);
        assert!(f.driver.deliver_input(&[0.0; 1024], 2).is_err());
    }
    let token = f.arm("sampler", 0.1, 1.0);
    f.feed(0.5);
    f.events.wait(&token, "recording");
    let stale = crate::block_on_test(arm_recording(
        ArmRecordingRequest {
            instance_id: "sampler".into(),
            threshold: 0.1,
            target_pad: 0,
            max_duration_secs: 1.0,
            expected_incarnation: old_incarnation,
        },
        &f.state,
        &f.app,
        f.events.clone(),
    ));
    assert_eq!(stale.unwrap_err(), "Crumbs incarnation mismatch");
    let recording = f.snapshot("sampler");
    assert_eq!(recording.take_id, token);
    assert_eq!(recording.phase, "recording");
    f.stop("sampler", &token);
    f.events.wait(&token, "completed");
    f.driver.service_owner_commands();
    assert!(f.period("sampler").snapshot().closed);
    let instances = f.state.instances.lock().unwrap();
    let sample = &instances["sampler"].samples[&1];
    assert_eq!(sample.left[0], 0.5);
    assert_eq!(sample.right[0], 0.25);
}

#[test]
fn cancelled_take_cannot_reach_a_recreated_instance_or_engine() {
    let mut f = NativeFixture::new(false);
    let old = f.arm("sampler", 0.0, 1.0);
    let old_inc = f.snapshot("sampler").instance_incarnation;
    crate::block_on_test(destroy_crumbs("sampler".into(), &f.state, &f.app)).unwrap();
    f.create("sampler");
    let new = f.arm("sampler", 0.1, 1.0);
    assert_ne!(old_inc, f.snapshot("sampler").instance_incarnation);
    assert!(crate::block_on_test(stop_recording("sampler".into(), old, &f.state)).is_err());
    f.feed(0.5);
    f.events.wait(&new, "recording");
    f.stop("sampler", &new);
    f.events.wait(&new, "completed");
    f.app
        .engine
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .mark_render_stalled(None);
    let reply = crate::block_on_test(crate::commands::engine_lifecycle::retire_native_engine(
        &f.app,
        &f.state,
        &crate::host::plugin_window::NoWindowHost,
    ));
    assert_eq!(
        reply.outcome,
        crate::commands::engine_lifecycle::RetireOutcome::Retired
    );
    f.driver.service_owner_commands();
}

#[test]
fn capture_completion_releases_locks_before_pcm_and_events() {
    let mut f = NativeFixture::new(false);
    *f.events.reenter.lock().unwrap() = Some((Arc::downgrade(&f.state), Arc::downgrade(&f.app)));
    let token = f.arm("sampler", 0.1, 1.0);
    f.feed(0.5);
    f.events.wait(&token, "recording");
    let witnessed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let instances = f.state.instances.lock().unwrap();
        let take = instances["sampler"].recording().take.as_ref().unwrap();
        let state = Arc::clone(&f.state);
        let app = Arc::clone(&f.app);
        let observed = Arc::clone(&witnessed);
        *take.before_materialize.lock().unwrap() = Some(Box::new(move || {
            assert!(state.instances.try_lock().is_ok());
            assert!(app.engine.try_lock().is_ok());
            assert!(app.graph.try_lock().is_ok());
            observed.store(true, Ordering::Release);
        }));
    }
    f.stop("sampler", &token);
    f.events.wait(&token, "completed");
    assert!(witnessed.load(Ordering::Acquire));
}

#[test]
fn mode_exit_commits_recording_and_cancels_empty_wait() {
    for recording in [false, true] {
        let mut f = NativeFixture::new(false);
        let token = f.arm("sampler", 0.1, 1.0);
        if recording {
            f.feed(0.5);
            f.events.wait(&token, "recording");
        } else {
            f.feed(0.0);
            f.events.wait(&token, "waiting");
        }
        crate::block_on_test(set_crumbs_mode("sampler".into(), "quick".into(), &f.state)).unwrap();
        f.driver.render(128).unwrap();
        f.events
            .wait(&token, if recording { "completed" } else { "cancelled" });
        f.driver.service_owner_commands();
        assert!(f.period("sampler").snapshot().closed);
        assert_eq!(
            f.state.instances.lock().unwrap()["sampler"].samples.len(),
            usize::from(recording)
        );
    }
}

#[test]
fn completed_event_allows_immediate_native_take_rearm() {
    let mut f = NativeFixture::new(false);
    let first = f.arm("sampler", 0.1, 1.0);
    f.feed(0.5);
    f.events.wait(&first, "recording");
    let (send, receive) = std::sync::mpsc::channel();
    let state = Arc::clone(&f.state);
    let app = Arc::clone(&f.app);
    let incarnation = f.snapshot("sampler").instance_incarnation;
    *f.events.on_completed.lock().unwrap() = Some((
        first.clone(),
        Box::new(move || {
            let result = crate::block_on_test(arm_recording(
                ArmRecordingRequest {
                    instance_id: "sampler".into(),
                    threshold: 0.1,
                    target_pad: 0,
                    max_duration_secs: 1.0,
                    expected_incarnation: incarnation,
                },
                &state,
                &app,
                Arc::new(crate::events::NoopEventSink),
            ));
            let _ = send.send(result);
        }),
    ));

    f.stop("sampler", &first);
    let second = receive
        .recv_timeout(Duration::from_secs(5))
        .expect("the completed event must invoke the rearm attempt")
        .expect("the completed event must allow immediate rearm");
    assert_ne!(second.take_id, first);
    assert_eq!(f.snapshot("sampler").take_id, second.take_id);
}

#[test]
fn terminal_publication_contention_retries_before_completing_take() {
    let mut f = NativeFixture::new(false);
    let token = f.arm("sampler", 0.1, 1.0);
    f.feed(0.5);
    f.events.wait(&token, "recording");
    let take = f.state.instances.lock().unwrap()["sampler"]
        .recording()
        .take
        .clone()
        .unwrap();
    let published = take.published.lock().unwrap();
    let attempts = take.publication_attempts.load(Ordering::Acquire);
    f.stop("sampler", &token);
    let deadline = Instant::now() + Duration::from_secs(5);
    while !take.released.load(Ordering::Acquire)
        || take.publication_attempts.load(Ordering::Acquire) <= attempts
    {
        assert!(Instant::now() < deadline);
        std::thread::yield_now();
    }
    assert!(
        !take.complete.load(Ordering::Acquire),
        "contended terminal publication must remain pending"
    );
    drop(published);
    f.events.wait(&token, "completed");
}

#[test]
fn retirement_materializes_handed_off_take_outside_all_guards() {
    let state = CrumbsState::default();
    let app = Arc::new(AppState::default());
    let (instance, mut commit, _, _) = instance_with_rings();
    state
        .instances
        .lock()
        .unwrap()
        .insert("retired".into(), instance);
    commit
        .push(PendingRecordingCommit {
            left: vec![0.75; 8],
            right: vec![0.25; 8],
            sample_rate: 48_000,
            target_pad: 0,
        })
        .unwrap();
    let graph = app.graph.lock().unwrap();
    let engine = app.engine.lock().unwrap();
    let work = detach_from_retired_engine(&state);
    let observer = Arc::clone(&app);
    BEFORE_RETIRED_PCM.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move || {
            assert!(observer.graph.try_lock().is_ok());
            assert!(observer.engine.try_lock().is_ok());
        }))
    });
    drop(engine);
    drop(graph);
    let _retained = finish_detached_crumbs(work, &state);
    BEFORE_RETIRED_PCM.with(|hook| *hook.borrow_mut() = None);
    assert_eq!(
        state.instances.lock().unwrap()["retired"].samples[&1].left,
        vec![0.75; 8]
    );
}

#[test]
fn retirement_never_mirrors_a_take_into_replacement_instance_or_engine() {
    let state = CrumbsState::default();
    let (instance, mut commit, _, _) = instance_with_rings();
    state
        .instances
        .lock()
        .unwrap()
        .insert("same".into(), instance);
    commit
        .push(PendingRecordingCommit {
            left: vec![0.5; 8],
            right: vec![0.25; 8],
            sample_rate: 48_000,
            target_pad: 0,
        })
        .unwrap();
    let work = detach_from_retired_engine(&state);
    let (replacement, _, _, mut commands) = instance_with_rings();
    state
        .instances
        .lock()
        .unwrap()
        .insert("same".into(), replacement);
    let _retained = finish_detached_crumbs(work, &state);
    assert!(state.instances.lock().unwrap()["same"].samples.is_empty());
    assert!(commands.pop().is_err());
}

#[cfg(debug_assertions)]
pub(crate) fn callback_lifecycle_probe() {
    let mut f = NativeFixture::new(false);
    for _ in 0..2 {
        let token = f.arm("sampler", 0.1, 1.0);
        f.driver.service_owner_commands();
        let input = [0.5f32; 1024];
        assert_no_alloc::assert_no_alloc(|| {
            for _ in 0..4 {
                f.driver.deliver_input(&input, 2).unwrap();
            }
            f.driver.render(128).unwrap();
        });
        f.events.wait(&token, "recording");
        crate::block_on_test(stop_recording("sampler".into(), token.clone(), &f.state)).unwrap();
        assert_no_alloc::assert_no_alloc(|| f.driver.render(128).unwrap());
        f.events.wait(&token, "completed");
        f.driver.service_owner_commands();
        assert_no_alloc::assert_no_alloc(|| f.driver.render(128).unwrap());
    }
    for (threshold, duration, mode_exit) in [
        (0.1, 4.0 / 48_000.0, false),
        (0.9, 1.0, true),
        (0.1, 1.0, true),
    ] {
        let mut f = NativeFixture::new(false);
        let token = f.arm("sampler", threshold, duration);
        f.driver.service_owner_commands();
        let input = [0.5f32; 1024];
        assert_no_alloc::assert_no_alloc(|| {
            f.driver.render(128).unwrap();
            for _ in 0..4 {
                f.driver.deliver_input(&input, 2).unwrap();
            }
            f.driver.render(128).unwrap();
        });
        if mode_exit {
            f.events.wait(
                &token,
                if threshold > 0.5 {
                    "waiting"
                } else {
                    "recording"
                },
            );
            crate::block_on_test(set_crumbs_mode("sampler".into(), "quick".into(), &f.state))
                .unwrap();
            assert_no_alloc::assert_no_alloc(|| f.driver.render(128).unwrap());
        }
        f.events.wait(
            &token,
            if threshold > 0.5 {
                "cancelled"
            } else {
                "completed"
            },
        );
    }
}
