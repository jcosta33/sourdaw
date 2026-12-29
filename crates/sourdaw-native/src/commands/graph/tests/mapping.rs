mod parameters;

mod preview;

mod strips;

mod topology;

use crate::commands::graph::mapping::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::wire::*;
use crate::commands::graph_refusals::ValueRefusal;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{AutomationTarget, AutomationWrite, DeviceParam};
use serde_json::json;
use crate::commands::graph::tests::support::{batch, map_unbound_batch, sample_pool, seek_count, strip_state};


/// The shape every producer written before the field existed still sends.
#[test]
fn a_transport_write_locates_unless_it_says_otherwise() {
    let mut registry = GraphRegistry::default();
    let mapped = map_unbound_batch(
        &batch(json!([
            { "kind": "set-transport", "playing": true, "positionSeconds": 2.0 }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("an ordinary transport write should map");

    assert!(
        matches!(
            mapped.ops.as_slice(),
            [
                GraphCommand::SetTransportPlayback {
                    is_playing: true,
                    ..
                },
                GraphCommand::SeekFrames(96_000)
            ]
        ),
        "an unqualified set-transport is a locate at its own position"
    );
}


/// The live session's roll (`rollNativeTransport`), which follows a topology
/// batch that already parked the engine where playback is to start. The
/// locate it does not need is one that would cancel every fader, pan and
/// send level that topology queued at frame 0.
#[test]
fn a_transport_write_that_does_not_locate_queues_no_seek() {
    let mut registry = GraphRegistry::default();
    let mapped = map_unbound_batch(
        &batch(json!([
            { "kind": "set-transport", "playing": true, "positionSeconds": 2.0, "locate": false }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a non-locating transport write should map");

    assert_eq!(seek_count(&mapped.ops), 0, "no locate was asked for");
    assert!(
        matches!(
            mapped.ops.as_slice(),
            [GraphCommand::SetTransportPlayback {
                is_playing: true,
                song_pos_seconds
            }] if (*song_pos_seconds - 2.0).abs() < f64::EPSILON
        ),
        "the playback state and its position still travel; only the seek is withheld"
    );
}


/// Withholding the seek must not withhold the validation: a position that
/// cannot be put on the frame grid is malformed either way.
#[test]
fn a_non_locating_transport_write_still_refuses_an_unmappable_position() {
    let mut registry = GraphRegistry::default();
    let refused = map_unbound_batch(
        &batch(json!([
            { "kind": "set-transport", "playing": true, "positionSeconds": -1.0, "locate": false }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    );

    assert!(
        refused.is_err(),
        "a position the grid cannot hold is refused whether or not it is used"
    );
}


/// A payload past the representable frame range must be refused, not
/// saturated: the `u64` cast clamps at `u64::MAX`, so a malformed `1e30` s
/// would otherwise arrive as a real frame at the end of time.
#[test]
fn seconds_past_the_frame_range_refuse() {
    let error = seconds_to_frames(1e30, 48_000.0, "x")
        .expect_err("seconds whose frame count cannot be held must refuse");

    assert_eq!(
        error,
        ValueRefusal::ExceedsFrameRange {
            what: "x".to_string()
        }
    );
    assert_eq!(error.to_string(), "x exceeds the frame range");
}


/// The refusal starts exactly where the cast stops being faithful — 2^64 —
/// and not one frame earlier: a value whose frame count is representable,
/// even one this close under the limit, still converts. Both numbers here
/// are exact in `f64`, so the product needs no rounding to be asserted.
#[test]
fn seconds_just_under_the_frame_limit_still_convert() {
    let frames = seconds_to_frames(384_000_000_000_000.0, 48_000.0, "x")
        .expect("1.8432e19 frames is representable in u64");

    assert_eq!(frames, 18_432_000_000_000_000_000);
}


/// The boundary itself, at rate 1.0 where both products are exact in
/// `f64`: exactly 2^64 refuses, and the largest f64 below it — one f64
/// step of 2048 at this magnitude — still converts. The Err case is what
/// makes `>=` load-bearing: under `>` the cast saturates 2^64 to
/// `u64::MAX` and hands back an Ok instead.
#[test]
fn seconds_at_the_exact_frame_range_boundary_refuse_and_just_below_still_convert() {
    let refused = seconds_to_frames(18_446_744_073_709_551_616.0, 1.0, "x")
        .expect_err("2^64 frames is one past the representable range");

    assert_eq!(refused.to_string(), "x exceeds the frame range");

    let frames = seconds_to_frames(18_446_744_073_709_549_568.0, 1.0, "x")
        .expect("the largest f64 below 2^64 is representable in u64");

    assert_eq!(frames, 18_446_744_073_709_549_568);
}


/// The wire vocabulary is 1:1 with the contract: every command kind the
/// TS `AudioGraphCommand` union names deserializes and maps.
#[test]
fn the_full_contract_vocabulary_maps_onto_engine_commands() {
    let batch = batch(json!([
        {
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Track",
            "state": { "gain": 0.8, "pan": -25, "muted": true, "soloGated": true, "vcaMultiplier": 0.5 },
            "devices": [
                { "id": "d-knead", "name": "Knead", "type": "knead", "bypassed": false,
                  "parameterValues": { "shift_semitones": 3.0 } },
                { "id": "d-ferm", "name": "Fermenter", "type": "fermenter", "bypassed": false,
                  "parameterValues": {} }
            ],
            "honorMuted": true,
            "contributesAudio": true
        },
        {
            "kind": "create-bus-strip",
            "busId": "b1",
            "name": "Reverb bus",
            "state": strip_state(1.0),
            "devices": [],
            "honorMuted": true,
            "contributesAudio": true
        },
        { "kind": "set-track-output", "trackId": "t1", "target": { "kind": "bus", "busId": "b1" } },
        { "kind": "add-send", "trackId": "t1", "busId": "b1", "tap": "pre-fader", "level": 0.7 },
        { "kind": "write-parameter",
          "target": { "kind": "track-fader", "trackId": "t1" },
          "write": { "shape": "ramp-to", "value": 0.25, "startTime": 0.5, "landTime": 1.0 } },
        { "kind": "write-parameter",
          "target": { "kind": "track-send-level", "trackId": "t1", "busId": "b1" },
          "write": { "shape": "step", "value": 0.4, "time": 2.0 } },
        { "kind": "write-parameter",
          "target": { "kind": "track-pan", "trackId": "t1" },
          "write": { "shape": "hold", "time": 3.0 } },
        { "kind": "write-parameter",
          "target": { "kind": "track-mute-gate", "trackId": "t1" },
          "write": { "shape": "step", "value": 1, "time": 0 } },
        { "kind": "write-parameter",
          "target": { "kind": "track-solo-gate", "trackId": "t1" },
          "write": { "shape": "step", "value": 0, "time": 0 } },
        { "kind": "write-device-parameter",
          "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d-knead",
                      "parameterId": "retune_speed_ms" },
          "write": { "shape": "step", "value": 20, "time": 1.5 } },
        { "kind": "set-device-parameters", "trackId": "t1", "deviceId": "d-knead",
          "values": { "formant_preserve": 1 } },
        { "kind": "schedule-clip",
          "playback": {
              "trackId": "t1",
              "source": { "sourceId": "source-a" },
              "startTime": 1.0,
              "sourceOffsetSeconds": 0.25,
              "durationSeconds": 0.5,
              "playbackRate": 1,
              "gain": 0.9,
              "fade": {
                  "fadeIn": { "reachesFullAt": 1.1 },
                  "fadeOut": { "beginsAt": 1.4 },
                  "microFadeSeconds": 0.005
              }
          } },
        { "kind": "send-midi-note", "trackId": "t1", "deviceId": "d-ferm",
          "note": 60, "velocity": 100, "channel": 0, "isNoteOn": true },
        { "kind": "remove-device", "trackId": "t1", "deviceId": "d-knead" },
        { "kind": "remove-device", "trackId": "t1", "deviceId": "d-ferm" },
        { "kind": "remove-send", "trackId": "t1", "busId": "b1" },
        { "kind": "set-transport", "playing": true, "positionSeconds": 4.0 }
    ]));

    let mut registry = GraphRegistry::default();
    let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
        .expect("the full vocabulary should map");

    assert!(!mapped.ops.is_empty());
    // Reports observe the post-batch registry: `d-knead` arrives with
    // `t1`'s creation and the same batch then removes it, so `t1`'s
    // realized chain is empty.
    assert_eq!(
        mapped.reports,
        vec![
            StripReportPayload {
                kind: "track",
                id: "t1".to_string(),
                device_ids: Vec::new(),
                grand_boule_preview_targets: Vec::new(),
            },
            StripReportPayload {
                kind: "bus",
                id: "b1".to_string(),
                device_ids: Vec::new(),
                grand_boule_preview_targets: Vec::new(),
            },
        ]
    );
    // The transport write is playback-only: the graph does not own tempo
    // or time signature, so no whole-state assignment may cross the ring.
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds,
        } if *song_pos_seconds == 4.0
    )));
    assert!(!mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetTransport(_))));
    // The strip state reached the ops with the level law applied: the
    // VCA folds in before the clamp, so 0.8 * 0.5 = 0.4.
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AutomateParam {
            target: AutomationTarget::TrackGain(_),
            write: AutomationWrite::Replace(event),
        } if event.value == 0.4
    )));
    // Knead's handful of parameters travel as addressed commands behind
    // the registration: the body is built without them, so the command is
    // the only thing that carries `d-knead`'s patch to the engine.
    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::SetParam(_, DeviceParam::ShiftSemitones, value) if *value == 3.0
        )),
        "the knead device's parameter never crossed the ring as a command"
    );
    // The immediate write is the same primitive under a different command:
    // no stamp, no frame, applied on the next drain.
    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::SetParam(_, DeviceParam::FormantPreserve, value) if *value == 1.0
        )),
        "the immediate parameter batch never crossed the ring as a command"
    );
    // A live note is its own op, addressed at the device that sinks notes.
    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::SendMidiNote(_, event)
                if event.note == 60 && event.is_note_on && event.frame_offset == 0
        )),
        "the live note never crossed the ring as a command"
    );
}


#[test]
fn one_bad_command_refuses_the_whole_batch_and_leaves_the_registry_untouched() {
    let batch = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "set-track-output", "trackId": "missing", "target": { "kind": "master" } }
    ]));

    let registry = GraphRegistry::default();
    let mut working = registry.clone();
    let refusal = map_unbound_batch(&batch, &mut working, &sample_pool(), 48_000.0)
        .expect_err("an unknown strip must refuse the batch");

    assert!(refusal.contains("commands[1]"));
    assert!(refusal.contains("unknown strip 'missing'"));
    // The working clone is discarded on refusal; the committed registry
    // never saw the valid half of the batch.
    assert_eq!(registry.strip_count(), 0);
}
