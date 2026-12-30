//! The panel controls: pad audition receipts and their native mix.

use super::support::*;
use super::*;

#[test]
fn pad_audition_release_reaches_a_full_command_ring() {
    let state = CrumbsState::default();
    let (instance, _, _, mut commands) = instance_with_rings();
    state
        .instances
        .lock()
        .unwrap()
        .insert("sampler".into(), instance);

    let audition_id =
        crate::block_on_test(crumbs_pad_audition_on("sampler".into(), 60, 100, &state))
            .expect("the empty queue admits a pad attack");
    {
        let mut instances = state.instances.lock().unwrap();
        let instance = instances.get_mut("sampler").unwrap();
        fill_command_ring(instance);
        let CrumbsEngineSlot::Attached { ends, .. } = &mut instance.engine_slot else {
            panic!("the sampler is attached");
        };
        assert_eq!(
            ends.command_tx
                .push_native(NativeCrumbsCommand::StopTake { take_id: 0 }),
            Err(crate::host::native_bridge::CrumbsCommandQueueFull),
            "native recording commands also respect the release reservation"
        );
    }
    assert!(matches!(
        commands.pop(),
        Ok(CrumbsCommand::PadAuditionOn { note: 60, velocity: 100, audition_id: id })
            if id == audition_id
    ));
    assert_eq!(
        crate::block_on_test(crumbs_pad_audition_on("sampler".into(), 61, 100, &state)),
        Err("Command queue full".to_string()),
        "one unreserved slot cannot admit both a new attack and its release"
    );
    {
        let mut instances = state.instances.lock().unwrap();
        let CrumbsEngineSlot::Attached { ends, .. } =
            &mut instances.get_mut("sampler").unwrap().engine_slot
        else {
            panic!("the sampler is attached");
        };
        ends.command_tx
            .push_native(NativeCrumbsCommand::StopTake { take_id: 0 })
            .unwrap();
    }
    let release = || {
        crate::block_on_test(crumbs_pad_audition_off(
            "sampler".into(),
            audition_id,
            &state,
        ))
    };
    release().expect("an accepted pad attack guarantees room for its release");
    release().expect("duplicate release adds nothing to the full ring");
    for _ in 0..6 {
        assert!(matches!(commands.pop(), Ok(CrumbsCommand::AllNotesOff)));
    }
    assert!(matches!(
        commands.0.pop(),
        Ok(NativeCrumbsCommand::StopTake { take_id: 0 })
    ));
    assert!(matches!(
        commands.pop(),
        Ok(CrumbsCommand::PadAuditionOff { audition_id: id }) if id == audition_id
    ));
    assert!(commands.pop().is_err());
}

#[test]
fn pad_audition_receipts_do_not_cross_runtime_replacement() {
    let state = CrumbsState::default();
    let app = AppState::default();
    let (engine, _graph_commands, _retired) =
        daw_engine::engine_handle_for_command_capture(16).unwrap();
    *app.engine.lock().unwrap() = Some(engine);
    let start = || crate::block_on_test(crumbs_pad_audition_on("sampler".into(), 60, 100, &state));
    let release = |id| crate::block_on_test(crumbs_pad_audition_off("sampler".into(), id, &state));
    let queued = || {
        let instances = state.instances.lock().unwrap();
        let CrumbsEngineSlot::Attached { ends, .. } = &instances["sampler"].engine_slot else {
            panic!("the sampler is attached");
        };
        ends.command_tx.capacity() - ends.command_tx.slots()
    };

    crate::block_on_test(create_crumbs("sampler".into(), &state, &app)).unwrap();
    let original = start().unwrap();
    crate::block_on_test(destroy_crumbs("sampler".into(), &state, &app)).unwrap();
    release(original).unwrap();
    crate::block_on_test(create_crumbs("sampler".into(), &state, &app)).unwrap();
    let replacement = start().unwrap();
    assert_ne!(original, replacement);
    assert_eq!(queued(), 1);

    release(original).unwrap();
    assert_eq!(
        queued(),
        1,
        "the replacement never receives the old release"
    );
    release(replacement).unwrap();
    assert_eq!(
        queued(),
        2,
        "only the replacement receipt releases its hold"
    );
    release(replacement).unwrap();
    assert_eq!(queued(), 2, "a duplicate never reaches the FIFO");
}

#[test]
fn pad_audition_release_preserves_equal_pitch_voices_in_the_native_mix() {
    use daw_engine::offline::{OfflineRenderer, OFFLINE_BLOCK_FRAMES};
    use daw_engine::plugin_slot::MidiNoteEvent;
    use daw_engine::timeline::{ChainEntry, DeviceKind, TimelineTrack};

    let state = CrumbsState::default();
    let app = AppState::default();
    let (engine, mut graph_commands, _retired) =
        daw_engine::engine_handle_for_command_capture(16).unwrap();
    *app.engine.lock().unwrap() = Some(engine);
    crate::block_on_test(create_crumbs("sampler".into(), &state, &app)).unwrap();
    let plugin_id = attached_plugin_id(&state, "sampler");
    let mut renderer = OfflineRenderer::new(48_000.0, 16);
    while let Ok(command) = graph_commands.pop() {
        renderer.push(command).unwrap();
    }
    renderer
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    let entry = ChainEntry {
        effect_id: plugin_id,
        kind: DeviceKind::Generator,
    };
    renderer
        .push(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry,
            index: 0,
            hold: entry.input_hold(),
        })
        .unwrap();
    let metering = {
        let mut instances = state.instances.lock().unwrap();
        let instance = instances.get_mut("sampler").unwrap();
        instance
            .send(CrumbsCommand::AddSample {
                id: 1,
                data: Arc::new(SampleData::from_mono(vec![0.1; 48_000], 48_000)),
            })
            .unwrap();
        instance.send(CrumbsCommand::SetActiveSample(1)).unwrap();
        for (param, value) in [
            (CrumbsParam::Attack, 0.0),
            (CrumbsParam::Decay, 0.0),
            (CrumbsParam::Sustain, 1.0),
            (CrumbsParam::Release, 0.0),
        ] {
            instance
                .send(CrumbsCommand::SetParam { param, value })
                .unwrap();
        }
        Arc::clone(&instance.metering)
    };
    let start = |velocity| {
        crate::block_on_test(crumbs_pad_audition_on(
            "sampler".into(),
            60,
            velocity,
            &state,
        ))
        .unwrap()
    };
    let release =
        |id| crate::block_on_test(crumbs_pad_audition_off("sampler".into(), id, &state)).unwrap();
    let peak = |renderer: &mut OfflineRenderer| {
        let (left, right) = renderer.render(OFFLINE_BLOCK_FRAMES);
        left.into_iter()
            .chain(right)
            .map(f32::abs)
            .fold(0.0, f32::max)
    };
    let voices = || metering.active_voice_count.load(Ordering::Relaxed);
    let loud = start(127);
    let loud_peak = peak(&mut renderer);
    assert!(loud_peak > 0.01);
    assert_eq!(voices(), 1);

    let quiet = start(24);
    let ordinary_note = MidiNoteEvent {
        note: 60,
        velocity: 100,
        channel: 0,
        is_note_on: true,
        frame_offset: 0,
        probability_cutoff: u64::from(u32::MAX) + 1,
        project_probability_seed: 0,
        clip_id_hash: 0,
        event_id_hash: 0,
        absolute_occurrence_index: 0,
        articulation_id: None,
        message: daw_engine::plugin_slot::MidiChannelMessage::Note,
        voice_id: None,
    };
    renderer
        .push(GraphCommand::SendMidiNote(plugin_id, ordinary_note))
        .unwrap();
    let different_pitch = MidiNoteEvent {
        note: 67,
        velocity: 16,
        ..ordinary_note
        voice_id: None,
    };
    renderer
        .push(GraphCommand::SendMidiNote(plugin_id, different_pitch))
        .unwrap();
    assert!(peak(&mut renderer) > loud_peak);
    assert_eq!(voices(), 4);

    release(quiet);
    assert!(peak(&mut renderer) > loud_peak * 0.9);
    assert_eq!(
        voices(),
        3,
        "pad up leaves both ordinary voices and the other pad voice"
    );
    renderer
        .push(GraphCommand::SendMidiNote(
            plugin_id,
            MidiNoteEvent {
                is_note_on: false,
                velocity: 0,
                ..ordinary_note
                voice_id: None,
            },
        ))
        .unwrap();
    assert!(
        peak(&mut renderer) > loud_peak * 0.9,
        "the loud pad survives both releases"
    );
    assert_eq!(voices(), 2, "ordinary note off does not release a pad hold");

    release(loud);
    let different_pitch_peak = peak(&mut renderer);
    assert!(different_pitch_peak > loud_peak * 0.05 && different_pitch_peak < loud_peak * 0.5);
    assert_eq!(
        voices(),
        1,
        "the different-pitch MIDI voice is still audible"
    );
    renderer
        .push(GraphCommand::SendMidiNote(
            plugin_id,
            MidiNoteEvent {
                is_note_on: false,
                velocity: 0,
                ..different_pitch
                voice_id: None,
            },
        ))
        .unwrap();
    assert_eq!(peak(&mut renderer), 0.0);
    assert_eq!(voices(), 0);
}
