//! Take admission, completion, backpressure and recreated-instance fences.
//! The crate-visible probes here are also driven by the bridge tests.

use super::support::*;
use super::*;

pub(crate) fn first_served_native_take_probe() {
    let mut f = NativeFixture::new(false);
    let token = f.arm("sampler", 0.1, 1.0);
    // No render-side command drain follows Arm before this actual capture delivery.
    f.driver.service_owner_commands();
    let mut transient = [0.0f32; 1024];
    transient[0] = 0.75;
    transient[1] = 0.375;
    f.driver.deliver_input(&transient, 2).unwrap();
    for _ in 0..3 {
        f.driver.deliver_input(&[0.0; 1024], 2).unwrap();
    }
    f.driver.render(128).unwrap();
    f.events.wait(&token, "recording");
    let snapshot = f.snapshot("sampler");
    assert!(snapshot.first_input.is_some());
    f.stop("sampler", &token);
    f.events.wait(&token, "completed");
    let instances = f.state.instances.lock().unwrap();
    let sample = &instances["sampler"].samples[&1];
    assert_eq!(sample.left[0], 0.75);
    assert_eq!(sample.right[0], 0.375);
    assert!(sample.left.len() >= 128);
}

pub(crate) fn replacement_native_take_probe(
    state: Arc<CrumbsState>,
    app: Arc<AppState>,
    driver: daw_engine::CaptureLifecycleDriver,
    instance_id: &str,
) {
    let mut f = NativeFixture {
        state,
        app,
        driver,
        events: Arc::new(LifecycleEvents::default()),
    };
    f.driver.render(128).unwrap();
    f.driver.service_owner_commands();
    assert_eq!(
        f.driver.deliver_input(&[0.0; 1024], 2),
        Err(daw_engine::audio_thread::CaptureFixtureError::InputNotOpen),
        "reattaching an idle sampler must not acquire input"
    );

    crate::block_on_test(set_crumbs_mode(
        instance_id.into(),
        "record".into(),
        &f.state,
    ))
    .unwrap();
    let token = f.arm(instance_id, 0.1, 1.0);
    f.driver.service_owner_commands();
    let mut transient = [0.0f32; 1024];
    transient[0] = 0.75;
    transient[1] = 0.375;
    f.driver.deliver_input(&transient, 2).unwrap();
    for _ in 0..3 {
        f.driver.deliver_input(&[0.0; 1024], 2).unwrap();
    }
    f.driver.render(128).unwrap();
    f.events.wait(&token, "recording");
    let snapshot = f.snapshot(instance_id);
    assert_eq!(snapshot.take_id, token);
    assert!(snapshot.first_input.is_some());

    f.stop(instance_id, &token);
    f.events.wait(&token, "completed");
    // Terminal publication follows release admission, not the owner's close.
    f.driver.service_owner_commands();
    assert!(f.period(instance_id).snapshot().closed);
    assert_eq!(
        f.driver.deliver_input(&[0.0; 1024], 2),
        Err(daw_engine::audio_thread::CaptureFixtureError::InputNotOpen),
        "the replacement must close input after its last take holder"
    );
    assert!(instance_is_attached(&f.state, instance_id));
    f.driver.render(128).unwrap();
    let instances = f.state.instances.lock().unwrap();
    let sample = &instances[instance_id].samples[&1];
    assert_eq!(sample.left[0], 0.75);
    assert_eq!(sample.right[0], 0.375);
    assert!(sample.left.len() >= 128);
}

pub(crate) fn joining_native_take_probe() {
    let mut f = NativeFixture::new(false);
    f.app
        .engine
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .arm_retrospective_capture(7, 2);
    let first = f.arm("sampler", 0.1, 1.0);
    f.feed(0.5);
    f.events.wait(&first, "recording");
    f.stop("sampler", &first);
    f.events.wait(&first, "completed");
    for _ in 0..24 {
        f.driver.render(128).unwrap();
    }
    let token = f.arm("sampler", 0.0, 1.0);
    let period = f.period("sampler");
    assert!(period.snapshot().first_served.is_some());
    f.driver.render(128).unwrap();
    assert!(f.state.instances.lock().unwrap()["sampler"]
        .recording()
        .take
        .as_ref()
        .unwrap()
        .first_input()
        .is_none());
    assert_eq!(f.snapshot("sampler").phase, "preparing");
    f.feed(0.25);
    f.events.wait(&token, "recording");
    f.stop("sampler", &token);
    f.events.wait(&token, "completed");
    let instances = f.state.instances.lock().unwrap();
    let sample = &instances["sampler"].samples[&2];
    assert_eq!(
        sample.left[0], 0.25,
        "refill silence cannot trigger a new threshold-zero take"
    );
}

#[test]
fn native_take_admission_failures_never_strand_capture() {
    let mut f = NativeFixture::new(false);
    assert!(crate::block_on_test(arm_recording(
        ArmRecordingRequest {
            instance_id: "sampler".into(),
            threshold: f32::NAN,
            target_pad: 0,
            max_duration_secs: 1.0,
            expected_incarnation: f.snapshot("sampler").instance_incarnation
        },
        &f.state,
        &f.app,
        f.events.clone()
    ))
    .is_err());
    {
        let mut instances = f.state.instances.lock().unwrap();
        fill_command_ring(instances.get_mut("sampler").unwrap());
    }
    assert_eq!(
        crate::block_on_test(arm_recording(
            ArmRecordingRequest {
                instance_id: "sampler".into(),
                threshold: 0.1,
                target_pad: 0,
                max_duration_secs: 1.0,
                expected_incarnation: f.snapshot("sampler").instance_incarnation
            },
            &f.state,
            &f.app,
            f.events.clone()
        ))
        .unwrap_err(),
        "Command queue full"
    );
    let token = f.snapshot("sampler").take_id;
    f.events.wait(&token, "failed");
    f.driver.service_owner_commands();
    assert!(f.driver.deliver_input(&[0.0; 1024], 2).is_err());
    f.driver.render(128).unwrap();
    {
        let mut engine = f.app.engine.lock().unwrap();
        let engine = engine.as_mut().unwrap();
        while engine.set_track_mute(1, true).is_ok() {}
    }
    assert!(crate::block_on_test(arm_recording(
        ArmRecordingRequest {
            instance_id: "sampler".into(),
            threshold: 0.1,
            target_pad: 0,
            max_duration_secs: 1.0,
            expected_incarnation: f.snapshot("sampler").instance_incarnation
        },
        &f.state,
        &f.app,
        f.events.clone()
    ))
    .is_err());
    let token = f.snapshot("sampler").take_id;
    f.events.wait(&token, "failed");
    f.driver.service_owner_commands();
    assert!(f.driver.deliver_input(&[0.0; 1024], 2).is_err());
    let mut refused = NativeFixture::new(true);
    let token = refused.arm("sampler", 0.1, 1.0);
    refused.driver.service_owner_commands();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !refused.state.instances.lock().unwrap()["sampler"]
        .recording()
        .take
        .as_ref()
        .unwrap()
        .cancel_requested
        .load(Ordering::Acquire)
    {
        assert!(Instant::now() < deadline);
        std::thread::yield_now();
    }
    refused.driver.render(128).unwrap();
    refused.events.wait(&token, "failed");
    assert!(refused.state.instances.lock().unwrap()["sampler"]
        .samples
        .is_empty());
    let metering = Arc::new(CrumbsMetering::default());
    let mut dsp = CrumbsEngine::with_metering(48_000.0, Arc::clone(&metering));
    dsp.enable_commit_handoff();
    dsp.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));
    dsp.handle_command(CrumbsCommand::ArmRecording {
        threshold: 0.1,
        target_pad: 0,
        max_duration_secs: 1.0,
    });
    dsp.process_record_input(&[0.5; 8], &[0.25; 8]);
    dsp.handle_command(CrumbsCommand::StopRecording);
    drop(dsp.take_pending_commit().unwrap());
    let (mut ends, slot_ends) = new_crumbs_rings();
    let take = Arc::new(NativeTakeSession::new(
        "refused".into(),
        1,
        1,
        Arc::new(AtomicU64::new(0)),
        Arc::clone(&ends.lifetime),
        Arc::downgrade(&(f.events.clone() as Arc<dyn EventSink>)),
    ));
    ends.command_tx
        .push_native(NativeCrumbsCommand::PrepareTake(NativePreparedTake {
            session: Arc::clone(&take),
            threshold: 0.1,
            target_pad: 0,
            max_duration_secs: 1.0,
        }))
        .unwrap();
    let mut slot = CrumbsPluginSlot::new(
        dsp,
        slot_ends.command_rx,
        slot_ends.commit_tx,
        slot_ends.recycle_rx,
        slot_ends.retired_take_tx,
        slot_ends.lifetime,
        metering,
    );
    use daw_engine::plugin_slot::NativePlugin;
    slot.process_audio(&mut [0.0; 8], &mut [0.0; 8], 8);
    assert_eq!(
        take.failure.load(Ordering::Acquire),
        1,
        "actual DSP refusal cannot masquerade as readiness"
    );
    assert!(take.first_input().is_none());
    assert!(ends.retired_take_rx.pop().is_ok());
    assert!(ends.commit_rx.pop().is_err());
}

#[test]
fn refused_stop_keeps_take_and_holder_until_actual_terminal() {
    let mut f = NativeFixture::new(false);
    let token = f.arm("sampler", 0.1, 1.0);
    f.feed(0.5);
    f.events.wait(&token, "recording");
    {
        let mut instances = f.state.instances.lock().unwrap();
        fill_command_ring(instances.get_mut("sampler").unwrap());
    }
    assert_eq!(
        crate::block_on_test(stop_recording("sampler".into(), token.clone(), &f.state))
            .unwrap_err(),
        "Command queue full"
    );
    assert_eq!(f.snapshot("sampler").phase, "recording");
    assert!(!f.period("sampler").snapshot().closed);
    f.driver.render(128).unwrap();
    f.stop("sampler", &token);
    f.events.wait(&token, "completed");
    f.driver.service_owner_commands();
    assert!(f.period("sampler").snapshot().closed);
}

#[test]
fn automatic_and_empty_terminals_release_without_panel_polls() {
    let mut f = NativeFixture::new(false);
    let token = f.arm("sampler", 0.1, 4.0 / 48_000.0);
    f.feed(0.5);
    f.events.wait(&token, "completed");
    f.driver.service_owner_commands();
    assert!(f.period("sampler").snapshot().closed);
    assert_eq!(
        f.state.instances.lock().unwrap()["sampler"].samples.len(),
        1
    );
    for waiting in [false, true] {
        let mut empty = NativeFixture::new(false);
        let token = empty.arm("sampler", if waiting { 0.1 } else { 0.0 }, 1.0);
        if waiting {
            empty.feed(0.0);
            empty.events.wait(&token, "waiting");
        } else {
            empty.driver.render(128).unwrap();
            assert_eq!(empty.snapshot("sampler").phase, "preparing");
        }
        empty.stop("sampler", &token);
        empty.events.wait(&token, "cancelled");
        empty.driver.service_owner_commands();
        assert!(empty.period("sampler").snapshot().closed);
        assert!(empty.state.instances.lock().unwrap()["sampler"]
            .samples
            .is_empty());
    }
}

#[test]
fn committed_take_survives_mirror_and_release_backpressure() {
    let mut f = NativeFixture::new(false);
    splice_sampler_strip(&mut f, "sampler");
    let token = f.arm_pad("sampler", 0.1, 4, 1.0);
    f.feed(0.5);
    for _ in 0..4 {
        f.driver.render(128).unwrap();
    }
    f.events.wait(&token, "recording");
    crate::block_on_test(stop_recording("sampler".into(), token.clone(), &f.state)).unwrap();
    {
        let mut instances = f.state.instances.lock().unwrap();
        f.driver.render(128).unwrap();
        fill_command_ring(instances.get_mut("sampler").unwrap());
        let mut engine = f.app.engine.lock().unwrap();
        let engine = engine.as_mut().unwrap();
        while engine.set_track_mute(1, false).is_ok() {}
    }
    f.events.wait(&token, "finishing");
    assert!(!f.period("sampler").snapshot().closed);
    {
        let mut instances = f.state.instances.lock().unwrap();
        f.driver.render(128).unwrap();
        fill_command_ring(instances.get_mut("sampler").unwrap());
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while !f.state.instances.lock().unwrap()["sampler"]
        .recording()
        .take
        .as_ref()
        .unwrap()
        .released
        .load(Ordering::Acquire)
    {
        assert!(Instant::now() < deadline);
        std::thread::yield_now();
    }
    f.driver.service_owner_commands();
    assert!(
        f.period("sampler").snapshot().closed,
        "mirror congestion cannot hold input"
    );
    assert_eq!(
        f.state.instances.lock().unwrap()["sampler"].samples.len(),
        1
    );
    f.driver.render(128).unwrap();
    f.events.wait(&token, "completed");
    assert_eq!(
        f.state.instances.lock().unwrap()["sampler"].samples.len(),
        1
    );
    crate::block_on_test(set_crumbs_mode("sampler".into(), "drum".into(), &f.state)).unwrap();
    f.driver.render(128).unwrap();
    let pad4_peak = audition_pad_left_peak(&mut f, "sampler", 4);
    assert!(
        pad4_peak > 0.25,
        "retried take must play from armed pad 4 in Drum mode (peak={pad4_peak})"
    );
    assert_eq!(
        audition_pad_left_peak(&mut f, "sampler", 0),
        0.0,
        "unassigned pad 0 must stay silent after retried commit to pad 4"
    );
}

#[test]
fn take_completion_respects_other_slots_and_retrospective_arm() {
    let mut f = NativeFixture::new(false);
    f.create("second");
    let a = f.arm("sampler", 0.1, 1.0);
    let b = f.arm("second", 0.1, 1.0);
    f.feed(0.5);
    f.events.wait(&a, "recording");
    f.events.wait(&b, "recording");
    let period = f.period("sampler");
    f.stop("sampler", &a);
    f.events.wait(&a, "completed");
    f.driver.service_owner_commands();
    assert!(!period.snapshot().closed);
    f.app
        .engine
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .arm_retrospective_capture(7, 2);
    f.stop("second", &b);
    f.events.wait(&b, "completed");
    f.driver.service_owner_commands();
    assert!(!period.snapshot().closed);
    let c = f.arm("sampler", 0.1, 1.0);
    f.feed(0.5);
    f.events.wait(&c, "recording");
    f.app
        .engine
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .disarm_retrospective_capture();
    f.driver.service_owner_commands();
    assert!(!period.snapshot().closed);
    f.stop("sampler", &c);
    f.events.wait(&c, "completed");
    f.driver.service_owner_commands();
    assert!(period.snapshot().closed);
}
