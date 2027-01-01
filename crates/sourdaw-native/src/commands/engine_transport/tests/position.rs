use std::collections::{BTreeMap, HashMap};

use daw_engine::scheduler::{
    FermenterReading, ScoringReading, StripPeak, TransportPositionSnapshot,
};
use daw_engine::{CaptureClockQuality, CaptureClockSnapshot};

use crate::state::AppState;

use super::super::position::{
    fermenter_telemetry_payload, strip_peaks_payload, transport_position_payload,
    tuner_telemetry_payload,
};
use super::super::{
    engine_transport_position, EngineCaptureClock, EngineCaptureClockQuality,
    EngineCaptureClockQuery, EngineTransportPosition, FermenterTelemetryPayload,
    TunerTelemetryPayload,
};

/// The frontend mirror type is hand-maintained (crates/sourdaw-native/AGENTS.md),
/// so the wire shape is a contract: pin every key.
#[test]
fn the_position_payload_serializes_with_camel_case_keys() {
    let json = serde_json::to_string(&EngineTransportPosition {
        engine_id: None,
        grinder_models: Vec::new(),
        running: true,
        playing: true,
        position_seconds: 1.5,
        playhead_frame: 72_000.0,
        loop_wraps: 2.0,
        batches_applied: 11.0,
        input_monitor_ready: None,
        clap_aux_return_readiness: BTreeMap::new(),
        engine_incarnation: None,
        capture_clock: Some(EngineCaptureClock {
            epoch: 7,
            stream_epoch: 2,
            sample_rate: 48_000.0,
            presentation_seconds: 12.25,
            quality: EngineCaptureClockQuality::Estimated,
            uncertainty_seconds: None,
        }),
        capture_clock_query: Some(EngineCaptureClockQuery {
            epoch: 7,
            entered_seconds: 12.3,
            leaving_seconds: 12.35,
        }),
        tempo: 128.0,
        time_sig_num: 5,
        time_sig_denom: 4,
        master_peak: 0.5,
        strip_peaks: [("strip-a".to_string(), 0.25), ("strip-b".to_string(), 0.5)]
            .into_iter()
            .collect(),
        tuner_telemetry: [(
            "d-tuner".to_string(),
            TunerTelemetryPayload {
                active: true,
                frequency: 440.5,
                cents: -2.5,
                confidence: 0.75,
                note_index: 9,
                octave: 4,
                midi_note: 69,
            },
        )]
        .into_iter()
        .collect(),
        fermenter_telemetry: BTreeMap::new(),
    })
    .expect("position should serialize");

    assert_eq!(
        json,
        concat!(
            r#"{"running":true,"playing":true,"positionSeconds":1.5,"#,
            r#""playheadFrame":72000.0,"loopWraps":2.0,"batchesApplied":11.0,"clapAuxReturnReadiness":{},"#,
            r#""tempo":128.0,"timeSigNum":5,"timeSigDenom":4,"masterPeak":0.5,"#,
            r#""stripPeaks":{"strip-a":0.25,"strip-b":0.5},"#,
            r#""tunerTelemetry":{"d-tuner":{"active":true,"frequency":440.5,"#,
            r#""cents":-2.5,"confidence":0.75,"noteIndex":9,"octave":4,"midiNote":69}},"#,
            r#""fermenterTelemetry":{},"#,
            r#""captureClock":{"epoch":7,"streamEpoch":2,"sampleRate":48000.0,"presentationSeconds":12.25,"quality":"estimated","uncertaintySeconds":null},"#,
            r#""captureClockQuery":{"epoch":7,"enteredSeconds":12.3,"leavingSeconds":12.35}}"#
        )
    );
}

#[test]
fn the_position_payload_serializes_exact_engine_and_model_identity() {
    let json = serde_json::to_value(EngineTransportPosition {
        engine_id: Some("9007199254740993".to_string()),
        grinder_models: vec![crate::commands::graph::GrinderModelReceipt {
            track_id: "track-a".to_string(),
            device_id: "grinder-a".to_string(),
            engine_id: "9007199254740993".to_string(),
            target_generation: "17".to_string(),
            request_id: "19".to_string(),
            content_hash: "a".repeat(64),
        }],
        ..EngineTransportPosition::default()
    })
    .expect("position model identity should serialize");

    assert_eq!(
        json,
        serde_json::json!({
            "engineId": "9007199254740993",
            "grinderModels": [{
                "trackId": "track-a",
                "deviceId": "grinder-a",
                "engineId": "9007199254740993",
                "targetGeneration": "17",
                "requestId": "19",
                "contentHash": "a".repeat(64)
            }],
            "running": false,
            "playing": false,
            "positionSeconds": 0.0,
            "playheadFrame": 0.0,
            "loopWraps": 0.0,
            "batchesApplied": 0.0,
            "clapAuxReturnReadiness": {},
            "tempo": 0.0,
            "timeSigNum": 0,
            "timeSigDenom": 0,
            "masterPeak": 0.0,
            "stripPeaks": {},
            "tunerTelemetry": {},
            "fermenterTelemetry": {},
            "captureClock": null,
            "captureClockQuery": null
        })
    );
}

/// A reading the engine published reaches the payload widened and
/// otherwise untouched, keyed by the device id it was published under, and
/// an inactive reading travels rather than being dropped.
///
/// The panel needs the inactive one: a tuner that has stopped hearing a
/// note must read "nothing" on the very frame it stops, and a payload that
/// carried only active readings would leave the needle parked on the last
/// pitch heard for as long as the player was silent.
#[test]
fn the_payload_carries_every_tuner_reading_the_registry_holds() {
    let readings: BTreeMap<String, ScoringReading> = [
        (
            "d-heard".to_string(),
            ScoringReading {
                active: true,
                frequency: 440.5,
                cents: -2.5,
                confidence: 0.75,
                note_index: 9,
                octave: 4,
                midi_note: 69,
            },
        ),
        ("d-silent".to_string(), ScoringReading::default()),
    ]
    .into_iter()
    .collect();

    let payload = tuner_telemetry_payload(readings);

    assert_eq!(
        payload.get("d-heard").copied(),
        Some(TunerTelemetryPayload {
            active: true,
            frequency: 440.5,
            cents: -2.5,
            confidence: 0.75,
            note_index: 9,
            octave: 4,
            midi_note: 69,
        }),
        "the reading reached the wire changed"
    );
    assert_eq!(
        payload.get("d-silent").copied(),
        Some(TunerTelemetryPayload::default()),
        "an inactive tuner was dropped from the payload"
    );
}

/// A strip is keyed by the strip id the app knows it under, not by the
/// native id the engine measured it with, and a strip the registry has
/// not named is dropped rather than surfacing under its numeric id.
#[test]
fn strip_peaks_are_keyed_by_the_strip_id_that_owns_the_native_track() {
    let strips = [
        StripPeak {
            track_id: 3,
            peak: 0.25,
        },
        StripPeak {
            track_id: 9,
            peak: 0.5,
        },
        StripPeak {
            track_id: 12,
            peak: 0.75,
        },
    ];
    let track_strip_ids: HashMap<usize, &str> = HashMap::from([(3, "strip-a"), (9, "strip-b")]);

    let payload = strip_peaks_payload(&strips, &track_strip_ids);

    let expected: BTreeMap<String, f64> =
        [("strip-a".to_string(), 0.25), ("strip-b".to_string(), 0.5)]
            .into_iter()
            .collect();
    assert_eq!(payload, expected);
}

/// The level the renderer's meter draws comes from the engine's own master
/// meter channel, widened to the wire's `f64` and otherwise untouched: a
/// payload that rescaled it, or that reported the transport snapshot's
/// silence in its place, would put a different number in front of the
/// musician than the one the device was handed.
#[test]
fn the_payload_carries_the_master_peak_the_engine_published() {
    let snapshot = TransportPositionSnapshot {
        clap_aux_return_readiness: [None; 2],
        playing: true,
        playhead_frame: 72_000,
        ..TransportPositionSnapshot::default()
    };

    let position = transport_position_payload(
        snapshot,
        0.25,
        BTreeMap::new(),
        BTreeMap::new(),
        BTreeMap::new(),
        48_000.0,
        true,
    );

    assert_eq!(position.master_peak, 0.25);
}

/// JSON has no infinity and `serde_json` writes one as `null`, which the
/// renderer reads as silence. A blown-up output must reach it as the
/// `"Infinity"` token, and every finite peak must stay a plain number.
#[test]
fn an_infinite_peak_crosses_the_bridge_as_the_infinity_token() {
    let wire = serde_json::to_value(EngineTransportPosition {
        master_peak: f64::INFINITY,
        strip_peaks: [("a".to_string(), f64::INFINITY), ("b".to_string(), 0.5)]
            .into_iter()
            .collect(),
        ..EngineTransportPosition::default()
    })
    .expect("position serializes");

    assert_eq!(wire["masterPeak"], serde_json::json!("Infinity"));
    assert_eq!(wire["stripPeaks"]["a"], serde_json::json!("Infinity"));
    assert_eq!(wire["stripPeaks"]["b"], serde_json::json!(0.5));
}

#[test]
fn a_finite_peak_stays_a_json_number() {
    let wire = serde_json::to_value(EngineTransportPosition {
        master_peak: 0.25,
        strip_peaks: [("a".to_string(), 0.0)].into_iter().collect(),
        ..EngineTransportPosition::default()
    })
    .expect("position serializes");

    assert_eq!(wire["masterPeak"], serde_json::json!(0.25));
    assert_eq!(wire["stripPeaks"]["a"], serde_json::json!(0.0));
}

/// Every field of a reading comes from the one snapshot the engine
/// published, `batchesApplied` included. That field is what a caller uses
/// to date the reading against a command it sent, so a count drawn from a
/// second channel would be a count for a different callback than the
/// playhead beside it.
#[test]
fn a_position_is_the_transport_snapshot_the_engine_published() {
    let snapshot = TransportPositionSnapshot {
        clap_aux_return_readiness: [None; 2],
        playing: true,
        playhead_frame: 72_000,
        loop_region: Default::default(),
        authored_loop: None,
        loop_wraps: 2,
        batches_applied: 11,
        tempo: 128.0,
        time_sig_num: 5,
        time_sig_denom: 4,
        capture_clock: Some(CaptureClockSnapshot {
            epoch: 7,
            stream_epoch: 2,
            sample_rate: 48_000.0,
            presentation_seconds: 12.25,
            quality: CaptureClockQuality::Degraded,
            uncertainty_seconds: Some(0.001),
        }),
    };

    let position = transport_position_payload(
        snapshot,
        0.0,
        BTreeMap::new(),
        BTreeMap::new(),
        BTreeMap::new(),
        48_000.0,
        true,
    );

    assert_eq!(position.batches_applied, 11.0);
    assert_eq!(position.playhead_frame, 72_000.0);
    assert_eq!(position.position_seconds, 1.5);
    assert_eq!(position.loop_wraps, 2.0);
    assert_eq!(
        position.capture_clock,
        snapshot.capture_clock.map(EngineCaptureClock::from)
    );
}

/// Mutation this guards: hardcoding `running: true` again. A stalled
/// engine still has a snapshot — the last one its render callback
/// published — and the payload must carry those counters through
/// unchanged while reporting `running: false`, because `running` is the
/// liveness verdict, not "does a snapshot exist".
#[test]
fn a_stalled_engine_answers_running_false_with_its_last_counters() {
    let snapshot = TransportPositionSnapshot {
        clap_aux_return_readiness: [None; 2],
        playing: true,
        playhead_frame: 72_000,
        loop_region: Default::default(),
        authored_loop: None,
        loop_wraps: 2,
        batches_applied: 11,
        tempo: 128.0,
        time_sig_num: 5,
        time_sig_denom: 4,
        capture_clock: None,
    };

    let position = transport_position_payload(
        snapshot,
        0.5,
        BTreeMap::new(),
        BTreeMap::new(),
        BTreeMap::new(),
        48_000.0,
        false,
    );

    assert!(!position.running);
    assert!(position.playing);
    assert_eq!(position.playhead_frame, 72_000.0);
    assert_eq!(position.batches_applied, 11.0);
}

#[test]
fn a_stopped_engine_reports_the_not_running_shape() {
    let state = AppState::default();

    let position = crate::block_on_test(engine_transport_position(&state))
        .expect("position should be readable");

    assert_eq!(
        position,
        EngineTransportPosition {
            engine_incarnation: Some(None),
            ..EngineTransportPosition::default()
        }
    );
    let wire = serde_json::to_value(&position).expect("position serializes");
    assert!(wire
        .get("engineIncarnation")
        .is_some_and(serde_json::Value::is_null));
    assert!(!position.running);
}

#[test]
fn capture_clock_query_brackets_the_read_in_the_engine_epoch_before_any_callback() {
    let state = AppState::default();
    let (engine, _commands, _retired) = daw_engine::engine_handle_for_command_capture(8).unwrap();
    let (epoch, before) = engine.capture_clock_now();
    *state.engine.lock().unwrap() = Some(engine);
    let position = crate::block_on_test(engine_transport_position(&state)).unwrap();
    let query = position.capture_clock_query.unwrap();
    assert_eq!(query.epoch, epoch);
    assert!(query.entered_seconds >= before);
    assert!(query.leaving_seconds >= query.entered_seconds);
    assert!(
        position.capture_clock.is_none(),
        "a query cannot date a sample no callback published"
    );
}

/// Every Fermenter reading reaches the wire widened and otherwise
/// untouched, keyed by device id, with its fixed 128-sample scope.
#[test]
fn the_payload_carries_every_fermenter_reading_the_registry_holds() {
    let scope: [f32; 128] = std::array::from_fn(|index| index as f32 / 128.0);
    let readings: BTreeMap<String, FermenterReading> = [
        (
            "d-sounding".to_string(),
            FermenterReading {
                active_voices: 3,
                peak_l: 0.5,
                peak_r: 0.25,
                scope,
            },
        ),
        ("d-silent".to_string(), FermenterReading::default()),
    ]
    .into_iter()
    .collect();

    let payload = fermenter_telemetry_payload(readings);

    let sounding = payload
        .get("d-sounding")
        .expect("a sounding Fermenter reading was dropped");
    assert_eq!(sounding.active_voices, 3);
    assert_eq!(sounding.peak_l, 0.5);
    assert_eq!(sounding.peak_r, 0.25);
    assert_eq!(sounding.scope.len(), 128);
    assert_eq!(sounding.scope[0], 0.0);
    assert_eq!(sounding.scope[127], f64::from(scope[127]));

    let silent = payload
        .get("d-silent")
        .expect("a silent Fermenter reading was dropped");
    assert_eq!(silent.active_voices, 0);
    assert_eq!(silent.peak_l, 0.0);
    assert_eq!(silent.peak_r, 0.0);
    assert_eq!(silent.scope.len(), 128);
    assert!(silent.scope.iter().all(|sample| *sample == 0.0));
}

/// The hand-written frontend mirror is a wire contract: camelCase keys,
/// the widened peaks and the 128-sample scope must all be present.
#[test]
fn fermenter_readings_cross_the_wire_with_camel_case_keys_and_128_scope_samples() {
    let scope: [f32; 128] = std::array::from_fn(|index| index as f32 / 128.0);
    let reading = FermenterReading {
        active_voices: 4,
        peak_l: 0.5,
        peak_r: f32::INFINITY,
        scope,
    };
    let position = transport_position_payload(
        TransportPositionSnapshot::default(),
        0.0,
        BTreeMap::new(),
        BTreeMap::new(),
        [(
            "d-ferm".to_string(),
            FermenterTelemetryPayload::from(reading),
        )]
        .into_iter()
        .collect(),
        48_000.0,
        true,
    );

    let wire = serde_json::to_value(&position).expect("position serializes");

    assert_eq!(
        wire["fermenterTelemetry"]["d-ferm"]["activeVoices"],
        serde_json::json!(4)
    );
    assert_eq!(
        wire["fermenterTelemetry"]["d-ferm"]["peakL"],
        serde_json::json!(0.5)
    );
    assert_eq!(
        wire["fermenterTelemetry"]["d-ferm"]["peakR"],
        serde_json::json!("Infinity")
    );
    let scope = wire["fermenterTelemetry"]["d-ferm"]["scope"]
        .as_array()
        .expect("the scope array reached the wire");
    assert_eq!(scope.len(), 128);
    assert_eq!(scope[127], serde_json::json!(f64::from(reading.scope[127])));
    assert!(EngineTransportPosition::default()
        .fermenter_telemetry
        .is_empty());
}

/// The engine transport reader carries the registry's Fermenter map, so a
/// mapped native Fermenter appears in the poll even before its first
/// window renders (as a zero reading, not an invented one).
#[test]
fn the_engine_position_carries_the_fermenter_map_the_registry_holds() {
    use crate::commands::crumbs::CrumbsState;
    use crate::commands::graph::apply_graph_commands;

    let state = AppState::default();
    let (engine, _commands, _retired) = daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    let applied = crate::block_on_test(apply_graph_commands(
        serde_json::json!({
            "schemaVersion": 1,
            "commands": [{
                "kind": "create-track-strip",
                "trackId": "t-ferm",
                "name": "Lead",
                "state": {"gain": 1.0, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1},
                "devices": [{ "id": "d-ferm", "type": "fermenter", "bypassed": false, "parameterValues": {} }],
                "honorMuted": true,
                "contributesAudio": true
            }]
        }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the graph batch resolves to a result");
    assert_eq!(applied["application"], "applied", "{applied}");

    let position = crate::block_on_test(engine_transport_position(&state))
        .expect("the engine position is readable");

    let reading = position
        .fermenter_telemetry
        .get("d-ferm")
        .expect("the mapped Fermenter is missing from the transport map");
    assert_eq!(reading.active_voices, 0);
    assert_eq!(reading.peak_l, 0.0);
    assert_eq!(reading.peak_r, 0.0);
    assert_eq!(reading.scope.len(), 128);
    assert!(reading.scope.iter().all(|sample| *sample == 0.0));
}
