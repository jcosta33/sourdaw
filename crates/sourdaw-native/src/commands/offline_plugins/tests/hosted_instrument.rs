//! Hosted instruments: note timing, mixed MIDI through the rack, silent
//! strips, long parts and the offline note ceiling.

use super::support::*;
use super::*;

fn a_hosted_instrument_prints_the_notes_scheduled_on_it(format: Format) {
    let fx = InstalledFx::create(&format!("instrument-{format:?}"));
    let (state, _live) = state_with_live_instrument(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(Some(record_offline_state)));
    OFFLINE_STATE.with(|states| states.borrow_mut().clear());

    let print = render(batch(held_note_commands()), &state, &ui, &seams, None)
        .expect("the attached instrument renders offline");

    assert_frames_equal(&print, &the_held_notes_printed(format));
    let offline_states = OFFLINE_STATE.with(|states| states.borrow().clone());
    assert_eq!(offline_states.len(), 1, "one offline instance was built");
    let (offline_chunk, offline_rate) = &offline_states[0];
    let expected_offline = match format {
        Format::Clap => CLAP_RENDER_OFFLINE,
        Format::Vst3 => VST3_OFFLINE,
    };
    assert_eq!(
        recorded(offline_chunk, format).configured_mode,
        expected_offline
    );
    assert_eq!(*offline_rate, EXPORT_RATE);
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "one construction and one release, both on the UI thread"
    );
}

#[test]
fn a_clap_instrument_prints_the_notes_scheduled_on_it_on_their_samples() {
    a_hosted_instrument_prints_the_notes_scheduled_on_it(Format::Clap);
}

#[test]
fn a_vst3_instrument_prints_the_notes_scheduled_on_it_on_their_samples() {
    a_hosted_instrument_prints_the_notes_scheduled_on_it(Format::Vst3);
}

fn mixed_midi_print_preserves_both_instruments_and_rack_timing(format: Format) {
    const FERMENTER_ON: usize = 480;
    const FERMENTER_OFF: usize = 2_048;
    const DRY_MARKER: usize = 1_081;
    const GAIN_CHANGE: usize = 2 * daw_engine::offline::OFFLINE_BLOCK_FRAMES;

    let fx = InstalledFx::create(&format!("mixed-midi-{format:?}"));
    let (state, _live_instrument) = state_with_live_instrument(&fx, format);
    let effect_device = attach_second_live_fx(&fx, &state);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();

    let fermenter = vec![
        strip(
            "fermenter",
            json!([{ "id": "d-fermenter", "type": "fermenter", "bypassed": false,
                     "parameterValues": {} }]),
        ),
        json!({ "kind": "schedule-midi", "trackId": "fermenter", "deviceId": "d-fermenter",
                "probabilitySeed": 0, "notes": [note(FERMENTER_ON, 55, 101, true),
                                                  note(FERMENTER_OFF, 55, 0, false)] }),
    ];
    let dry_fermenter = render(batch(fermenter.clone()), &state, &ui, &seams, None)
        .expect("the isolated Fermenter note prints");
    assert!(dry_fermenter[..FERMENTER_ON]
        .iter()
        .all(|sample| *sample == 0.0));
    assert!(
        dry_fermenter[FERMENTER_ON..HELD_NOTES[0].0]
            .iter()
            .any(|sample| *sample != 0.0),
        "Fermenter sounds before the first hosted note"
    );

    let mut commands = fermenter;
    commands.extend(held_note_commands());
    commands.extend([
        strip(
            "midi-rack",
            json!([
                { "id": "d-gain", "type": "builtin-gain", "bypassed": false,
                  "parameterValues": { "gain_db": -20 } },
                effect_device,
            ]),
        ),
        strip("dry", json!([])),
        json!({ "kind": "set-track-output", "trackId": "fermenter",
                "target": { "kind": "track", "trackId": "midi-rack" } }),
        json!({ "kind": "set-track-output", "trackId": "t1",
                "target": { "kind": "track", "trackId": "midi-rack" } }),
        clip("dry", "impulse", DRY_MARKER, 4),
        json!({ "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": "midi-rack",
                            "deviceId": "d-gain", "parameterId": "gain_db" },
                "write": { "shape": "step", "time": GAIN_CHANGE as f64 / EXPORT_RATE,
                           "value": 0 } }),
    ]);
    let print = render(batch(commands), &state, &ui, &seams, None)
        .expect("the two instruments and their shared rack print offline");

    // The hosted instrument's own fixture law gives exact, distinct held
    // levels. The Gain step falls inside the first held note. A Gain placed
    // after the effect would change its two delayed taps too early.
    let gained: Vec<f32> = dry_fermenter
        .into_iter()
        .zip(the_held_notes_printed(format))
        .enumerate()
        .map(|(frame, (builtin, hosted))| {
            let gain = if frame < GAIN_CHANGE { 0.1 } else { 1.0 };
            (builtin + hosted) * gain
        })
        .collect();
    let mut expected = through_the_effect(&gained, |_| LIVE_GAIN as f32);
    assert!(
        expected[FERMENTER_ON + LATENCY_FRAMES..HELD_NOTES[0].0 + LATENCY_FRAMES]
            .iter()
            .any(|sample| *sample != 0.0),
        "an audible built-in voice reaches the effects before the hosted onset"
    );
    // The separately routed unity impulse is held by exactly the hosted
    // effect's latency at the engine's master, with no echo or Gain applied.
    expected[DRY_MARKER + LATENCY_FRAMES] += 1.0;
    assert_frames_equal(&print, &expected);
}

#[test]
fn mixed_midi_prints_keep_fermenter_and_clap_notes_aligned_through_the_rack() {
    mixed_midi_print_preserves_both_instruments_and_rack_timing(Format::Clap);
}

#[test]
fn mixed_midi_prints_keep_fermenter_and_vst3_notes_aligned_through_the_rack() {
    mixed_midi_print_preserves_both_instruments_and_rack_timing(Format::Vst3);
}

/// The notes land on the one device the batch addresses: the same render with
/// no notes prints silence, so the level above is the notes' and not the
/// instrument's idle output.
#[test]
fn a_hosted_instrument_with_no_notes_prints_silence() {
    let fx = InstalledFx::create("instrument-idle");
    let (state, _live) = state_with_live_instrument(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());

    let print = render(
        batch(vec![strip("t1", json!([fx_device()]))]),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect("the attached instrument renders offline");

    assert_frames_equal(&print, &vec![0.0; FRAMES]);
}

#[test]
fn the_probe_admits_the_attached_instrument_the_render_prints() {
    let fx = InstalledFx::create("instrument-probe");
    let (state, _live) = state_with_live_instrument(&fx, Format::Vst3);

    let probe = block_on_test(crate::commands::graph::map_graph_batch(
        json!([]),
        batch(held_note_commands()),
        EXPORT_RATE,
        None,
        &state,
    ))
    .expect("the probe answers");

    assert_eq!(probe["acceptance"], "accepted", "{probe}");
    assert_eq!(probe["reports"][0]["deviceIds"], json!(["d-fx"]));
}

/// A device on a strip that contributes nothing is omitted whatever it is, so
/// an instrument there builds no offline instance.
#[test]
fn a_hosted_instrument_on_a_silent_strip_builds_no_instance() {
    let fx = InstalledFx::create("instrument-silent");
    let (state, _live) = state_with_live_instrument(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut silent = strip("t1", json!([fx_device()]));
    silent["contributesAudio"] = json!(false);

    let print = render(batch(vec![silent]), &state, &ui, &fx.seams(), None)
        .expect("a silent strip renders");

    assert_frames_equal(&print, &vec![0.0; FRAMES]);
    assert_eq!(ui.tasks_run(), 0, "nothing was constructed");
}

/// Notes in the long part below: past the live store's reserve of events.
const LONG_PART_NOTES: usize = 3_000;
/// Frames between one note's on and the next's, and how long each is held.
/// Ten frames apart puts about fifty events in a 512-frame block, under the
/// block's event buffer, so only the store's size is under test.
const LONG_PART_SPACING: usize = 10;
const LONG_PART_HELD: usize = 4;
const LONG_PART_START: usize = 1_000;

fn long_part_velocity(index: usize) -> u8 {
    (1 + index % 127) as u8
}

fn long_part_on(index: usize) -> usize {
    LONG_PART_START + LONG_PART_SPACING * index
}

/// 3,000 notes is 6,000 events, three times what a live store holds.
fn a_hosted_instrument_prints_a_part_longer_than_the_live_store_holds(format: Format) {
    const {
        assert!(2 * LONG_PART_NOTES > daw_engine::midi::note_store::MIDI_NOTE_STORE_CAPACITY);
    }
    let fx = InstalledFx::create(&format!("instrument-long-{format:?}"));
    let (state, _live) = state_with_live_instrument(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let notes = (0..LONG_PART_NOTES)
        .flat_map(|index| {
            let velocity = long_part_velocity(index);
            [
                note(long_part_on(index), 60, velocity, true),
                note(long_part_on(index) + LONG_PART_HELD, 60, velocity, false),
            ]
        })
        .collect();
    let frames = long_part_on(LONG_PART_NOTES) + 2_048;
    let commands = vec![strip("t1", json!([fx_device()])), schedule_notes(notes)];

    let print = render_frames(
        batch(commands),
        frames as u32,
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect("a part longer than the live store holds prints whole");

    let level = |index: usize| instrument_level(format, long_part_velocity(index));
    for index in [0, LONG_PART_NOTES / 2, LONG_PART_NOTES - 1] {
        let on = long_part_on(index);
        assert_eq!(print[on - 1], 0.0, "silent before note {index}");
        assert_eq!(
            print[on..on + LONG_PART_HELD],
            [level(index); LONG_PART_HELD],
            "note {index} held"
        );
        assert_eq!(print[on + LONG_PART_HELD], 0.0, "silent after note {index}");
    }
    let sounding = print.iter().filter(|sample| **sample != 0.0).count();
    assert_eq!(sounding, LONG_PART_NOTES * LONG_PART_HELD);
}

#[test]
fn a_clap_instrument_prints_a_part_longer_than_the_live_store_holds() {
    a_hosted_instrument_prints_a_part_longer_than_the_live_store_holds(Format::Clap);
}

#[test]
fn a_vst3_instrument_prints_a_part_longer_than_the_live_store_holds() {
    a_hosted_instrument_prints_a_part_longer_than_the_live_store_holds(Format::Vst3);
}

/// Two batches at one device that together pass the offline ceiling are
/// refused by name before an instance is built: each fits the per-batch
/// ceiling, so only the per-device total can refuse them.
#[test]
fn notes_past_the_offline_ceiling_across_batches_refuse_the_render_by_name() {
    const CEILING: usize = super::OFFLINE_NOTE_EVENT_CEILING;
    let fx = InstalledFx::create("instrument-ceiling");
    let (state, _live) = state_with_live_instrument(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let half = (0..CEILING / 2 + 1)
        .map(|index| note(index, 60, 100, true))
        .collect::<Vec<_>>();
    let commands = vec![
        strip("t1", json!([fx_device()])),
        schedule_notes(half.clone()),
        schedule_notes(half),
    ];

    let refusal = render(batch(commands), &state, &ui, &fx.seams(), None)
        .expect_err("a store past the offline ceiling is refused");

    assert!(
        refusal.contains(&format!("past the store's ceiling of {CEILING}")),
        "{refusal}"
    );
    assert_eq!(ui.tasks_run(), 0, "nothing was constructed");
}

#[test]
fn hosted_instruments_audition_while_stopped_and_release_on_key_off_or_stop() {
    const BLOCK: usize = 64;
    const VELOCITY: u8 = 91;

    for format in [Format::Clap, Format::Vst3] {
        let fx = InstalledFx::create(&format!("stopped-audition-{format:?}"));
        let (mut engine, mut output) =
            daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
        // Drop the state's command producer before the driver reclaims its consumer.
        let (state, hosted) = state_with_live_instrument(&fx, format);
        engine
            .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
            .expect("register the live instrument as a hosted slot");
        *state.engine.lock().expect("engine") = Some(engine);

        let apply = |commands| {
            let result = block_on_test(apply_graph_commands(
                batch(commands),
                &state,
                &CrumbsState::default(),
            ))
            .expect("submit the audition to the native graph");
            assert_eq!(result["application"], "applied", "{format:?}: {result}");
        };
        let note = |is_note_on| {
            json!({ "kind": "send-midi-note", "trackId": "t1", "deviceId": "d-fx",
                    "note": 60, "velocity": VELOCITY, "channel": 0, "isNoteOn": is_note_on })
        };
        let transport = |playing| {
            json!({ "kind": "set-transport", "playing": playing,
                    "positionSeconds": 0, "locate": false })
        };
        let assert_callback = |output: &mut daw_engine::CaptureLifecycleDriver,
                               level: f32,
                               playing: bool,
                               playhead: u64| {
            output.service_owner_commands();
            let pcm = output
                .render_pcm(BLOCK)
                .expect("native stereo callback PCM");
            assert_eq!(pcm.len(), BLOCK * 2);
            for (frame, stereo) in pcm.as_chunks::<2>().0.iter().enumerate() {
                assert_eq!(*stereo, [level; 2], "{format:?} callback frame {frame}");
            }
            let position = state
                .engine
                .lock()
                .expect("engine")
                .as_mut()
                .expect("registered engine")
                .transport_position_snapshot();
            assert_eq!(position.playing, playing, "{format:?}");
            assert_eq!(position.playhead_frame, playhead, "{format:?}");
        };
        let sounding = instrument_level(format, VELOCITY);
        assert!(
            sounding > 0.0,
            "the expected voice must discriminate silence"
        );

        apply(vec![strip("t1", json!([fx_device()])), transport(false)]);
        assert_callback(&mut output, 0.0, false, 0);

        apply(vec![note(true)]);
        assert_callback(&mut output, sounding, false, 0);
        assert_callback(&mut output, sounding, false, 0);

        apply(vec![note(false)]);
        assert_callback(&mut output, 0.0, false, 0);

        apply(vec![transport(true)]);
        assert_callback(&mut output, 0.0, true, BLOCK as u64);

        apply(vec![note(true)]);
        assert_callback(&mut output, sounding, true, 2 * BLOCK as u64);
        assert_callback(&mut output, sounding, true, 3 * BLOCK as u64);

        apply(vec![transport(false)]);
        assert_callback(&mut output, 0.0, false, 3 * BLOCK as u64);
        assert_callback(&mut output, 0.0, false, 3 * BLOCK as u64);
    }
}

#[test]
fn hosted_instruments_release_held_live_notes_on_deliberate_rolling_locate() {
    const BLOCK: u32 = 64;
    const LOCATE_FRAME: u32 = 4_096;
    const HELD_VELOCITY: u8 = 91;
    const FRESH_VELOCITY: u8 = 53;
    let callback_frames = usize::try_from(BLOCK).expect("callback frame count");

    for format in [Format::Clap, Format::Vst3] {
        let fx = InstalledFx::create(&format!("rolling-locate-{format:?}"));
        let (mut engine, mut output) =
            daw_engine::capture_lifecycle_fixture(callback_frames, false)
                .expect("native output callback");
        // Drop the state's command producer before the driver reclaims its consumer.
        let (state, hosted) = state_with_live_instrument(&fx, format);
        engine
            .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
            .expect("register the live instrument as a hosted slot");
        *state.engine.lock().expect("engine") = Some(engine);

        let apply = |commands| {
            let result = block_on_test(apply_graph_commands(
                batch(commands),
                &state,
                &CrumbsState::default(),
            ))
            .expect("submit the rolling locate to the native graph");
            assert_eq!(result["application"], "applied", "{format:?}: {result}");
        };
        let note = |key: u8, velocity: u8| {
            json!({ "kind": "send-midi-note", "trackId": "t1", "deviceId": "d-fx",
                    "note": key, "velocity": velocity, "channel": 0, "isNoteOn": true })
        };
        let transport = |frame: u32, locate: bool| {
            json!({ "kind": "set-transport", "playing": true,
                    "positionSeconds": f64::from(frame) / LIVE_RATE, "locate": locate })
        };
        let assert_callback =
            |output: &mut daw_engine::CaptureLifecycleDriver, level: f32, playhead: u32| {
                output.service_owner_commands();
                let pcm = output
                    .render_pcm(callback_frames)
                    .expect("native stereo callback PCM");
                assert_eq!(pcm.len(), callback_frames * 2);
                for (frame, stereo) in pcm.as_chunks::<2>().0.iter().enumerate() {
                    assert_eq!(*stereo, [level; 2], "{format:?} callback frame {frame}");
                }
                let position = state
                    .engine
                    .lock()
                    .expect("engine")
                    .as_mut()
                    .expect("registered engine")
                    .transport_position_snapshot();
                assert!(position.playing, "{format:?} keeps rolling");
                assert_eq!(position.playhead_frame, u64::from(playhead), "{format:?}");
            };
        let held_level = instrument_level(format, HELD_VELOCITY);
        let fresh_level = instrument_level(format, FRESH_VELOCITY);
        assert!(held_level > 0.0, "the held voice discriminates silence");
        assert!(fresh_level > 0.0, "the fresh voice discriminates silence");
        assert_ne!(
            held_level, fresh_level,
            "the new voice has a distinct level"
        );

        apply(vec![strip("t1", json!([fx_device()])), transport(0, false)]);
        assert_callback(&mut output, 0.0, BLOCK);

        apply(vec![note(60, HELD_VELOCITY)]);
        assert_callback(&mut output, held_level, 2 * BLOCK);
        assert_callback(&mut output, held_level, 3 * BLOCK);

        apply(vec![transport(3 * BLOCK, false)]);
        assert_callback(&mut output, held_level, 4 * BLOCK);
        assert_callback(&mut output, held_level, 5 * BLOCK);

        apply(vec![transport(LOCATE_FRAME, true)]);
        assert_callback(&mut output, 0.0, LOCATE_FRAME + BLOCK);
        assert_callback(&mut output, 0.0, LOCATE_FRAME + 2 * BLOCK);

        apply(vec![note(72, FRESH_VELOCITY)]);
        assert_callback(&mut output, fresh_level, LOCATE_FRAME + 3 * BLOCK);
        assert_callback(&mut output, fresh_level, LOCATE_FRAME + 4 * BLOCK);
    }
}

#[test]
fn hosted_instruments_sound_scheduled_notes_at_exact_callback_frames() {
    const BLOCK: usize = 128;
    const NOTES: [(usize, usize, u8, u8); 3] =
        [(3, 5, 60, 32), (127, 130, 64, 64), (192, 200, 67, 96)];

    for format in [Format::Clap, Format::Vst3] {
        for silent in [false, true] {
            let fx = InstalledFx::create(&format!("scheduled-callback-{format:?}-{silent}"));
            let (mut engine, mut output) = daw_engine::capture_lifecycle_fixture(BLOCK, false)
                .expect("native output callback");
            // The state's command producer drops before the driver's consumer.
            let (state, hosted) = state_with_live_instrument(&fx, format);
            engine
                .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
                .expect("register the live instrument as a hosted slot");
            *state.engine.lock().expect("engine") = Some(engine);

            let mut notes = Vec::new();
            if !silent {
                for (on, off, key, velocity) in NOTES {
                    for (frame, is_note_on) in [(on, true), (off, false)] {
                        notes.push(json!({ "time": frame as f64 / LIVE_RATE, "note": key,
                            "velocity": velocity, "channel": 0, "isNoteOn": is_note_on }));
                    }
                }
            }
            let result = block_on_test(apply_graph_commands(
                batch(vec![
                    strip("t1", json!([fx_device()])),
                    schedule_notes(notes),
                    json!({ "kind": "set-transport", "playing": true,
                        "positionSeconds": 0, "locate": false }),
                ]),
                &state,
                &CrumbsState::default(),
            ))
            .expect("submit scheduled notes to the native graph");
            assert_eq!(result["application"], "applied", "{format:?}: {result}");

            for block in 0..3 {
                output.service_owner_commands();
                let pcm = output
                    .render_pcm(BLOCK)
                    .expect("native stereo callback PCM");
                assert_eq!(pcm.len(), BLOCK * 2, "{format:?} block {block}");
                for (offset, stereo) in pcm.as_chunks::<2>().0.iter().enumerate() {
                    let frame = block * BLOCK + offset;
                    let mut expected = 0.0;
                    if !silent {
                        for (on, off, _, velocity) in NOTES {
                            if (on..off).contains(&frame) {
                                expected = instrument_level(format, velocity);
                            }
                        }
                    }
                    assert_eq!(
                        *stereo, [expected; 2],
                        "{format:?} silent={silent} frame {frame}"
                    );
                }
            }
        }
    }
}
