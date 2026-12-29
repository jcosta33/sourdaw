//! Dormant creation, engine attachment, parked writes and the detached
//! slot ring drain.

use super::support::*;
use super::*;

/// Issue #2265 (live defect): the engine starts lazily on the first graph
/// batch, which the app sends on play, so a create before then refused and
/// left the panel with a sampler that stayed dead for the session. The
/// create degrades instead — the instance exists and takes the state its
/// slot will read — and only the gestures the audio thread has to answer
/// are refused, where the panel can report them.
#[test]
fn create_crumbs_without_an_engine_holds_a_dormant_instance() {
    const INSTANCE_ID: &str = "before-first-play";

    let state = CrumbsState::default();
    let app_state = AppState::default();
    assert!(
        app_state
            .engine
            .lock()
            .expect("engine lock should be available")
            .is_none(),
        "this fixture is a session that has not sent its first graph batch"
    );

    crate::block_on_test(create_crumbs(INSTANCE_ID.to_string(), &state, &app_state))
        .expect("a create before the engine runs must degrade, not refuse");
    assert!(
        slot_is_dormant(&state, INSTANCE_ID),
        "the instance parks the panel's writes until an engine exists"
    );

    crate::block_on_test(set_crumbs_param(
        INSTANCE_ID.to_string(),
        "filterCutoff".to_string(),
        0.25,
        &state,
    ))
    .expect("state the slot reads on its first pass queues while dormant");

    assert_eq!(
        crate::block_on_test(arm_recording(
            ArmRecordingRequest {
                instance_id: INSTANCE_ID.to_string(),
                threshold: 0.01,
                target_pad: 0,
                max_duration_secs: 10.0,
                expected_incarnation: crate::block_on_test(get_crumbs_recording_state(
                    INSTANCE_ID.to_string(),
                    &state
                ))
                .unwrap()
                .instance_incarnation
            },
            &state,
            &app_state,
            Arc::new(crate::events::NoopEventSink)
        )),
        Err("Crumbs must be in Record mode".to_string()),
        "an arm with no slot rendering it would capture silence and say nothing"
    );
    assert_eq!(
        crate::block_on_test(crumbs_pad_audition_on(
            INSTANCE_ID.to_string(),
            60,
            100,
            &state
        )),
        Err("Native engine not running".to_string()),
        "a note with no slot rendering it would sound nothing and say nothing"
    );

    crate::block_on_test(destroy_crumbs(INSTANCE_ID.to_string(), &state, &app_state))
        .expect("a dormant instance destroys without an engine to remove it from");
    assert!(
        state
            .instances
            .lock()
            .expect("crumbs state lock should be available")
            .is_empty(),
        "destroy erases the whole of a dormant instance: its map entry"
    );
}

/// The first graph batch is where a dormant instance becomes a sampler: it
/// publishes exactly the batch a create with an engine publishes, and the
/// commands the panel queued while dormant reach the ring the slot drains,
/// so the engine state after its first pass is the one the panel set
/// before play.
#[test]
fn a_dormant_instance_attaches_on_the_engine_it_finds() {
    const INSTANCE_ID: &str = "before-first-play";

    let state = CrumbsState::default();
    let app_state = AppState::default();
    crate::block_on_test(create_crumbs(INSTANCE_ID.to_string(), &state, &app_state))
        .expect("a create before the engine runs must degrade, not refuse");
    crate::block_on_test(set_crumbs_param(
        INSTANCE_ID.to_string(),
        "filterCutoff".to_string(),
        0.25,
        &state,
    ))
    .expect("state the slot reads on its first pass queues while dormant");

    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *app_state
        .engine
        .lock()
        .expect("engine lock should be available") = Some(engine);

    let refusals = attach_dormant_crumbs(&state, &mut GraphRegistry::default(), &app_state.engine)
        .expect("both locks are free, so the attach reports refusals rather than an error")
        .refusals;
    assert!(
        refusals.is_empty(),
        "the engine had room for this slot: {refusals:?}"
    );

    match command_rx.pop() {
        Ok(GraphCommand::BeginBatch { commands }) => assert_eq!(
            commands, 1,
            "the attach's fence must announce the slot and its capture registration"
        ),
        Ok(_) => panic!("an attach must publish its registration behind a batch fence"),
        Err(_) => panic!("an attach must queue its batch fence"),
    }
    let registered_engine_plugin_id = match command_rx.pop() {
        Ok(GraphCommand::AddHostedPlugin(id, mut plugin, _)) => {
            let slot = plugin
                .as_any_mut()
                .downcast_mut::<CrumbsPluginSlot>()
                .expect("the registered plugin must be the crumbs slot");
            assert_eq!(
                slot.engine.sample_rate(),
                48_000.0,
                "the slot must be built at the rate of the engine it attaches to"
            );
            assert!(
                matches!(
                    slot.command_rx.pop(),
                    Ok(NativeCrumbsCommand::Engine(CrumbsCommand::SetParam { .. }))
                ),
                "what the panel set while dormant must reach the ring the slot drains"
            );
            id
        }
        Ok(_) => panic!("the batch's first command must register the crumbs slot"),
        Err(_) => panic!("an attach must queue the slot registration"),
    };

    assert!(
        command_rx.pop().is_err(),
        "an attach must queue its fence, the slot and its capture registration, nothing else"
    );

    assert_eq!(
        attached_plugin_id(&state, INSTANCE_ID),
        registered_engine_plugin_id,
        "the map entry must own the engine id carried by the registration command"
    );
}

/// Idle attachment is independent of capture capacity and preserves the
/// same incarnation and parked parameter writes.
#[test]
fn an_idle_dormant_instance_attaches_with_a_full_capture_bus() {
    let state = CrumbsState::default();
    let app = AppState::default();
    crate::block_on_test(create_crumbs("dormant".into(), &state, &app)).unwrap();
    crate::block_on_test(set_crumbs_param(
        "dormant".into(),
        "filterCutoff".into(),
        0.25,
        &state,
    ))
    .unwrap();
    let incarnation = state.instances.lock().unwrap()["dormant"]
        .recording()
        .incarnation;
    let (mut engine, mut commands, _retired) =
        daw_engine::engine_handle_for_command_capture(16).unwrap();
    for id in 0..CRUMBS_CAPTURE_RESERVE {
        engine.register_capture_consumer(id).unwrap();
    }
    while commands.pop().is_ok() {}
    *app.engine.lock().unwrap() = Some(engine);
    let report = attach_dormant_crumbs(&state, &mut GraphRegistry::default(), &app.engine).unwrap();
    assert!(report.refusals.is_empty());
    assert_eq!(report.attached, vec!["dormant"]);
    assert_eq!(
        state.instances.lock().unwrap()["dormant"]
            .recording()
            .incarnation,
        incarnation
    );
    assert!(matches!(
        commands.pop(),
        Ok(GraphCommand::BeginBatch { commands: 1 })
    ));
    match commands.pop().unwrap() {
        GraphCommand::AddHostedPlugin(_, mut plugin, _) => {
            let slot = plugin
                .as_any_mut()
                .downcast_mut::<CrumbsPluginSlot>()
                .unwrap();
            assert!(matches!(
                slot.command_rx.pop(),
                Ok(NativeCrumbsCommand::Engine(CrumbsCommand::SetParam {
                    value: 0.25,
                    ..
                }))
            ));
        }
        _ => panic!("attach publishes the persistent slot"),
    }
    assert!(
        commands.pop().is_err(),
        "idle attach does not register input"
    );
}

/// The panel's knobs are rAF-throttled, so one drag sends a value about
/// sixty times a second: a dormant instance that queued them would fill a
/// ring in seconds and then refuse every later write, leaving the engine
/// on a mid-drag value and the store on the final one. Dormant state is
/// state — one entry per parameter, whatever the gesture's length — and
/// the attach replays it with the pool the selection names.
#[test]
fn dormant_writes_survive_a_drag_longer_than_the_ring() {
    const INSTANCE_ID: &str = "before-first-play";
    // One past the command ring's depth: the write that a queue would have
    // had to refuse is the one whose value has to reach the engine.
    const DRAG_WRITES: usize = 129;
    const SAMPLE_ID: SampleId = 7;

    let state = CrumbsState::default();
    let app_state = AppState::default();
    crate::block_on_test(create_crumbs(INSTANCE_ID.to_string(), &state, &app_state))
        .expect("a create before the engine runs must degrade, not refuse");

    for write in 0..DRAG_WRITES {
        crate::block_on_test(set_crumbs_param(
            INSTANCE_ID.to_string(),
            "filterCutoff".to_string(),
            write as f32,
            &state,
        ))
        .unwrap_or_else(|error| panic!("write {write} of a drag must be taken: {error}"));
    }
    crate::block_on_test(set_crumbs_mode(
        INSTANCE_ID.to_string(),
        "slice".to_string(),
        &state,
    ))
    .expect("a mode set before play must be taken");

    // A sample loaded while dormant: `load_sample` decodes a file, so the
    // map is filled the way it fills it and the selection sent as it
    // sends it.
    {
        let mut instances = state
            .instances
            .lock()
            .expect("crumbs state lock should be available");
        let instance = instances
            .get_mut(INSTANCE_ID)
            .expect("the dormant instance owns a map entry");
        let sample = Arc::new(SampleData::from_mono(vec![0.5f32; 64], 48_000));
        instance.samples.insert(SAMPLE_ID, Arc::clone(&sample));
        instance
            .send(CrumbsCommand::AddSample {
                id: SAMPLE_ID,
                data: sample,
            })
            .expect("the map already holds the data, so the mirror parks");
        instance
            .send(CrumbsCommand::SetActiveSample(SAMPLE_ID))
            .expect("the selection parks");
    }

    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *app_state
        .engine
        .lock()
        .expect("engine lock should be available") = Some(engine);
    let refusals = attach_dormant_crumbs(&state, &mut GraphRegistry::default(), &app_state.engine)
        .expect("both locks are free, so the attach reports refusals rather than an error")
        .refusals;
    assert!(refusals.is_empty(), "the engine had room: {refusals:?}");

    assert!(
        matches!(command_rx.pop(), Ok(GraphCommand::BeginBatch { .. })),
        "an attach must publish its registration behind a batch fence"
    );
    let mut plugin = match command_rx.pop() {
        Ok(GraphCommand::AddHostedPlugin(_, plugin, _)) => plugin,
        Ok(_) => panic!("the batch's first command must register the crumbs slot"),
        Err(_) => panic!("an attach must queue the slot registration"),
    };
    let slot = plugin
        .as_any_mut()
        .downcast_mut::<CrumbsPluginSlot>()
        .expect("the registered plugin must be the crumbs slot");

    let mut params = Vec::new();
    let mut modes = 0;
    let mut added_samples = Vec::new();
    let mut last_selection = None;
    while let Ok(command) = slot.command_rx.pop() {
        match command {
            NativeCrumbsCommand::Engine(CrumbsCommand::SetParam { param, value }) => {
                params.push((param, value))
            }
            NativeCrumbsCommand::Engine(CrumbsCommand::SetMode(_)) => modes += 1,
            NativeCrumbsCommand::Engine(CrumbsCommand::AddSample { id, .. }) => {
                added_samples.push(id)
            }
            NativeCrumbsCommand::Engine(CrumbsCommand::SetActiveSample(id)) => {
                last_selection = Some(id)
            }
            _ => panic!("the replay must queue nothing else"),
        }
    }

    assert_eq!(
        params,
        vec![(CrumbsParam::FilterCutoff, (DRAG_WRITES - 1) as f32)],
        "one entry per parameter, holding the value the drag settled on"
    );
    assert_eq!(modes, 1, "the mode set before play reaches the engine once");
    assert_eq!(
        added_samples,
        vec![SAMPLE_ID],
        "the engine's pool is filled from the command-side map"
    );
    assert_eq!(
        last_selection,
        Some(SAMPLE_ID),
        "the replay ends on the sample the panel selected"
    );
}

/// An instance no strip ever splices still drains its command ring.
///
/// The slot is registered detached and a chain may never come for it: a
/// panel opened before the first play, a track left on the Web Audio path,
/// a device inserted mid-roll. [`CrumbsPluginSlot::process_block_internal`]
/// is the only drain of that ring, so an unrun slot leaves every gesture
/// the panel made banked until the ring reports "Command queue full" — and
/// hands the whole stale backlog to the first chain that takes it.
///
/// Driven on the real scheduler, by the production route, and never
/// spliced: [`OfflineRenderer`] is `AudioScheduler` without a device, the
/// registration commands are the ones [`create_crumbs`] published, and the
/// two gestures go through the command functions the addon calls. What is
/// observed is the drain itself — the ring comes back empty and the engine
/// voices the note that ring carried — and that none of it reached the mix,
/// because no chain is carrying this instance.
#[test]
fn an_unspliced_instance_still_drains_its_command_ring_on_a_running_scheduler() {
    use daw_engine::offline::{OfflineRenderer, OFFLINE_BLOCK_FRAMES};

    let state = CrumbsState::default();
    let app_state = AppState::default();
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *app_state
        .engine
        .lock()
        .expect("engine lock should be available") = Some(engine);

    let instance_id = "unspliced-crumbs";
    crate::block_on_test(create_crumbs(instance_id.to_string(), &state, &app_state))
        .expect("the create should register its runtime");

    // The registration batch, verbatim, onto a scheduler that renders it.
    let mut renderer = OfflineRenderer::new(48_000.0, 8);
    while let Ok(command) = command_rx.pop() {
        renderer
            .push(command)
            .expect("the renderer's ring holds the registration batch");
    }

    // A sample for the note to sound, then the two gestures a panel makes.
    let metering = {
        let mut instances = state
            .instances
            .lock()
            .expect("crumbs state lock should be available");
        let instance = instances
            .get_mut(instance_id)
            .expect("the create owns a map entry");
        instance
            .send(CrumbsCommand::AddSample {
                id: 1,
                data: Arc::new(SampleData::from_mono(vec![0.1; 4_800], 48_000)),
            })
            .expect("the command ring has room");
        instance
            .send(CrumbsCommand::SetActiveSample(1))
            .expect("the command ring has room");
        Arc::clone(&instance.metering)
    };
    state
        .instances
        .lock()
        .unwrap()
        .get_mut(instance_id)
        .unwrap()
        .send(CrumbsCommand::ArmRecording {
            threshold: 0.5,
            target_pad: 0,
            max_duration_secs: 1.0,
        })
        .expect("the DSP arm should reach the ring");
    crate::block_on_test(crumbs_pad_audition_on(
        instance_id.to_string(),
        60,
        100,
        &state,
    ))
    .expect("the note should reach the ring");

    let (left, right) = renderer.render(OFFLINE_BLOCK_FRAMES);

    let queued = {
        let instances = state
            .instances
            .lock()
            .expect("crumbs state lock should be available");
        let instance = instances
            .get(instance_id)
            .expect("the create owns a map entry");
        let CrumbsEngineSlot::Attached { ends, .. } = &instance.engine_slot else {
            panic!("the create attaches its instance to the running engine");
        };
        ends.command_tx.capacity() - ends.command_tx.slots()
    };
    assert_eq!(
        queued, 0,
        "an unspliced slot must still drain the ring its panel writes into"
    );
    assert!(
        metering.active_voice_count.load(Ordering::Relaxed) >= 1,
        "the engine must sound the note the drained ring carried"
    );
    assert!(
        left.iter().chain(right.iter()).all(|sample| *sample == 0.0),
        "an instance no chain carries must not reach the mix"
    );
}
