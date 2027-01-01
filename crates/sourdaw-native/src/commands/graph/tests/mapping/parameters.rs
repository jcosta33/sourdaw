use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::live::*;
use crate::commands::graph::mapping::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::probe::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    batch, drain_counting_fences, map_unbound_batch, sample_pool, strip_with_device, track_strip,
};
use crate::host::plugin_window::NoWindowHost;
use crate::state::{AppState, TimelineSample};
use daw_engine::scheduler::{GraphCommand, PanLaw};
use daw_engine::timeline::AutomationTarget;
use serde_json::json;
use serde_json::Value;
use std::sync::Arc;

/// The fader ceiling is +6 dB of headroom above unity, not unity itself:
/// a stored gain between 1.0 and the ceiling is real make-up gain and
/// must reach the engine unchanged, exactly like the live/web-offline clamp
/// in `clampFaderGain`. Only a value past the ceiling clamps.
#[test]
fn fader_gain_passes_make_up_gain_through_and_clamps_only_past_the_ceiling() {
    let ceiling = fader_max_gain();
    assert!(
        (ceiling - 1.995_262_3).abs() < 0.000_01,
        "the ceiling should be +6 dB (10^0.3 ≈ 1.9953), got {ceiling}"
    );

    let below_ceiling = fader_gain(1.5, 1.0).expect("1.5 is finite and non-negative");
    assert_eq!(
        below_ceiling, 1.5,
        "a gain above unity but below the ceiling must pass through unchanged"
    );

    let above_ceiling = fader_gain(2.5, 1.0).expect("2.5 is finite and non-negative");
    assert_eq!(
        above_ceiling, ceiling,
        "a gain past the ceiling must clamp to it, not to unity"
    );
}

/// The shadow monitor gate crosses the wire as itself: a session mode the
/// engine reads at the device boundary, carrying no strip and no stamp. It
/// must not be mapped onto the master fader — that is project truth a
/// bounce and a save both read, and a monitor mode is neither.
#[test]
fn the_monitor_shadow_gate_maps_onto_the_engine_command_and_nothing_else() {
    for shadowed in [true, false] {
        let batch = batch(json!([
            { "kind": "set-monitor-shadow", "shadowed": shadowed }
        ]));

        let mut registry = GraphRegistry::default();
        let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
            .expect("the monitor gate should map without a strip");

        assert!(mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetMonitorShadow(value) if *value == shadowed)));
        assert!(!mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AutomateParam {
                target: AutomationTarget::MasterGain,
                ..
            }
        )));
    }
}

/// The master fader crosses as a target and the coefficient to approach it
/// by, with no frame anywhere in it. It names no strip, so it observes
/// none, and it charges no automation slot, because it queues no write.
#[test]
fn set_master_gain_maps_onto_a_smoother_target_that_charges_no_queue() {
    let batch = batch(json!([
        { "kind": "set-master-gain", "gain": 0.5 }
    ]));

    let mut registry = GraphRegistry::default();
    let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
        .expect("the master fader should map without a strip");

    // What the coefficient means: over one time constant — 480 frames at
    // 48 kHz — the approach leaves `1/e` of the distance, which is the
    // definition `setTargetAtTime(value, now, 0.01)` answers to.
    let master_writes = mapped
        .ops
        .iter()
        .filter(|op| {
            matches!(
                op,
                GraphCommand::SetMasterGain { value, smoothing }
                    if *value == 0.5
                        && ((1.0 - smoothing).powi(480) - 1.0 / std::f32::consts::E).abs()
                            < 1e-4
            )
        })
        .count();
    assert_eq!(
        master_writes, 1,
        "one aim at the requested level, on the Web Audio fader's own law"
    );
    assert_eq!(mapped.ops.len(), 1, "the command carries nothing else");
    assert!(mapped.reports.is_empty(), "no strip was addressed");
    assert!(
        registry.automation_pending().is_empty(),
        "a target the engine approaches occupies no parameter queue to charge"
    );
}

/// The approach is stated per sample, so its coefficient has to be derived
/// from the rate the session actually runs at: one rate's coefficient at
/// another rate is a different time constant, and the two carriers would
/// stop agreeing.
#[test]
fn set_master_gain_scales_its_smoothing_with_the_sample_rate() {
    let batch = batch(json!([
        { "kind": "set-master-gain", "gain": 0.5 }
    ]));

    let mut registry = GraphRegistry::default();
    let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 96_000.0)
        .expect("the master fader should map at any rate");

    // The same 10 ms, which is 960 frames at this rate rather than 480.
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::SetMasterGain { smoothing, .. }
            if ((1.0 - smoothing).powi(960) - 1.0 / std::f32::consts::E).abs() < 1e-4
    )));
}

/// The master fader has the same +6 dB of headroom a strip fader has, and
/// the same hard floor. A stored value past the ceiling clamps to it
/// rather than reaching the engine as raw make-up gain.
#[test]
fn set_master_gain_clamps_at_the_fader_ceiling() {
    let batch = batch(json!([
        { "kind": "set-master-gain", "gain": 3.0 }
    ]));

    let mut registry = GraphRegistry::default();
    let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
        .expect("a gain past the ceiling clamps rather than refusing");

    let ceiling = fader_max_gain();
    assert!(mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetMasterGain { value, .. } if *value == ceiling)));
}

/// A negative amplitude is a phase inversion, never a level, so it refuses
/// the batch by name instead of reaching the engine as a fader position.
/// Zero is a level — the fader pulled all the way down — and must apply.
#[test]
fn set_master_gain_refuses_a_negative_gain_and_applies_a_zero_one() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fader_parity.json"
    ))
    .unwrap();
    let negative = batch(json!([
        { "kind": "set-master-gain", "gain": fixture["illegal"] }
    ]));
    let mut registry = GraphRegistry::default();
    let refused = map_unbound_batch(&negative, &mut registry, &sample_pool(), 48_000.0)
        .expect_err("a negative gain must refuse");
    assert_eq!(refused, "commands[0]: set-master-gain: gain is negative");

    let silent = batch(json!([
        { "kind": "set-master-gain", "gain": 0.0 }
    ]));
    let mut registry = GraphRegistry::default();
    let mapped = map_unbound_batch(&silent, &mut registry, &sample_pool(), 48_000.0)
        .expect("a fader pulled to silence is a level, not a refusal");
    assert!(mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetMasterGain { value, .. } if *value == 0.0)));
}

fn transport_maps_json(start_seconds: f64, end_seconds: f64, enabled: bool) -> Value {
    json!({
        "kind": "set-transport-maps",
        "maps": {
            "tempo": [{ "startSeconds": 0.0, "beatsPerMinute": 120.0 }],
            "timeSignature": [{ "startSeconds": 0.0, "numerator": 4, "denominator": 4 }],
            "loopRegion": {
                "enabled": enabled,
                "startSeconds": start_seconds,
                "endSeconds": end_seconds
            }
        }
    })
}

#[test]
fn prepared_loop_graph_receipt_reports_exact_inert_and_legacy_projections() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let (engine, mut command_rx, _adoption) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    let mut exact = transport_maps_json(0.0, 4.0, true);
    exact["maps"]["loopRegion"]["authoredBounds"] = json!({"startBeat":0,"endBeat":8});
    let applied = block_on_test(apply_graph_commands(
        json!({"schemaVersion":1,"commands":[exact]}),
        &state,
        &crumbs,
    ))
    .unwrap();
    assert_eq!(applied["application"], "applied");
    assert_eq!(applied["authoredLoopFramesMatch"], true);
    let fence = applied["admittedBatch"].as_u64().unwrap();
    let _ = drain_counting_fences(&mut command_rx);

    let mut inert = transport_maps_json(0.0, 4.0, false);
    inert["maps"]["loopRegion"]["authoredBounds"] = json!({"startBeat":0,"endBeat":8});
    let inactive = block_on_test(apply_graph_commands(
        json!({"schemaVersion":1,"commands":[inert]}),
        &state,
        &crumbs,
    ))
    .unwrap();
    assert_eq!(inactive["application"], "applied");
    assert_eq!(inactive["authoredLoopFramesMatch"], false);
    assert_eq!(inactive["admittedBatch"].as_u64(), Some(fence + 1));
    let _ = drain_counting_fences(&mut command_rx);

    let legacy = block_on_test(apply_graph_commands(
        json!({"schemaVersion":1,"commands":[transport_maps_json(0.0, 4.0, true)]}),
        &state,
        &crumbs,
    ))
    .unwrap();
    assert_eq!(legacy["application"], "applied");
    assert!(legacy.get("authoredLoopFramesMatch").is_none());
}

#[test]
fn set_transport_maps_shares_one_fence_with_clip_and_midi_replacement() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let (engine, mut command_rx, _adoption) =
        daw_engine::engine_handle_for_command_capture(128).unwrap();
    *state.engine.lock().unwrap() = Some(engine);

    let samples: Arc<[f32]> = Arc::from(vec![0.25_f32; 48_000]);
    state.timeline_samples.lock().unwrap().insert(
        "source-a".to_string(),
        TimelineSample {
            left: Arc::clone(&samples),
            right: samples,
            sample_rate: 48_000.0,
        },
    );
    let mut setup_commands = strip_with_device("d-ferm", "fermenter", json!({}))
        .as_array()
        .unwrap()
        .clone();
    setup_commands.push(json!({
        "kind": "schedule-clip",
        "playback": {
            "trackId": "t1",
            "source": { "sourceId": "source-a" },
            "startTime": 0.0,
            "sourceOffsetSeconds": 0.0,
            "durationSeconds": 0.5,
            "playbackRate": 1.0,
            "gain": 1.0,
            "fade": { "microFadeSeconds": 0.0 }
        }
    }));
    let setup = block_on_test(apply_graph_commands(
        json!({
            "schemaVersion": 1,
            "commands": setup_commands
        }),
        &state,
        &crumbs,
    ))
    .expect("setup batch resolves");
    assert_eq!(setup["application"], "applied", "setup refused: {setup}");
    let setup_admitted = setup["admittedBatch"]
        .as_u64()
        .expect("setup batch reports admittedBatch");
    let _ = drain_counting_fences(&mut command_rx);

    let batch = json!({
        "schemaVersion": 1,
        "commands": [
            transport_maps_json(1.0, 3.0, true),
            { "kind": "clear-clips", "trackId": "t1" },
            {
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "t1",
                    "source": { "sourceId": "source-a" },
                    "startTime": 1.0,
                    "sourceOffsetSeconds": 0.0,
                    "durationSeconds": 0.5,
                    "playbackRate": 1.0,
                    "gain": 1.0,
                    "fade": { "microFadeSeconds": 0.0 }
                }
            },
            {
                "kind": "clear-midi",
                "trackId": "t1",
                "deviceId": "d-ferm",
                "fromTime": 0.0,
                "toTime": null
            },
            {
                "kind": "schedule-midi",
                "trackId": "t1",
                "deviceId": "d-ferm",
                "probabilitySeed": 1,
                "notes": [
                    { "time": 1.0, "note": 60, "velocity": 100, "channel": 0, "isNoteOn": true },
                    { "time": 1.5, "note": 60, "velocity": 0, "channel": 0, "isNoteOn": false }
                ]
            }
        ]
    });

    let applied = block_on_test(apply_graph_commands(batch, &state, &crumbs))
        .expect("combined loop batch resolves");
    assert_eq!(
        applied["application"], "applied",
        "combined refused: {applied}"
    );
    assert_eq!(applied["loopEnabled"], json!(true));
    assert!(applied.get("authoredLoopFramesMatch").is_none());
    assert_eq!(applied["admittedBatch"].as_u64(), Some(setup_admitted + 1));

    let mut drained = Vec::new();
    while let Ok(command) = command_rx.pop() {
        drained.push(command);
    }
    let fences = drained
        .iter()
        .filter(|command| matches!(command, GraphCommand::BeginBatch { .. }))
        .count();
    assert_eq!(fences, 1, "expected exactly one BeginBatch fence");

    let maps_at = drained
        .iter()
        .position(|command| matches!(command, GraphCommand::SetTransportMaps(_)))
        .expect("SetTransportMaps missing from fence");
    let loop_at = drained
        .iter()
        .position(|command| matches!(command, GraphCommand::SetLoopRegion(_)))
        .expect("SetLoopRegion missing from fence");
    let remove_clip_at = drained
        .iter()
        .position(|command| matches!(command, GraphCommand::RemoveClip(_, _)))
        .expect("RemoveClip missing from fence");
    let clip_at = drained
        .iter()
        .position(|command| matches!(command, GraphCommand::AddClip(_, _)))
        .expect("AddClip missing from fence");
    let clear_midi_at = drained
        .iter()
        .position(|command| matches!(command, GraphCommand::ClearMidiNotes { .. }))
        .expect("ClearMidiNotes missing from fence");
    let schedule_midi_at = drained
        .iter()
        .position(|command| matches!(command, GraphCommand::ScheduleMidiNotes { .. }))
        .expect("ScheduleMidiNotes missing from fence");

    assert!(
        maps_at < loop_at,
        "SetTransportMaps must precede SetLoopRegion"
    );
    assert!(
        loop_at < remove_clip_at,
        "SetLoopRegion must precede RemoveClip"
    );
    assert!(remove_clip_at < clip_at, "RemoveClip must precede AddClip");
    assert!(
        loop_at < clear_midi_at,
        "SetLoopRegion must precede ClearMidiNotes"
    );
    assert!(
        clear_midi_at < schedule_midi_at,
        "ClearMidiNotes must precede ScheduleMidiNotes"
    );

    let too_short_loop = block_on_test(apply_graph_commands(
        json!({
            "schemaVersion": 1,
            "commands": [transport_maps_json(1.0, 1.0 + 511.0 / 48_000.0, true)]
        }),
        &state,
        &crumbs,
    ))
    .expect("511-frame loop batch resolves");
    assert_eq!(
        too_short_loop["application"], "applied",
        "511-frame loop refused: {too_short_loop}"
    );
    assert_eq!(too_short_loop["loopEnabled"], json!(false));
    let _ = drain_counting_fences(&mut command_rx);

    let min_loop = block_on_test(apply_graph_commands(
        json!({
            "schemaVersion": 1,
            "commands": [transport_maps_json(1.0, 1.0 + 512.0 / 48_000.0, true)]
        }),
        &state,
        &crumbs,
    ))
    .expect("512-frame loop batch resolves");
    assert_eq!(
        min_loop["application"], "applied",
        "512-frame loop refused: {min_loop}"
    );
    assert_eq!(min_loop["loopEnabled"], json!(true));
    let _ = drain_counting_fences(&mut command_rx);

    let batches_before_invalid = state.graph.lock().unwrap().batches_sent();
    let invalid = block_on_test(apply_graph_commands(
        json!({
            "schemaVersion": 1,
            "commands": [
                {
                    "kind": "set-transport-maps",
                    "maps": {
                        "tempo": [{ "startSeconds": 0.0, "beatsPerMinute": 0.0 }],
                        "timeSignature": [{ "startSeconds": 0.0, "numerator": 4, "denominator": 4 }],
                        "loopRegion": { "enabled": true, "startSeconds": 1.0, "endSeconds": 3.0 }
                    }
                },
                { "kind": "clear-clips", "trackId": "t1" }
            ]
        }),
        &state,
        &crumbs,
    ))
    .expect("invalid combined batch resolves to rejection");
    assert_eq!(invalid["acceptance"], "rejected");
    assert_eq!(invalid["application"], "not-applied");
    assert_eq!(drain_counting_fences(&mut command_rx), 0);
    assert_eq!(
        state.graph.lock().unwrap().batches_sent(),
        batches_before_invalid
    );
}

#[test]
fn set_transport_maps_is_refused_on_offline_paths() {
    let state = AppState::default();
    let batch_json = json!({
        "schemaVersion": 1,
        "commands": [transport_maps_json(1.0, 3.0, true)]
    });

    let mapped = block_on_test(map_graph_batch(
        json!([]),
        batch_json.clone(),
        48_000.0,
        None,
        &state,
    ))
    .expect("map_graph_batch resolves to rejection payload");
    assert_eq!(mapped["acceptance"], "rejected");
    assert_eq!(mapped["application"], "not-applied");
    assert_eq!(
        mapped["reason"],
        json!(TRANSPORT_MAPS_LIVE_ONLY),
        "expected live-only refusal reason, got: {mapped}"
    );

    let mapped_prior = block_on_test(map_graph_batch(
        json!([transport_maps_json(1.0, 3.0, true)]),
        json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
        48_000.0,
        None,
        &state,
    ))
    .expect("map_graph_batch refuses set-transport-maps in prior_commands");
    assert_eq!(mapped_prior["acceptance"], "rejected");
    assert_eq!(mapped_prior["application"], "not-applied");
    assert_eq!(mapped_prior["reason"], json!(TRANSPORT_MAPS_LIVE_ONLY));

    let rendered = block_on_test(render_graph_offline(
        batch_json,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ));
    let err = rendered.expect_err("offline render must refuse set-transport-maps");
    assert_eq!(err, TRANSPORT_MAPS_LIVE_ONLY);
}

#[test]
fn set_pan_law_maps_supported_values_with_optional_smoothing_and_charges_no_queue() {
    for (db, expected_law) in [
        (0.0, PanLaw::ZeroDb),
        (-3.0, PanLaw::Minus3Db),
        (-4.5, PanLaw::Minus4Point5Db),
        (-6.0, PanLaw::Minus6Db),
    ] {
        for (smoothed_field, expected_smoothing) in
            [(None, None), (Some(false), None), (Some(true), Some(0.005))]
        {
            let mut command = json!({ "kind": "set-pan-law", "panLawDb": db });
            if let Some(smoothed) = smoothed_field {
                command["smoothed"] = json!(smoothed);
            }
            let mut registry = GraphRegistry::default();
            let mapped = map_unbound_batch(
                &batch(json!([command])),
                &mut registry,
                &sample_pool(),
                48_000.0,
            )
            .expect("supported pan law should map");
            assert_eq!(mapped.ops.len(), 1);
            assert!(
                matches!(
                    mapped.ops[0],
                    GraphCommand::SetPanLaw { pan_law, smoothing }
                        if pan_law == expected_law && smoothing == expected_smoothing
                ),
                "unexpected mapped op for db={db}, smoothed={smoothed_field:?}"
            );
            assert!(mapped.reports.is_empty());
            assert!(registry.automation_pending().is_empty());
        }
    }
}

#[test]
fn set_pan_law_refuses_unsupported_or_non_finite_values() {
    for bad_db in [-2.0, -1.5, 3.0] {
        let mut registry = GraphRegistry::default();
        let err = map_unbound_batch(
            &batch(json!([{ "kind": "set-pan-law", "panLawDb": bad_db }])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("unsupported pan law must refuse");
        assert!(
            err.contains("set-pan-law:"),
            "expected set-pan-law refusal for {bad_db}, got: {err}"
        );
    }

    for non_finite in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let payload = crate::commands::graph::wire::GraphBatchPayload {
            schema_version: 1,
            timeline_lease: None,
            correlation: None,
            replace_topology: false,
            commands: vec![
                crate::commands::graph::wire::GraphCommandPayload::SetPanLaw {
                    pan_law_db: non_finite,
                    smoothed: true,
                },
            ],
        };
        let mut registry = GraphRegistry::default();
        let err = map_unbound_batch(&payload, &mut registry, &sample_pool(), 48_000.0)
            .expect_err("non-finite pan law must refuse");
        assert!(
            err.contains("set-pan-law:"),
            "expected set-pan-law refusal for {non_finite}, got: {err}"
        );
    }
}
