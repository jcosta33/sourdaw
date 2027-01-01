use crate::commands::graph::mapping::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, midi_batch, registry_with_hosted_device, sample_pool, send_mapped,
    strip_state, MIDI_DEVICE_EFFECT_ID,
};
use crate::commands::graph::wire::*;
use crate::commands::graph_refusals::GraphRefusal;
use crate::state::{TimelineSample, TimelineSamplePool};
use daw_engine::offline::OfflineRenderer;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{
    ClipFadeInterval, ClipPassScope, ClipPlacement, ClipWindow, TimelineClip,
};
use serde_json::json;
use serde_json::Value;
use std::sync::Arc;

fn clip_with_pass_scope(scope: Option<&str>) -> Value {
    let mut playback = json!({
        "trackId": "t1", "source": { "sourceId": "source-a" },
        "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
        "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } });
    if let Some(scope) = scope {
        playback["passScope"] = json!(scope);
    }
    json!({ "schemaVersion": 1, "commands": [
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "schedule-clip", "playback": playback }
    ] })
}

fn mapped_pass_scope(scope: Option<&str>) -> ClipPassScope {
    let payload = parse_batch(clip_with_pass_scope(scope))
        .unwrap_or_else(|refusal| panic!("pass scope {scope:?} must decode: {refusal}"));
    let mapped = map_unbound_batch(
        &payload,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a scoped clip must map");
    mapped
        .ops
        .iter()
        .find_map(|op| match op {
            GraphCommand::AddClip(_, clip) => Some(clip.pass_scope()),
            _ => None,
        })
        .expect("the batch must add its clip")
}

#[test]
fn a_clip_pass_scope_maps_each_value_and_defaults_to_every_pass() {
    let cases = [
        (None, ClipPassScope::EveryPass),
        (Some("every-pass"), ClipPassScope::EveryPass),
        (Some("entry-pass"), ClipPassScope::EntryPass),
        (Some("after-wrap"), ClipPassScope::AfterWrap),
    ];
    for (wire, expected) in cases {
        assert_eq!(mapped_pass_scope(wire), expected, "passScope {wire:?}");
    }
}

#[test]
fn a_null_or_wrong_typed_clip_pass_scope_refuses_the_batch() {
    for raw_scope in [json!(null), json!(123)] {
        let mut value = clip_with_pass_scope(None);
        value["commands"][1]["playback"]["passScope"] = raw_scope.clone();
        let refusal = parse_batch(value)
            .err()
            .unwrap_or_else(|| panic!("passScope {raw_scope} must refuse"));
        assert!(
            refusal.to_string().contains("passScope"),
            "passScope {raw_scope}: {refusal}"
        );
    }
}

/// A faded parent playback a second long from 1 s, entering its source
/// half a second in, with `extra` merged into it.
fn windowed_clip_batch(extra: Value) -> Value {
    let mut playback = json!({
        "trackId": "t1", "source": { "sourceId": "source-a" },
        "startTime": 1, "sourceOffsetSeconds": 0.25, "durationSeconds": 0.5,
        "playbackRate": 1, "gain": 0.7,
        "fade": { "fadeIn": { "reachesFullAt": 1.1 }, "fadeOut": { "beginsAt": 1.4 },
                  "microFadeSeconds": 0.001 } });
    for (key, value) in extra.as_object().expect("extra fields are an object") {
        playback[key] = value.clone();
    }
    json!({ "schemaVersion": 1, "commands": [
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "schedule-clip", "playback": playback }
    ] })
}

fn map_windowed_clip(extra: Value) -> Result<Box<TimelineClip>, String> {
    let payload = parse_batch(windowed_clip_batch(extra))
        .unwrap_or_else(|refusal| panic!("the windowed clip must decode: {refusal}"));
    let mapped = map_unbound_batch(
        &payload,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )?;
    Ok(mapped
        .ops
        .into_iter()
        .find_map(|op| match op {
            GraphCommand::AddClip(_, clip) => Some(clip),
            _ => None,
        })
        .expect("the batch must add its clip"))
}

fn fractional_fade() -> Value {
    json!({"fractionalIntervals": {
        "legacy": {"fadeIn": {}, "fadeOut": {"beginsAt": 1.4}, "microFadeSeconds": 0.001},
        "fadeIn": {"startTime": -0.00003125, "endTime": 1.00003125, "startGain": 0.2, "endGain": 1.0}
    }})
}

#[test]
fn fractional_fade_wire_dispatch_refuses_invalid_and_legacy_readers() {
    let legacy = json!({"fadeIn": {"futureEdge": true}, "fadeOut": {"futureEdge": true}, "microFadeSeconds": 0.0, "futureField": true});
    assert!(serde_json::from_value::<ClipFadePayload>(legacy).is_ok());
    let extended = fractional_fade();
    assert!(serde_json::from_value::<ClipFadePayload>(extended.clone()).is_ok());
    assert!(serde_json::from_value::<LegacyClipFadePayload>(extended.clone()).is_err());
    let mut mixed = extended.clone();
    mixed["microFadeSeconds"] = json!(0);
    let mut bad_gain = extended.clone();
    bad_gain["fractionalIntervals"]["fadeIn"]["startGain"] = json!(1.1);
    let mut inverted = extended.clone();
    inverted["fractionalIntervals"]["fadeIn"]["endTime"] = json!(-1);
    let mut nested_marker = extended.clone();
    nested_marker["fractionalIntervals"]["legacy"]["fractionalIntervals"] = json!({});
    let mut in_unknown = extended.clone();
    in_unknown["fractionalIntervals"]["legacy"]["fadeIn"]["unknown"] = json!(true);
    let mut out_unknown = extended.clone();
    out_unknown["fractionalIntervals"]["legacy"]["fadeOut"]["unknown"] = json!(true);
    let mut in_wrong_shape = extended.clone();
    in_wrong_shape["fractionalIntervals"]["legacy"]["fadeIn"] = json!([]);
    let mut out_wrong_shape = extended.clone();
    out_wrong_shape["fractionalIntervals"]["legacy"]["fadeOut"] = json!(42);
    for invalid in [
        mixed,
        bad_gain,
        inverted,
        nested_marker,
        in_unknown,
        out_unknown,
        in_wrong_shape,
        out_wrong_shape,
        json!({"fractionalIntervals": null}),
        json!({"fractionalIntervals": {"legacy": {"microFadeSeconds": 0}}}),
        json!({"fractionalIntervals": {"legacy": {"microFadeSeconds": 0}, "fadeIn": {}}}),
    ] {
        assert!(serde_json::from_value::<ClipFadePayload>(invalid).is_err());
    }
}

#[test]
fn fractional_fade_maps_parent_relative_and_controls_replacement_identity() {
    let side = FractionalFadeInterval {
        start_time: -0.00003125,
        end_time: 1.00003125,
        start_gain: 0.2,
        end_gain: 1.0,
    };
    assert_eq!(
        map_fade_interval(&side, 48_000.0, 48_000).unwrap(),
        ClipFadeInterval::new(-48_001.5, 1.5, 0.2, 1.0).unwrap()
    );
    assert!(map_fade_interval(&side, 48_000.0, 9_007_199_254_740_993).is_err());

    let samples = sample_pool();
    let mut first = GraphRegistry::default();
    let mut second = GraphRegistry::default();
    let mut changed = GraphRegistry::default();
    let batch = parse_batch(windowed_clip_batch(json!({"fade": fractional_fade()}))).unwrap();
    map_unbound_batch(&batch, &mut first, &samples, 48_000.0).unwrap();
    map_unbound_batch(&batch, &mut second, &samples, 48_000.0).unwrap();
    let identity = Arc::new(());
    first.strip_clips_mut("t1").unwrap()[0].set_material(Some(Arc::clone(&identity)));
    second.strip_clips_mut("t1").unwrap()[0].set_material(Some(Arc::clone(&identity)));
    let original = &first.strip("t1").unwrap().clips()[0];
    assert!(original.identical(&second.strip("t1").unwrap().clips()[0]));
    assert_eq!(original.fade().fade_in_frames, None);
    assert_eq!(original.fade().fade_out_frames, Some(4_800));
    let mut different = fractional_fade();
    different["fractionalIntervals"]["fadeIn"]["startGain"] = json!(0.3);
    let batch = parse_batch(windowed_clip_batch(json!({"fade": different}))).unwrap();
    map_unbound_batch(&batch, &mut changed, &samples, 48_000.0).unwrap();
    changed.strip_clips_mut("t1").unwrap()[0].set_material(Some(identity));
    assert!(!original.identical(&changed.strip("t1").unwrap().clips()[0]));
}

#[test]
fn a_windowed_clip_sounds_its_stretch_of_the_parent_with_the_parents_fades() {
    let parent = map_windowed_clip(json!({})).expect("the parent maps");
    let window = json!({ "window": {
        "fromFrame": 3_000, "toFrame": 21_000, "atFrame": 96_123, "sampleRate": 48_000 } });
    let part = map_windowed_clip(window).expect("a valid window maps");

    assert_eq!(
        part.placement(),
        ClipPlacement {
            start_frame: 96_123,
            source_offset_frames: parent.placement().source_offset_frames,
            length_frames: 18_000,
        }
    );
    assert_eq!(
        part.window(),
        ClipWindow {
            parent_offset: 3_000,
            parent_length: parent.placement().length_frames,
            closing_fade_frames: 0,
        }
    );
    // The fades, gain and rate are the parent's, rounded against the
    // parent's own start and end.
    assert_eq!(part.playback(), parent.playback());
    assert_eq!(parent.playback().fade.fade_in_frames, Some(4_800));
    assert_eq!(parent.playback().fade.fade_out_frames, Some(4_800));
    // A playback without a window is the whole parent.
    assert_eq!(
        parent.window(),
        ClipWindow {
            parent_offset: 0,
            parent_length: 24_000,
            closing_fade_frames: 0,
        }
    );
}

#[test]
fn a_window_that_states_a_closing_fade_carries_it_in_frames_beside_the_parents_playback() {
    let parent = map_windowed_clip(json!({})).expect("the parent maps");
    let cut = map_windowed_clip(json!({ "window": {
        "fromFrame": 0, "toFrame": 18_000, "atFrame": 48_000, "sampleRate": 48_000,
        "closingFadeFrames": 144 } }))
    .expect("a window with a closing fade maps");

    assert_eq!(cut.window().closing_fade_frames, 144);
    assert_eq!(cut.placement().length_frames, 18_000);
    assert_eq!(cut.playback(), parent.playback());
}

#[test]
fn a_window_that_is_not_whole_frames_inside_its_parent_is_refused() {
    let window = |from: Value, to: Value, at: Value, rate: Value| json!({ "window": { "fromFrame": from, "toFrame": to, "atFrame": at, "sampleRate": rate } });
    let cases = [
        (
            window(json!(-1), json!(10), json!(0), json!(48_000)),
            "window fromFrame -1 refused",
        ),
        (
            window(json!(0), json!(10.5), json!(0), json!(48_000)),
            "window toFrame 10.5 refused",
        ),
        (
            window(json!(0), json!(10), json!(1e300), json!(48_000)),
            "window atFrame 10000000000000000000000",
        ),
        (
            json!({ "window": { "fromFrame": 0, "toFrame": 10, "atFrame": 0,
                "sampleRate": 48_000, "closingFadeFrames": 1.5 } }),
            "window closingFadeFrames 1.5 refused",
        ),
        (
            json!({ "window": { "fromFrame": 0, "toFrame": 10, "atFrame": 0,
                "sampleRate": 48_000, "closingFadeFrames": -1 } }),
            "window closingFadeFrames -1 refused",
        ),
        (
            window(json!(10), json!(10), json!(0), json!(48_000)),
            "window [10, 10) holds no frame",
        ),
        (
            window(json!(20), json!(10), json!(0), json!(48_000)),
            "window [20, 10) holds no frame",
        ),
        (
            window(json!(0), json!(24_001), json!(0), json!(48_000)),
            "window ends at frame 24001, past its parent clip's 24000 frames",
        ),
        (
            window(json!(0), json!(10), json!(0), json!(44_100)),
            "window frames counted at 44100 Hz cannot be placed on an engine running at 48000 Hz",
        ),
    ];
    for (extra, expected) in cases {
        let refusal = map_windowed_clip(extra.clone())
            .err()
            .unwrap_or_else(|| panic!("{extra} must be refused"));
        assert!(refusal.contains(expected), "{extra}: {refusal}");
    }
}

#[test]
fn a_window_frame_past_the_frame_range_is_refused() {
    // JSON numbers cannot carry a non-finite value, so the decoder's own
    // number is checked here directly, beside the frame range's end.
    let parent = ClipPlacement {
        start_frame: 0,
        source_offset_frames: 0,
        length_frames: 5_000,
    };
    for at_frame in [f64::NAN, f64::INFINITY, 18_446_744_073_709_551_616.0] {
        let window = ClipWindowPayload {
            from_frame: 0.0,
            to_frame: 10.0,
            at_frame,
            sample_rate: 48_000.0,
            closing_fade_frames: None,
        };
        assert!(matches!(
            windowed_placement(&window, parent, false, 48_000.0),
            Err(GraphRefusal::ClipWindowFrameInvalid {
                field: "atFrame",
                ..
            })
        ));
    }
    // 2^64 - 2048 is the last whole frame a double holds below the range's
    // end: a short window starting there still ends inside the range, a
    // long one does not.
    let near_end = 18_446_744_073_709_549_568.0;
    let window_of = |to_frame: f64| ClipWindowPayload {
        from_frame: 0.0,
        to_frame,
        at_frame: near_end,
        sample_rate: 48_000.0,
        closing_fade_frames: None,
    };
    assert!(windowed_placement(&window_of(10.0), parent, false, 48_000.0).is_ok());
    assert!(matches!(
        windowed_placement(&window_of(4_096.0), parent, false, 48_000.0),
        Err(GraphRefusal::ClipWindowFrameInvalid {
            field: "atFrame",
            ..
        })
    ));
}

#[test]
fn a_windowed_clip_carrying_a_gain_envelope_is_refused() {
    let envelope = json!([{ "timeSec": 1, "gain": 1 }, { "timeSec": 1.5, "gain": 0 }]);
    let refusal = map_windowed_clip(json!({
        "envelope": envelope,
        "window": { "fromFrame": 0, "toFrame": 10, "atFrame": 0, "sampleRate": 48_000 } }))
    .err()
    .expect("a window with an envelope must be refused");
    assert!(refusal.contains("carries a gain envelope"), "{refusal}");
    // Without a window the field is ignored, exactly as before windows.
    assert!(map_windowed_clip(json!({ "envelope": envelope })).is_ok());
}

#[test]
fn split_windowed_clips_through_map_schedule_clip_render_the_unsplit_parent_across_a_loop_wrap() {
    // Loop 0.1..0.3 s (4,800..14,400 frames) with 0.05 s (2,400-frame) delay:
    // cutFrame = 7,200 (0.15 s), overhangEndFrame = 16,800 (0.35 s).
    // Parent clip sounds 0.13..0.37 s (6,240..17,760, length 11,520) with a
    // 100 ms fade-in (0.13..0.23 s) spanning cutFrame and an 80 ms fade-out
    // (0.29..0.37 s) spanning loopEnd.
    const SAMPLE_RATE: f32 = 48_000.0;
    const LOOP_START: u64 = 4_800;
    const LOOP_END: u64 = 14_400;
    const LOOP_FRAMES: usize = (LOOP_END - LOOP_START) as usize;
    const CLIP_HEAD: usize = 6_240;
    const CLIP_LEN: usize = 11_520;

    let mut samples = TimelineSamplePool::default();
    let material: Arc<[f32]> = (0..48_000)
        .map(|i| 0.5 * ((i as f32) * 0.013).sin() + 0.000_02 * i as f32)
        .collect::<Vec<_>>()
        .into();
    samples.insert(
        "ramp".to_string(),
        TimelineSample {
            left: Arc::clone(&material),
            right: Arc::clone(&material),
            sample_rate: SAMPLE_RATE,
        },
    );

    let parent_playback = json!({
        "trackId": "t1",
        "source": { "sourceId": "ramp" },
        "startTime": 0.13,
        "sourceOffsetSeconds": 0.05,
        "durationSeconds": 0.24,
        "playbackRate": 1,
        "gain": 0.75,
        "fade": {
            "fadeIn": { "reachesFullAt": 0.23 },
            "fadeOut": { "beginsAt": 0.29 },
            "microFadeSeconds": 0.002
        }
    });

    let render_parent = || -> Vec<f32> {
        let batch = parse_batch(json!({
            "schemaVersion": 1,
            "commands": [
                { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
                  "devices": [], "honorMuted": true, "contributesAudio": true },
                { "kind": "schedule-clip", "playback": parent_playback },
                { "kind": "set-transport", "playing": true, "positionSeconds": 0.13 }
            ]
        }))
        .expect("parent batch decodes");
        let mapped =
            map_unbound_batch(&batch, &mut GraphRegistry::default(), &samples, SAMPLE_RATE)
                .expect("parent batch maps");
        let mut renderer = OfflineRenderer::new(SAMPLE_RATE, 64);
        send_mapped(&mut renderer, mapped.ops);
        renderer.render(CLIP_LEN).0
    };
    let parent_audio = render_parent();
    assert!(parent_audio.iter().any(|s| s.abs() > 0.1));

    let with_window = |from: u64, to: u64, at: u64, scope: &str| {
        let mut playback = parent_playback.clone();
        playback["window"] = json!({
            "fromFrame": from,
            "toFrame": to,
            "atFrame": at,
            "sampleRate": SAMPLE_RATE
        });
        playback["passScope"] = json!(scope);
        json!({ "kind": "schedule-clip", "playback": playback })
    };

    let split_batch = parse_batch(json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            with_window(0, 960, 6_240, "entry-pass"),
            with_window(960, 11_520, 7_200, "every-pass"),
            with_window(8_160, 10_560, 4_800, "after-wrap"),
            { "kind": "set-transport", "playing": true, "positionSeconds": 0.1 }
        ]
    }))
    .expect("split batch decodes");
    let mapped = map_unbound_batch(
        &split_batch,
        &mut GraphRegistry::default(),
        &samples,
        SAMPLE_RATE,
    )
    .expect("split batch maps");
    let mut renderer = OfflineRenderer::new(SAMPLE_RATE, 64);
    renderer
        .push(GraphCommand::SetLoopRegion(
            daw_engine::transport_map::LoopRegion {
                enabled: true,
                start_frame: LOOP_START,
                end_frame: LOOP_END,
            },
        ))
        .expect("loop region fits");
    send_mapped(&mut renderer, mapped.ops);

    let (entry_pass, _) = renderer.render(LOOP_FRAMES);
    let (wrapped_pass, _) = renderer.render(LOOP_FRAMES);

    let pre_entry = CLIP_HEAD - LOOP_START as usize;
    assert!(entry_pass[..pre_entry].iter().all(|&s| s == 0.0));
    assert_eq!(entry_pass[pre_entry..], parent_audio[..8_160]);
    assert_eq!(wrapped_pass[..2_400], parent_audio[8_160..10_560]);
    assert_eq!(wrapped_pass[2_400..], parent_audio[960..8_160]);
}

#[test]
fn an_unknown_clip_pass_scope_refuses_the_batch() {
    for wire in ["entry", "afterWrap", ""] {
        let refusal = parse_batch(clip_with_pass_scope(Some(wire)))
            .err()
            .unwrap_or_else(|| panic!("passScope {wire:?} must refuse"));
        assert!(
            refusal.to_string().contains("unknown variant"),
            "passScope {wire:?}: {refusal}"
        );
    }
}

/// A clip whose start and length each round *down* by 0.4 of a frame, so
/// the end stated as one quantity of seconds rounds one frame past the end
/// this mapper reconstructs from the two: 0.0113 s and 0.9113 s land on
/// frames 542 and 43_742 at 48 kHz, while their sum lands on 44_285 rather
/// than 44_284.
fn clip_with_fade_out_at(begins_at: f64) -> GraphBatchPayload {
    batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "schedule-clip", "playback": {
            "trackId": "t1", "source": { "sourceId": "source-a" },
            "startTime": 0.0113, "sourceOffsetSeconds": 0, "durationSeconds": 0.9113,
            "playbackRate": 1, "gain": 1,
            "fade": { "fadeOut": { "beginsAt": begins_at }, "microFadeSeconds": 0 } } }
    ]))
}

#[test]
fn a_fade_out_on_the_clips_own_end_survives_the_rounding_split() {
    let mapped = map_unbound_batch(
        &clip_with_fade_out_at(0.9226),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a fade-out pinned to the clip's own end must map");

    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddClip(_, clip) if clip.playback().fade.fade_out_frames == Some(0)
    )));
}

#[test]
fn a_fade_out_two_frames_past_the_clip_end_still_refuses() {
    // 44_286 frames — one frame farther than any rounding split can reach.
    let refusal = map_unbound_batch(
        &clip_with_fade_out_at(44_286.0 / 48_000.0),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a fade-out genuinely past the clip must refuse");

    assert!(refusal.contains("fadeOut begins after the clip ends"));
}

#[test]
fn clear_midi_maps_a_half_open_window_and_an_open_end() {
    let samples = TimelineSamplePool::default();
    let clear = |from: Value, to: Value| -> GraphBatchPayload {
        midi_batch(json!([{
            "kind": "clear-midi",
            "trackId": "t1",
            "deviceId": "d1",
            "fromTime": from,
            "toTime": to,
        }]))
    };

    let mut registry = registry_with_hosted_device("t1", "d1");
    let mapped = map_unbound_batch(
        &clear(json!(1.0), json!(2.0)),
        &mut registry,
        &samples,
        48_000.0,
    )
    .expect("a bounded window maps");
    let GraphCommand::ClearMidiNotes {
        plugin_id,
        from_frame,
        to_frame,
    } = &mapped.ops[0]
    else {
        panic!("clear-midi must map onto ClearMidiNotes");
    };
    assert_eq!(*plugin_id, MIDI_DEVICE_EFFECT_ID);
    assert_eq!((*from_frame, *to_frame), (48_000, 96_000));

    let mut registry = registry_with_hosted_device("t1", "d1");
    let mapped = map_unbound_batch(
        &clear(json!(1.0), Value::Null),
        &mut registry,
        &samples,
        48_000.0,
    )
    .expect("an absent end maps");
    let GraphCommand::ClearMidiNotes { to_frame, .. } = &mapped.ops[0] else {
        panic!("clear-midi must map onto ClearMidiNotes");
    };
    assert_eq!(*to_frame, u64::MAX, "an absent end is the end of the store");

    // A stated `null` and an omitted key are one meaning: serde reads a
    // missing `Option` field as `None` on its own, so both spellings reach
    // the same arm. What this case pins is the wire's acceptance of the
    // shorter one — a producer that never writes the field at all is the
    // ordinary way to say "to the end of the store", and a later
    // tightening that made the field required would break it here rather
    // than against a producer.
    let mut registry = registry_with_hosted_device("t1", "d1");
    let mapped = map_unbound_batch(
        &midi_batch(json!([{
            "kind": "clear-midi",
            "trackId": "t1",
            "deviceId": "d1",
            "fromTime": 1.0,
        }])),
        &mut registry,
        &samples,
        48_000.0,
    )
    .expect("a command that omits the end maps");
    let GraphCommand::ClearMidiNotes { to_frame, .. } = &mapped.ops[0] else {
        panic!("clear-midi must map onto ClearMidiNotes");
    };
    assert_eq!(
        *to_frame,
        u64::MAX,
        "an omitted end is the end of the store, exactly as a null one is"
    );

    let mut registry = registry_with_hosted_device("t1", "d1");
    let refusal = map_unbound_batch(
        &clear(json!(2.0), json!(1.0)),
        &mut registry,
        &samples,
        48_000.0,
    )
    .expect_err("a window that ends before it starts is refused");
    assert!(
        refusal.contains("clear-midi: window 96000..48000 ends before it starts"),
        "refusal must name the window: {refusal}"
    );
}
