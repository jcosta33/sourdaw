use crate::commands::graph::device::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    admit_and_send, attached, batch, hosted_plugin_strip, map_bound_batch, map_unbound_batch,
    replacing_batch, sample_pool, seek_count, send_mapped, strip_state, strip_with_device,
    RunningHostedEffect,
};
use crate::commands::levain::LevainBankStore;
use crate::commands::offline_plugins::InFlightRender;
use crate::state::{TimelineSample, TimelineSamplePool};
use daw_engine::midi::note_store::MidiNoteStore;
use daw_engine::offline::OfflineRenderer;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::TimelineRtDiagnosticsSnapshot;
use serde_json::json;
use serde_json::Value;

#[test]
fn an_initially_muted_dry_bus_is_silent_from_the_first_offline_frame() {
    const FRAMES: usize = 4_096;
    const RATE: f32 = 48_000.0;
    const SOURCE: [f32; 2] = [0.5, -0.25];
    const SEND_LEVEL: f32 = 0.501_187_2;

    let mut samples = TimelineSamplePool::default();
    samples.insert(
        "source-a".to_string(),
        TimelineSample {
            left: vec![SOURCE[0]; FRAMES].into(),
            right: vec![SOURCE[1]; FRAMES].into(),
            sample_rate: RATE,
        },
    );
    let render = |dry_muted: bool, send_level: f32| {
        render_offline_batch(
            &batch(json!([
                {
                    "kind": "create-track-strip", "trackId": "source", "name": "Source",
                    "state": strip_state(1.0), "devices": [], "honorMuted": true,
                    "contributesAudio": true
                },
                {
                    "kind": "create-bus-strip", "busId": "witness", "name": "Witness Bus",
                    "state": strip_state(0.5), "devices": [], "honorMuted": true,
                    "contributesAudio": true
                },
                {
                    "kind": "create-bus-strip", "busId": "dry", "name": "Dry Sink",
                    "state": { "gain": 1.0, "pan": 0, "muted": dry_muted,
                               "soloGated": false, "vcaMultiplier": 1 },
                    "devices": [], "honorMuted": true, "contributesAudio": !dry_muted
                },
                {
                    "kind": "create-bus-strip", "busId": "return", "name": "Witness Return",
                    "state": strip_state(1.0), "devices": [], "honorMuted": true,
                    "contributesAudio": true
                },
                { "kind": "set-track-output", "trackId": "source",
                  "target": { "kind": "bus", "busId": "witness" } },
                { "kind": "set-track-output", "trackId": "witness",
                  "target": { "kind": "bus", "busId": "dry" } },
                { "kind": "add-send", "trackId": "witness", "busId": "return",
                  "tap": "post-fader", "level": send_level },
                { "kind": "schedule-clip",
                  "playback": {
                      "trackId": "source", "source": { "sourceId": "source-a" },
                      "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                      "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                  } }
            ])),
            &samples,
            &mut LevainBankStore::default(),
            FRAMES,
            RATE,
        )
        .unwrap()
    };

    let dry = render(false, 0.0);
    let dry_frame = SOURCE.map(|sample| sample * 0.5);
    assert_eq!(dry, dry_frame.repeat(FRAMES), "dry-only positive control");

    let zero = render(true, 0.0);
    let (zero_frames, remainder) = zero.as_chunks::<2>();
    assert!(remainder.is_empty());
    assert_eq!(zero_frames.len(), FRAMES);
    let has_nonzero_bits = |frame: &[f32; 2]| frame.iter().any(|sample| sample.to_bits() != 0);
    let first_nonzero = zero_frames.iter().position(has_nonzero_bits);
    let settled_silence = zero_frames
        .iter()
        .rposition(has_nonzero_bits)
        .map(|frame| frame + 1);
    assert!(
        first_nonzero.is_none(),
        "zero return leaked from frame {first_nonzero:?} until frame {settled_silence:?} (exclusive); first stereo frame {:?}",
        zero_frames[0]
    );

    let restored = render(true, SEND_LEVEL);
    assert_eq!(
        restored,
        dry_frame.map(|sample| sample * SEND_LEVEL).repeat(FRAMES),
        "restored post-fader return must be the only audible path"
    );
}

#[test]
fn an_initially_muted_strip_distinguishes_replacement_from_rolling_changes() {
    for muted_strip in ["source", "dry"] {
        let saved_state = |strip_id: &str| {
            let mut state = strip_state(1.0);
            state["muted"] = json!(strip_id == muted_strip);
            state
        };
        let topology = |honor_muted: bool| {
            json!([
                { "kind": "create-track-strip", "trackId": "source", "name": "Source",
                  "state": saved_state("source"), "devices": [], "honorMuted": honor_muted,
                  "contributesAudio": true },
                { "kind": "create-bus-strip", "busId": "dry", "name": "Dry Sink",
                  "state": saved_state("dry"), "devices": [], "honorMuted": honor_muted,
                  "contributesAudio": true },
                { "kind": "set-track-output", "trackId": "source",
                  "target": { "kind": "bus", "busId": "dry" } },
                { "kind": "schedule-clip", "playback": {
                    "trackId": "source", "source": { "sourceId": "source-a" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                } },
                { "kind": "set-transport", "playing": true, "positionSeconds": 0,
                  "locate": false }
            ])
        };
        let mute_write = |level: f64| {
            json!([{ "kind": "write-parameter",
                     "target": { "kind": "track-mute-gate", "trackId": muted_strip },
                     "write": { "shape": "step", "time": 0, "value": level } }])
        };

        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 128);
        admit_and_send(&mut registry, &mut renderer, topology(false), &samples).unwrap();
        assert_eq!(
            renderer.render(2),
            (vec![0.5; 2], vec![0.5; 2]),
            "{muted_strip}: ignoring saved mute leaves the source audible from frame zero"
        );

        admit_and_send(&mut registry, &mut renderer, mute_write(0.0), &samples).unwrap();
        let (closing, closing_right) = renderer.render(2);
        assert_eq!(closing, closing_right);
        assert_eq!(
            closing[0], 0.5,
            "{muted_strip}: the mute edge holds its level"
        );
        assert!(closing[1] > 0.0 && closing[1] < closing[0]);

        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([{ "kind": "create-bus-strip", "busId": "idle", "name": "Idle",
                     "state": strip_state(1.0), "devices": [], "honorMuted": true,
                     "contributesAudio": false }]),
            &samples,
        )
        .unwrap();
        let (preserved, preserved_right) = renderer.render(2);
        assert_eq!(preserved, preserved_right);
        assert!(
            preserved[0] < closing[1] && preserved[1] < preserved[0] && preserved[1] > 0.0,
            "{muted_strip}: adding another strip preserves the in-flight mute"
        );

        admit_and_send(&mut registry, &mut renderer, mute_write(1.0), &samples).unwrap();
        let (reopening, reopening_right) = renderer.render(2);
        assert_eq!(reopening, reopening_right);
        assert!(
            reopening[0] > 0.0
                && reopening[0] < preserved[1]
                && reopening[1] > reopening[0]
                && reopening[1] < 0.5,
            "{muted_strip}: reopening reverses from the current level"
        );
        renderer.render(4_096);
        assert_eq!(renderer.render(2), (vec![0.5; 2], vec![0.5; 2]));

        let replacement = map_unbound_batch(
            &replacing_batch(topology(true)),
            &mut registry,
            &samples,
            48_000.0,
        )
        .unwrap();
        send_mapped(&mut renderer, replacement.ops);
        let (replaced, replaced_right) = renderer.render(2);
        assert!(
            replaced.iter().chain(&replaced_right).all(|sample| sample.to_bits() == 0),
            "{muted_strip}: the new strip starts at exact silence, got {replaced:?} / {replaced_right:?}"
        );

        admit_and_send(&mut registry, &mut renderer, mute_write(1.0), &samples).unwrap();
        let (released, released_right) = renderer.render(2);
        assert_eq!(released, released_right);
        assert_eq!(released[0].to_bits(), 0);
        assert!(
            released[1] > 0.0 && released[1] < 0.5,
            "{muted_strip}: the replacement is sounding when its initial mute glides open"
        );
        assert_eq!(
            renderer.timeline_diagnostics(),
            TimelineRtDiagnosticsSnapshot::default()
        );
    }
}

#[test]
fn an_initially_solo_gated_hosted_track_is_silent_while_native_play_parks() {
    const RATE: f32 = 48_000.0;
    const FRAMES: usize = 8;
    const HOSTED_ID: usize = 1_007;

    let render = |solo_gated: bool| {
        let mut renderer = OfflineRenderer::new(RATE, 128);
        renderer
            .push(GraphCommand::AddHostedPlugin(
                HOSTED_ID,
                Box::new(RunningHostedEffect::default()),
                MidiNoteStore::new(),
            ))
            .unwrap();
        let mut setup = hosted_plugin_strip(true, false);
        setup[0]["state"] = strip_state(1.0);
        setup[0]["state"]["soloGated"] = json!(solo_gated);
        let commands = setup.as_array_mut().unwrap();
        commands.splice(
            0..0,
            [
                json!({ "kind": "set-monitor-shadow", "shadowed": false }),
                json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 }),
                json!({ "kind": "set-master-gain", "gain": 1.0 }),
            ],
        );
        commands.extend([
            json!({ "kind": "create-track-strip", "trackId": "master", "name": "Master",
                    "state": strip_state(1.0), "devices": [], "honorMuted": true,
                    "contributesAudio": false }),
            json!({ "kind": "set-track-output", "trackId": "lead",
                    "target": { "kind": "track", "trackId": "master" } }),
            json!({ "kind": "set-track-output", "trackId": "master",
                    "target": { "kind": "master" } }),
        ]);
        let mapped = map_bound_batch(
            &replacing_batch(setup),
            &mut GraphRegistry::default(),
            &TimelineSamplePool::default(),
            RATE,
            &attached("inst-1", HOSTED_ID),
        )
        .expect("the parked Play topology must map with the attached device");
        send_mapped(&mut renderer, mapped.ops);

        let pcm = renderer.render(FRAMES);
        let position = renderer.transport_position();
        assert!(!position.playing, "the first callback must stay parked");
        assert_eq!(position.playhead_frame, 0);
        assert_eq!(
            renderer.timeline_diagnostics(),
            TimelineRtDiagnosticsSnapshot::default()
        );
        pcm
    };

    let (open_left, open_right) = render(false);
    let (gated_left, gated_right) = render(true);
    for frame in 0..FRAMES {
        let phase = frame as f32;
        assert_eq!(
            (open_left[frame], open_right[frame]),
            ((phase + 17.0) / 8192.0, -(phase * 3.0 + 7.0) / 8192.0),
            "the attached device must sound without a clip at frame {frame}"
        );
    }
    for frame in 0..FRAMES {
        assert_eq!(
            (gated_left[frame], gated_right[frame]),
            (0.0, 0.0),
            "the initially gated track must be silent in its first parked callback at frame {frame}"
        );
    }
}

fn solo_return_commands(send_level: f32, solo_gated: bool) -> Value {
    let mut commands = strip_with_device("gain", "builtin-gain", json!({}));
    let return_state = json!({
        "gain": 1, "pan": 50, "muted": false, "soloGated": solo_gated, "vcaMultiplier": 1
    });
    commands.as_array_mut().unwrap().extend([
        json!({ "kind": "create-track-strip", "trackId": "master", "name": "Master",
            "state": strip_state(1.0), "devices": [], "honorMuted": true,
            "contributesAudio": false }),
        json!({ "kind": "create-bus-strip", "busId": "return", "name": "Return",
            "state": return_state, "devices": [], "honorMuted": true,
            "contributesAudio": false }),
        json!({ "kind": "set-track-output", "trackId": "t1",
            "target": { "kind": "track", "trackId": "master" } }),
        json!({ "kind": "set-track-output", "trackId": "return",
            "target": { "kind": "track", "trackId": "master" } }),
        json!({ "kind": "set-track-output", "trackId": "master",
            "target": { "kind": "master" } }),
        json!({ "kind": "add-send", "trackId": "t1", "busId": "return",
            "tap": "post-fader", "level": send_level }),
        json!({ "kind": "schedule-clip", "playback": {
            "trackId": "t1", "source": { "sourceId": "source-a" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.2,
            "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
        } }),
    ]);
    commands
}

#[test]
fn a_rolling_return_preserves_its_gate_until_its_strip_is_recreated() {
    const RATE: f32 = 48_000.0;
    const SETTLE: usize = 4_096;
    const DRY: (f32, f32) = (0.5, 0.5);
    const OPEN: (f32, f32) = (0.5, 1.0);

    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(RATE, 128);
    let rebuild = |registry: &mut GraphRegistry, renderer: &mut OfflineRenderer, solo_gated| {
        let mapped = map_unbound_batch(
            &replacing_batch(solo_return_commands(0.5, solo_gated)),
            registry,
            &samples,
            RATE,
        )
        .expect("the replacement return topology must map");
        assert_eq!(
            seek_count(&mapped.ops),
            0,
            "replacing topology never locates"
        );
        send_mapped(renderer, mapped.ops);
        registry.strip("return").unwrap().native_id()
    };
    let sample = |renderer: &mut OfflineRenderer| {
        let (left, right) = renderer.render(1);
        (left[0], right[0])
    };
    let gate_write = |value| {
        json!([{"kind": "write-parameter",
            "target": {"kind": "track-solo-gate", "trackId": "return"},
            "write": {"shape": "step", "time": 0, "value": value}
        }])
    };

    let first_bus = rebuild(&mut registry, &mut renderer, false);
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([{"kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false}]),
        &samples,
    )
    .unwrap();
    assert_eq!(sample(&mut renderer), OPEN);
    admit_and_send(&mut registry, &mut renderer, gate_write(0), &samples).unwrap();
    assert_eq!(sample(&mut renderer), OPEN, "closing holds the old edge");
    let closing = sample(&mut renderer);
    assert_eq!(closing.0, DRY.0);
    assert!(closing.1 > DRY.1 && closing.1 < OPEN.1, "{closing:?}");

    let before_update = renderer.transport_position().playhead_frame;
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([{"kind": "set-master-gain", "gain": 1.0}]),
        &samples,
    )
    .unwrap();
    assert_eq!(registry.strip("return").unwrap().native_id(), first_bus);
    let closing_after_update = sample(&mut renderer);
    // The next frame follows the existing 5 ms decay, including across this fence.
    let expected = DRY.1 + (closing.1 - DRY.1) * (-1.0 / (RATE * 0.005)).exp();
    assert_eq!(closing_after_update.0, DRY.0);
    assert!((closing_after_update.1 - expected).abs() < 1e-6);
    assert_eq!(
        renderer.transport_position().playhead_frame,
        before_update + 1
    );
    renderer.render(SETTLE);
    assert_eq!(
        sample(&mut renderer),
        DRY,
        "the closed return settles exactly"
    );

    let before_rebuild = renderer.transport_position().playhead_frame;
    let reopened_bus = rebuild(&mut registry, &mut renderer, false);
    assert_ne!(reopened_bus, first_bus);
    assert_eq!(
        sample(&mut renderer),
        OPEN,
        "a recreated open return sounds immediately"
    );
    let closed_bus = rebuild(&mut registry, &mut renderer, true);
    assert_ne!(closed_bus, reopened_bus);
    let recreated_closed = sample(&mut renderer);
    let position = renderer.transport_position();
    assert!(position.playing);
    assert_eq!(position.playhead_frame, before_rebuild + 2);
    assert_eq!(
        recreated_closed, DRY,
        "the recreated closed return must be dry on its first frame"
    );

    admit_and_send(&mut registry, &mut renderer, gate_write(1), &samples).unwrap();
    assert_eq!(sample(&mut renderer), DRY, "reopening holds the old edge");
    let opening = sample(&mut renderer);
    assert_eq!(opening.0, DRY.0);
    assert!(opening.1 > DRY.1 && opening.1 < OPEN.1, "{opening:?}");
    renderer.render(SETTLE);
    assert_eq!(
        sample(&mut renderer),
        OPEN,
        "the reopened return settles exactly"
    );
    assert_eq!(
        renderer.timeline_diagnostics(),
        TimelineRtDiagnosticsSnapshot::default()
    );
}

#[test]
fn an_initially_solo_gated_return_is_silent_from_engine_frame_zero() {
    use daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    use daw_engine::timeline::SendTap;

    const RATE: f32 = 48_000.0;
    const FRAMES: usize = 16 * OFFLINE_BLOCK_FRAMES;
    let samples = sample_pool();

    let render = |name: &str, send_level: f32, solo_gated: bool| {
        let ops = map_offline_batch(
            &batch(solo_return_commands(send_level, solo_gated)),
            &samples,
            &mut LevainBankStore::default(),
            RATE,
            &mut HostedInstances::default(),
        )
        .unwrap_or_else(|refusal| panic!("{name} must map offline: {refusal}"));
        let bus = ops
            .iter()
            .find_map(|op| match op {
                GraphCommand::AddBus(bus) => Some(bus),
                _ => None,
            })
            .expect("the return must be created");
        let mapped_gate = ops
            .iter()
            .rev()
            .find_map(|op| match op {
                GraphCommand::SetBusSoloGate(id, gated) if *id == bus.id() => Some(*gated),
                _ => None,
            })
            .unwrap_or_else(|| bus.is_solo_gated());
        assert_eq!(
            mapped_gate, solo_gated,
            "{name} must map the requested solo gate"
        );
        assert!(
            ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddSend { bus_id, tap: SendTap::PostFader, level, .. }
                    if *bus_id == bus.id() && *level == send_level
            )),
            "{name} must map the matched post-fader send"
        );

        let (left, right) = render_offline_ops(
            ops,
            FRAMES,
            OfflineRenderHead::EngineFrameZero,
            RATE,
            None,
            None,
            &InFlightRender::uncancellable(),
        )
        .unwrap_or_else(|refusal| panic!("{name} must render offline: {refusal}"));
        assert_eq!((left.len(), right.len()), (FRAMES, FRAMES), "{name}");
        (left, right)
    };

    let (dry_left, dry_right) = render("dry control", 0.0, true);
    let (gated_left, gated_right) = render("gated return", 0.5, true);
    let (safe_left, safe_right) = render("Solo Safe return", 0.5, false);

    for frame in 0..FRAMES {
        let dry = (dry_left[frame], dry_right[frame]);
        let solo_safe = (safe_left[frame], safe_right[frame]);
        assert_eq!(dry, (0.5, 0.5), "dry must sound at frame {frame}");
        // At hard right, the panner sums both send channels on the right.
        // Its f32 cosine retains rounding error on the left at pi/2.
        assert!(
            (solo_safe.0 - dry.0).abs() <= f32::EPSILON && solo_safe.1 == 1.0,
            "Solo Safe return must add 0.5 on the right at frame {frame}: {solo_safe:?}"
        );
    }
    for frame in 0..FRAMES {
        let dry = (dry_left[frame], dry_right[frame]);
        let gated = (gated_left[frame], gated_right[frame]);
        // A fully closed return adds exact zero to the unchanged dry path.
        assert_eq!(
            gated, dry,
            "solo-gated return must match dry at frame {frame}"
        );
    }
}

#[test]
fn offline_render_applies_set_pan_law_and_track_bypass() {
    const FRAMES: usize = 64;
    const RATE: f32 = 48_000.0;

    let mut samples = TimelineSamplePool::default();
    samples.insert(
        "left-only".to_string(),
        TimelineSample {
            left: vec![1.0; FRAMES].into(),
            right: vec![0.0; FRAMES].into(),
            sample_rate: RATE,
        },
    );
    samples.insert(
        "right-only".to_string(),
        TimelineSample {
            left: vec![0.0; FRAMES].into(),
            right: vec![1.0; FRAMES].into(),
            sample_rate: RATE,
        },
    );

    let rendered = render_offline_batch(
        &batch(json!([
            { "kind": "set-pan-law", "panLawDb": -6.0 },
            {
                "kind": "create-track-strip", "trackId": "normal", "name": "Normal",
                "state": strip_state(1.0), "devices": [], "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-track-strip", "trackId": "frozen", "name": "Frozen",
                "state": strip_state(1.0), "devices": [], "honorMuted": true,
                "contributesAudio": true, "bypassPanLaw": true
            },
            {
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "normal", "source": { "sourceId": "left-only" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.01,
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                }
            },
            {
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "frozen", "source": { "sourceId": "right-only" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.01,
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                }
            }
        ])),
        &samples,
        &mut LevainBankStore::default(),
        FRAMES,
        RATE,
    )
    .expect("offline render must admit set-pan-law and bypassPanLaw");

    let expected_normal = 10.0f32.powf(-3.0 / 20.0);
    for (frame_index, frame) in rendered.as_chunks::<2>().0.iter().enumerate() {
        assert!(
            (frame[0] - expected_normal).abs() < 1e-6,
            "frame {frame_index}: normal track should be -3 dB compensated ({expected_normal}), got {}",
            frame[0]
        );
        assert_eq!(
            frame[1], 1.0,
            "frame {frame_index}: bypassed track must stay at unity 1.0"
        );
    }
}

#[test]
fn send_audition_soloing_renders_and_toggles_through_offline_graph() {
    const RATE: f32 = 48_000.0;
    const SETTLE: usize = 4_096;

    let samples = sample_pool();
    let initial_batch = batch(json!([
        {
            "kind": "create-track-strip", "trackId": "t1", "name": "Feeder",
            "state": { "gain": 1.0, "pan": 0, "muted": false, "soloGated": false,
                       "directOutputMuted": true, "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": true
        },
        {
            "kind": "create-bus-strip", "busId": "soloed-return", "name": "Soloed Return",
            "state": strip_state(1.0), "devices": [], "honorMuted": true,
            "contributesAudio": false
        },
        {
            "kind": "create-bus-strip", "busId": "sibling-return", "name": "Sibling Return",
            "state": strip_state(1.0), "devices": [], "honorMuted": true,
            "contributesAudio": false
        },
        {
            "kind": "add-send", "trackId": "t1", "busId": "soloed-return",
            "tap": "post-fader", "level": 0.5, "soloGated": false
        },
        {
            "kind": "add-send", "trackId": "t1", "busId": "sibling-return",
            "tap": "post-fader", "level": 0.25, "soloGated": true
        },
        {
            "kind": "schedule-clip",
            "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.5,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
            }
        }
    ]));

    // Initial render: sample_pool() produces 0.5 stereo, directOutputMuted silences dry,
    // sibling-return is settled soloGated, so only soloed-return (0.5 * 0.5 = 0.25) plays.
    let rendered = render_offline_batch(
        &initial_batch,
        &samples,
        &mut LevainBankStore::default(),
        256,
        RATE,
    )
    .expect("initial send-audition batch must render offline");
    assert!(
        rendered.iter().all(|&sample| sample == 0.25),
        "expected settled wet-only 0.25, got {:?}",
        &rendered[..4]
    );

    // Live toggling via write-parameter glides smoothly and settles.
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(RATE, 128);
    let mapped = map_unbound_batch(&initial_batch, &mut registry, &samples, RATE)
        .expect("initial batch must map");
    send_mapped(&mut renderer, mapped.ops);
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([{ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false }]),
        &samples,
    )
    .unwrap();

    let sample = |renderer: &mut OfflineRenderer| {
        let (left, right) = renderer.render(1);
        (left[0], right[0])
    };
    assert_eq!(sample(&mut renderer), (0.25, 0.25));

    // Reopen direct output and sibling send via write-parameter; both glide up without stepping.
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            {
                "kind": "write-parameter",
                "target": { "kind": "track-direct-output-gate", "trackId": "t1" },
                "write": { "shape": "step", "value": 1, "time": 0 }
            },
            {
                "kind": "write-parameter",
                "target": { "kind": "track-send-solo-gate", "trackId": "t1", "busId": "sibling-return" },
                "write": { "shape": "step", "value": 1, "time": 0 }
            }
        ]),
        &samples,
    )
    .unwrap();
    assert_eq!(
        sample(&mut renderer),
        (0.25, 0.25),
        "reopening gates must hold previous level on the first sample"
    );
    let opening = sample(&mut renderer);
    let full = 0.5 + 0.25 + 0.125;
    assert!(
        opening.0 > 0.25 && opening.0 < full,
        "reopening gates must glide smoothly: {opening:?}"
    );
    renderer.render(SETTLE);
    assert_eq!(
        sample(&mut renderer),
        (full, full),
        "reopened direct output and sibling send must settle at full sum"
    );
}
