use crate::block_on_test;
use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::offline::{
    decode_interleaved_stereo, register_constant_sample, schedule_clip_json,
};
use crate::commands::graph::tests::support::{admit_and_send, sample_pool, strip_state};
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use daw_engine::offline::OfflineRenderer;
use daw_engine::timeline::TimelineRtDiagnosticsSnapshot;
use serde_json::json;
use std::sync::Arc;

#[test]
fn live_vca_zero_then_half_replays_raw_gain_once_into_actual_pcm() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 128);
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "VCA member",
              "state": { "gain": 3, "pan": 0, "muted": false,
                         "soloGated": false, "vcaMultiplier": 0 },
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
            } },
            { "kind": "set-transport", "playing": true, "positionSeconds": 0,
              "locate": false }
        ]),
        &samples,
    )
    .unwrap();
    let (zero_left, zero_right) = renderer.render(64);
    assert_eq!(zero_left.len(), 64);
    assert_eq!(zero_right.len(), 64);
    assert!(zero_left
        .iter()
        .chain(&zero_right)
        .all(|value| *value == 0.0));
    let change = json!([
        { "kind": "set-strip-vca-multiplier", "trackId": "t1", "multiplier": 0.5 },
        { "kind": "write-parameter", "target": { "kind": "track-fader", "trackId": "t1" },
          "write": { "shape": "hold", "time": 64.0 / 48_000.0 } },
        { "kind": "write-parameter", "target": { "kind": "track-fader", "trackId": "t1" },
          "write": { "shape": "step", "value": 3, "time": 64.0 / 48_000.0 } }
    ]);
    admit_and_send(&mut registry, &mut renderer, change, &samples).unwrap();
    assert_eq!(registry.strip("t1").unwrap().vca_multiplier(), 0.5);
    let (half_left, half_right) = renderer.render(64);
    assert_eq!(half_left.len(), 64);
    assert_eq!(half_right.len(), 64);
    assert!(half_left
        .iter()
        .chain(&half_right)
        .all(|value| (*value - 0.75).abs() < 1e-6));
    let before = registry.batches_sent();
    assert!(admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            { "kind": "set-strip-vca-multiplier", "trackId": "t1", "multiplier": 0.25 },
            { "kind": "write-parameter",
              "target": { "kind": "track-fader", "trackId": "missing" },
              "write": { "shape": "step", "value": 1, "time": 0 } }
        ]),
        &samples,
    )
    .is_err());
    assert_eq!(registry.strip("t1").unwrap().vca_multiplier(), 0.5);
    assert_eq!(registry.batches_sent(), before);
}

#[test]
fn live_vca_removed_fader_restores_raw_base_and_recovers_from_zero() {
    for multiplier in [0.0, 1.0] {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 128);
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                { "kind": "create-track-strip", "trackId": "t1", "name": "Member",
                  "state": { "gain": 1.5, "pan": 0, "muted": false,
                             "soloGated": false, "vcaMultiplier": multiplier },
                  "devices": [], "honorMuted": true, "contributesAudio": true },
                { "kind": "schedule-clip", "playback": {
                    "trackId": "t1", "source": { "sourceId": "source-a" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                } },
                { "kind": "write-parameter",
                  "target": { "kind": "track-fader", "trackId": "t1" },
                  "write": { "shape": "step", "time": 0, "value": 0.25 } },
                { "kind": "write-parameter",
                  "target": { "kind": "track-fader", "trackId": "t1" },
                  "write": { "shape": "step", "time": 0.01, "value": 0.8 } },
                { "kind": "set-transport", "playing": true, "positionSeconds": 0,
                  "locate": false }
            ]),
            &samples,
        )
        .unwrap();
        let automated = (0.125 * multiplier) as f32;
        let (automated_left, automated_right) = renderer.render(64);
        assert_eq!(automated_left.len(), 64);
        assert_eq!(automated_right.len(), 64);
        assert!(automated_left
            .iter()
            .chain(&automated_right)
            .all(|value| (*value - automated).abs() < 1e-6));
        let hold = json!({ "kind": "write-parameter",
            "target": { "kind": "track-fader", "trackId": "t1" },
            "write": { "shape": "hold", "time": 64.0 / 48_000.0 } });
        let replay = json!({ "kind": "write-parameter",
            "target": { "kind": "track-fader", "trackId": "t1" },
            "write": { "shape": "step", "time": 64.0 / 48_000.0, "value": 1.5 } });
        let before = registry.batches_sent();
        assert!(admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                hold.clone(), replay.clone(),
                { "kind": "set-strip-vca-multiplier", "trackId": "missing", "multiplier": 0.5 }
            ]),
            &samples,
        )
        .is_err());
        assert_eq!(registry.batches_sent(), before);
        let (rejected_left, rejected_right) = renderer.render(64);
        assert_eq!(rejected_left.len(), 64);
        assert_eq!(rejected_right.len(), 64);
        assert!(rejected_left
            .iter()
            .chain(&rejected_right)
            .all(|value| (*value - automated).abs() < 1e-6));
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([hold, replay]),
            &samples,
        )
        .unwrap();
        let restored = (0.75 * multiplier) as f32;
        let (restored_left, restored_right) = renderer.render(64);
        assert_eq!(restored_left.len(), 64);
        assert_eq!(restored_right.len(), 64);
        assert!(restored_left
            .iter()
            .chain(&restored_right)
            .all(|value| (*value - restored).abs() < 1e-6));
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                { "kind": "set-strip-vca-multiplier", "trackId": "t1", "multiplier": 0.5 },
                { "kind": "write-parameter",
                  "target": { "kind": "track-fader", "trackId": "t1" },
                  "write": { "shape": "hold", "time": 192.0 / 48_000.0 } },
                { "kind": "write-parameter",
                  "target": { "kind": "track-fader", "trackId": "t1" },
                  "write": { "shape": "step", "time": 192.0 / 48_000.0, "value": 1.5 } }
            ]),
            &samples,
        )
        .unwrap();
        let (final_left, final_right) = renderer.render(512);
        assert_eq!(final_left.len(), 512);
        assert_eq!(final_right.len(), 512);
        assert!(
            final_left
                .iter()
                .chain(&final_right)
                .all(|value| (*value - 0.375).abs() < 1e-6),
            "the removed lane's old .8 Step must not return at frame 480"
        );
    }
}

#[test]
fn live_vca_mute_and_solo_steps_preserve_the_prefader_send_distinction() {
    for (gate, expected) in [("track-mute-gate", 0.25f32), ("track-solo-gate", 0.0)] {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 128);
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                { "kind": "create-track-strip", "trackId": "t1", "name": "Source",
                  "state": strip_state(0.0), "devices": [], "honorMuted": true,
                  "contributesAudio": true },
                { "kind": "create-bus-strip", "busId": "cue", "name": "Cue",
                  "state": strip_state(1.0), "devices": [], "honorMuted": true,
                  "contributesAudio": false },
                { "kind": "add-send", "trackId": "t1", "busId": "cue",
                  "tap": "pre-fader", "level": 0.5 },
                { "kind": "schedule-clip", "playback": {
                    "trackId": "t1", "source": { "sourceId": "source-a" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                } },
                { "kind": "set-strip-vca-multiplier", "trackId": "t1", "multiplier": 0.5 },
                { "kind": "write-parameter",
                  "target": { "kind": "track-fader", "trackId": "t1" },
                  "write": { "shape": "step", "time": 0, "value": 0 } },
                { "kind": "write-parameter", "target": { "kind": gate, "trackId": "t1" },
                  "write": { "shape": "step", "time": 0, "value": 0 } },
                { "kind": "set-transport", "playing": true, "positionSeconds": 0,
                  "locate": false }
            ]),
            &samples,
        )
        .unwrap();
        let (edge_left, edge_right) = renderer.render(128);
        assert_eq!(edge_left.len(), 128);
        assert_eq!(edge_right.len(), 128);
        assert_eq!(
            edge_left[0], 0.25,
            "{gate} retains the old level at the edge"
        );
        assert_eq!(
            edge_right[0], 0.25,
            "{gate} retains the old level at the edge"
        );
        for (index, (left, right)) in edge_left.iter().zip(&edge_right).enumerate() {
            let edge_expected = if gate == "track-solo-gate" {
                // The solo gate precedes the cue tap and follows the existing
                // 5 ms one-pole, using the old level before each advance.
                (0.25 * (-(index as f64) / (48_000.0 * 0.005)).exp()) as f32
            } else {
                0.25
            };
            assert!(
                (*left - edge_expected).abs() < 1e-6,
                "{gate} left cue edge at frame {index}"
            );
            assert!(
                (*right - edge_expected).abs() < 1e-6,
                "{gate} right cue edge at frame {index}"
            );
        }
        // 4,096 frames exceed 17 time constants and the gate's snap bound.
        // The one-second source remains active for closure and restoration.
        let (settling_left, settling_right) = renderer.render(4_096 - 128);
        assert_eq!(settling_left.len(), 4_096 - 128);
        assert_eq!(settling_right.len(), 4_096 - 128);
        let (closed_left, closed_right) = renderer.render(128);
        assert_eq!(closed_left.len(), 128);
        assert_eq!(closed_right.len(), 128);
        assert!(
            closed_left
                .iter()
                .chain(&closed_right)
                .all(|value| *value == expected),
            "{gate} settled cue PCM while the source is active"
        );
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                { "kind": "write-parameter", "target": { "kind": gate, "trackId": "t1" },
                  "write": { "shape": "step", "time": 4_224.0 / 48_000.0, "value": 1 } }
            ]),
            &samples,
        )
        .unwrap();
        let (opening_left, opening_right) = renderer.render(4_096);
        assert_eq!(opening_left.len(), 4_096);
        assert_eq!(opening_right.len(), 4_096);
        assert_eq!(
            opening_left[0], expected,
            "{gate} reopening keeps the closed edge"
        );
        assert_eq!(
            opening_right[0], expected,
            "{gate} reopening keeps the closed edge"
        );
        let (restored_left, restored_right) = renderer.render(128);
        assert_eq!(restored_left.len(), 128);
        assert_eq!(restored_right.len(), 128);
        assert!(
            restored_left
                .iter()
                .chain(&restored_right)
                .all(|value| *value == 0.25),
            "{gate} restores the cue before the source ends"
        );
        assert_eq!(
            renderer.timeline_diagnostics(),
            TimelineRtDiagnosticsSnapshot::default()
        );
    }
}

#[test]
fn vca_offline_unity_is_bit_identical_and_scales_post_fader_not_pre_fader() {
    let state = AppState::default();
    register_constant_sample(&state, "src-vca", 0.5, 256);

    let base_batch = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": { "gain": 0.5, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "b-pre",
                "name": "Pre",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "b-post",
                "name": "Post",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "add-send", "trackId": "t1", "busId": "b-pre", "tap": "pre-fader", "level": 1.0 },
            { "kind": "add-send", "trackId": "t1", "busId": "b-post", "tap": "post-fader", "level": 1.0 },
            schedule_clip_json("t1", "c1", "src-vca")
        ]
    });

    let unity_vca_batch = json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-1", "name": "Drums VCA", "gain": 1.0 },
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": { "gain": 0.5, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0, "vcaId": "vca-1" },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "b-pre",
                "name": "Pre",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "b-post",
                "name": "Post",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "add-send", "trackId": "t1", "busId": "b-pre", "tap": "pre-fader", "level": 1.0 },
            { "kind": "add-send", "trackId": "t1", "busId": "b-post", "tap": "post-fader", "level": 1.0 },
            schedule_clip_json("t1", "c1", "src-vca")
        ]
    });

    let base_bytes = block_on_test(render_graph_offline(
        base_batch,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("base offline render");
    let unity_bytes = block_on_test(render_graph_offline(
        unity_vca_batch,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("unity VCA offline render");
    assert_eq!(base_bytes, unity_bytes, "unity VCA must be bit-identical");

    // Now scale VCA to 0.5 via set-vca-multiplier and verify pre-fader stays
    // at 0.5 while direct (0.125) and post-fader (0.125) scale -> 0.75 total.
    let scaled_vca_batch = json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-1", "name": "Drums VCA" },
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": { "gain": 0.5, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "b-pre",
                "name": "Pre",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "b-post",
                "name": "Post",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "add-send", "trackId": "t1", "busId": "b-pre", "tap": "pre-fader", "level": 1.0 },
            { "kind": "add-send", "trackId": "t1", "busId": "b-post", "tap": "post-fader", "level": 1.0 },
            { "kind": "set-strip-vca-assignment", "trackId": "t1", "vcaId": "vca-1" },
            { "kind": "set-vca-multiplier", "vcaId": "vca-1", "multiplier": 0.5 },
            schedule_clip_json("t1", "c1", "src-vca")
        ]
    });
    let scaled_bytes = block_on_test(render_graph_offline(
        scaled_vca_batch,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("scaled VCA offline render");
    let (left, _) = decode_interleaved_stereo(&scaled_bytes);
    // Steady-state 0.5 (pre) + 0.125 (direct) + 0.125 (post) = 0.75.
    assert!((left[40] - 0.75).abs() < 1e-4, "got {}", left[40]);
}

#[test]
fn vca_offline_mute_solo_solo_safe_and_vca_fader_automation() {
    let state = AppState::default();
    register_constant_sample(&state, "src-vca-ms", 1.0, 256);

    // Muted VCA starts settled at frame 0 (no leak at frame 0).
    let muted_batch = json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-1", "muted": true },
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "T1",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0, "vcaId": "vca-1" },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            schedule_clip_json("t1", "c1", "src-vca-ms")
        ]
    });
    let muted_bytes = block_on_test(render_graph_offline(
        muted_batch,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("muted VCA offline render");
    let (muted_l, _) = decode_interleaved_stereo(&muted_bytes);
    assert!(
        muted_l.iter().all(|s| *s == 0.0),
        "muted VCA must start settled at frame 0 with zero leak"
    );

    // Soloed VCA + solo-safe non-member + gated non-member + vca-fader automation.
    let solo_auto_batch = json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-1", "gain": 0.5, "soloed": true },
            {
                "kind": "create-track-strip",
                "trackId": "t-member",
                "name": "Member",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0, "vcaId": "vca-1" },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-track-strip",
                "trackId": "t-other",
                "name": "Other",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-track-strip",
                "trackId": "t-safe",
                "name": "Safe",
                "state": { "gain": 0.25, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0, "soloSafe": true },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "write-parameter",
                "target": { "kind": "vca-fader", "vcaId": "vca-1" },
                "write": { "shape": "step", "value": 0.25, "time": 32.0 / 48_000.0 }
            },
            schedule_clip_json("t-member", "c1", "src-vca-ms"),
            schedule_clip_json("t-other", "c2", "src-vca-ms"),
            schedule_clip_json("t-safe", "c3", "src-vca-ms")
        ]
    });
    let solo_bytes = block_on_test(render_graph_offline(
        solo_auto_batch,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("solo + vca-fader offline render");
    let (solo_l, _) = decode_interleaved_stereo(&solo_bytes);
    // After step at frame 32, member = 0.25, safe = 0.25, other = 0.0 -> 0.5.
    assert!((solo_l[48] - 0.5).abs() < 1e-4, "got {}", solo_l[48]);
}
