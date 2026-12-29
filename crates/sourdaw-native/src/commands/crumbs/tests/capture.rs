//! Capture acquisition at the slot registration boundary.

use super::support::*;
use super::*;

/// Issue #2231 (live defect): the crumbs record feed had a consumer — the
/// slot's record input — but no producer, so an armed capture recorded
/// silence end-to-end. The producer is now the engine's own input tap.
/// This drives the whole path the napi surface owns against a real
/// `CrumbsPluginSlot`: mode, arm and stop through the real commands, the
/// master-chain pass as the per-period clock, and the tap as the feed.
/// (`create_crumbs` publishes its slot to an engine rather than returning
/// it, so the test wires that seam by hand and drives the slot directly.)
/// Sever the tap and the committed take holds silence instead of the
/// input.
#[test]
fn the_capture_tap_fills_the_armed_take_across_the_command_surface() {
    first_served_native_take_probe();
}

/// Creating a sampler publishes only its persistent detached slot.
/// Input belongs to a later admitted take.
///
/// `AddHostedPlugin` and not `AddPlugin`: the first homes the instance
/// detached, where the strip chain that carries the `builtin-crumbs`
/// device borrows it; the second would home it on the master insert chain,
/// outside the track's fader, pan, mute, inserts and sends, and over the
/// whole mix.
#[test]
fn idle_crumbs_slot_acquires_capture_only_for_an_accepted_take() {
    let state = CrumbsState::default();
    let app_state = AppState::default();
    let (engine, mut commands, _adoptions) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *app_state.engine.lock().unwrap() = Some(engine);
    crate::block_on_test(create_crumbs("idle".into(), &state, &app_state)).unwrap();
    while let Ok(command) = commands.pop() {
        assert!(
            !matches!(command, GraphCommand::RegisterCaptureConsumer(_)),
            "an idle persistent sampler must not acquire native input"
        );
    }
    assert!(state.instances.lock().unwrap().contains_key("idle"));
    let mut f = NativeFixture::new(false);
    f.driver.service_owner_commands();
    assert!(f.driver.deliver_input(&[0.0; 1024], 2).is_err());
    {
        let mut instances = f.state.instances.lock().unwrap();
        let instance = instances.get_mut("sampler").unwrap();
        let loaded = Arc::new(SampleData::from_mono(vec![0.25; 48_000], 48_000));
        instance.samples.insert(1, Arc::clone(&loaded));
        instance.next_sample_id = 2;
        instance
            .send(CrumbsCommand::AddSample {
                id: 1,
                data: loaded,
            })
            .unwrap();
        instance.send(CrumbsCommand::SetActiveSample(1)).unwrap();
    }
    crate::block_on_test(crumbs_pad_audition_on("sampler".into(), 60, 100, &f.state)).unwrap();
    f.driver.render(128).unwrap();
    let token = f.arm("sampler", 0.0, 1.0);
    f.driver.service_owner_commands();
    f.driver.render(128).unwrap();
    assert!(f.state.instances.lock().unwrap()["sampler"]
        .recording()
        .take
        .as_ref()
        .unwrap()
        .first_input()
        .is_none());
    assert_eq!(
        f.snapshot("sampler").phase,
        "preparing",
        "initial unserved zero cannot trigger threshold zero"
    );
    f.feed(0.75);
    f.events.wait(&token, "recording");
    f.stop("sampler", &token);
    f.events.wait(&token, "completed");
    f.driver.service_owner_commands();
    assert!(f.period("sampler").snapshot().closed);
    f.driver.render(128).unwrap();
    let instances = f.state.instances.lock().unwrap();
    let instance = &instances["sampler"];
    assert_eq!(instance.samples.len(), 2);
    assert_eq!(instance.samples[&1].left[0], 0.25);
    assert!(
        instance.metering.active_voice_count.load(Ordering::Relaxed) > 0,
        "take end preserves sounding voices"
    );
}

#[test]
fn create_crumbs_registers_only_the_persistent_slot() {
    let state = CrumbsState::default();
    let app = AppState::default();
    let (engine, mut commands, _retired) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *app.engine.lock().unwrap() = Some(engine);
    crate::block_on_test(create_crumbs("idle".into(), &state, &app)).unwrap();
    let id = pop_create_commands(&mut commands);
    assert_eq!(attached_plugin_id(&state, "idle"), id);
    assert!(
        commands.pop().is_err(),
        "idle creation must not publish a capture consumer"
    );
}

/// A full capture bus can refuse a take, but cannot refuse an idle
/// persistent sampler whose pads and loaded samples remain playable.
#[test]
fn idle_crumbs_creation_does_not_consume_capture_capacity() {
    let state = CrumbsState::default();
    let app = AppState::default();
    let (mut engine, mut commands, _retired) =
        daw_engine::engine_handle_for_command_capture(16).unwrap();
    for id in 0..CRUMBS_CAPTURE_RESERVE {
        engine.register_capture_consumer(id).unwrap();
    }
    while commands.pop().is_ok() {}
    *app.engine.lock().unwrap() = Some(engine);
    crate::block_on_test(create_crumbs("idle".into(), &state, &app)).unwrap();
    pop_create_commands(&mut commands);
    assert!(commands.pop().is_err());
}
