mod replace;

mod windows;

use crate::commands::graph::registry::*;
use crate::state::{TimelineSample, TimelineSamplePool};
use daw_engine::scheduler::GraphCommand;
use serde_json::json;
use serde_json::Value;
use std::sync::Arc;
use crate::commands::graph::tests::support::{batch, map_unbound_batch, sample_pool, strip_state};


#[test]
fn a_stretched_clip_maps_to_its_playback_rate() {
    // 48 kHz material on a 48 kHz engine: the rate conversion factor is 1,
    // so the mapped `playback_rate` is exactly the user's varispeed rate —
    // the same thing an `AudioBufferSourceNode` does on the Web Audio legs.
    let stretched = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "schedule-clip", "playback": {
            "trackId": "t1", "source": { "sourceId": "source-a" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
            "playbackRate": 1.5, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
    ]));
    let mapped = map_unbound_batch(
        &stretched,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a varispeed clip must map, not refuse");
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddClip(_, clip) if clip.playback().playback_rate == 1.5
    )));
}


#[test]
fn a_clip_rate_that_overflows_or_underflows_f32_refuses_as_unrenderable() {
    let clip_batch = |rate: f64| {
        batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                "playbackRate": rate, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
        ]))
    };

    for (label, rate, engine_sample_rate) in [
        ("f32 overflow", 1e300_f64, 48_000.0_f32),
        ("f32 underflow", 1e-300_f64, 48_000.0_f32),
        ("sample-rate-ratio f32 overflow", 3.0e38_f64, 24_000.0_f32),
    ] {
        let refusal = map_unbound_batch(
            &clip_batch(rate),
            &mut GraphRegistry::default(),
            &sample_pool(),
            engine_sample_rate,
        )
        .expect_err(&format!("{label} must refuse"));
        assert!(
            refusal.contains("effective rate is not renderable"),
            "{label}: {refusal}"
        );
    }

    for valid_rate in [1.5_f64, f32::MAX as f64] {
        let mapped = map_unbound_batch(
            &clip_batch(valid_rate),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .unwrap_or_else(|refusal| panic!("valid rate {valid_rate} must map: {refusal}"));
        let playback_rate = mapped
            .ops
            .iter()
            .find_map(|op| match op {
                GraphCommand::AddClip(_, clip) => Some(clip.playback().playback_rate),
                _ => None,
            })
            .expect("the batch must add its clip");
        assert!(
            playback_rate.is_finite() && playback_rate > 0.0,
            "valid rate {valid_rate} produced {playback_rate}"
        );
    }
}


#[test]
fn an_unregistered_sample_refuses_by_name() {
    let unknown = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "schedule-clip", "playback": {
            "trackId": "t1", "source": { "sourceId": "nowhere" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
            "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
    ]));
    let refusal = map_unbound_batch(
        &unknown,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("an unregistered sample must refuse");
    assert!(refusal.contains("unknown sample 'nowhere'"));
}


#[test]
fn a_non_positive_playback_rate_refuses_by_name() {
    for rate in [0.0, -1.0] {
        let batch = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                "playbackRate": rate, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
        ]));
        let refusal = map_unbound_batch(
            &batch,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err(&format!("playbackRate {rate} must refuse"));
        assert!(refusal.contains("playbackRate"));
        assert!(refusal.contains(&rate.to_string()));
    }
}


#[test]
fn a_stretched_clips_length_frames_stays_timeline_measured() {
    // The placement's `length_frames` is how long the clip sounds on the
    // timeline, not how much material it reads — `ClipPlayback::playback_rate`
    // decides that separately. A 2x clip that lasts one timeline second
    // still occupies exactly one second of frames at the engine's rate.
    let stretched = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "schedule-clip", "playback": {
            "trackId": "t1", "source": { "sourceId": "source-a" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
            "playbackRate": 2.0, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
    ]));
    let mapped = map_unbound_batch(
        &stretched,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a varispeed clip must map");
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddClip(_, clip) if clip.placement().length_frames == 48_000
    )));
}


#[test]
fn scheduling_one_sample_many_times_shares_its_material_instead_of_copying_it() {
    // A take becomes many clips through ordinary editing — comp regions,
    // gap fills, loop passes — and a mapper that handed each one its own
    // copy would multiply the take's PCM by the number of edits made to it.
    let clips: Vec<Value> = (0..8)
        .map(|index| {
            json!({ "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": index, "sourceOffsetSeconds": 0, "durationSeconds": 0.5,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } })
        })
        .collect();
    let batch = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        clips[0], clips[1], clips[2], clips[3], clips[4], clips[5], clips[6], clips[7]
    ]));
    let samples = sample_pool();

    let mapped = map_unbound_batch(&batch, &mut GraphRegistry::default(), &samples, 48_000.0)
        .expect("eight clips over one sample should map");

    let scheduled = mapped
        .ops
        .iter()
        .filter(|op| matches!(op, GraphCommand::AddClip(..)))
        .count();
    assert_eq!(scheduled, 8);
    // The pool's own handle plus one per scheduled clip. A copy would leave
    // the pool holding its material alone.
    let material = samples.get("source-a").unwrap();
    assert_eq!(Arc::strong_count(&material.left), 9);
    assert_eq!(Arc::strong_count(&material.right), 9);
}


#[test]
fn material_at_another_rate_is_rate_converted_not_stretched() {
    let mut samples = TimelineSamplePool::default();
    samples.insert(
        "half-rate".to_string(),
        TimelineSample {
            left: vec![0.5; 24_000].into(),
            right: [].into(),
            sample_rate: 24_000.0,
        },
    );
    let batch = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "schedule-clip", "playback": {
            "trackId": "t1", "source": { "sourceId": "half-rate" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.5,
            "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
    ]));

    let mapped = map_unbound_batch(&batch, &mut GraphRegistry::default(), &samples, 48_000.0)
        .expect("a rate-converted clip should map");

    // Half-rate material on a 48k engine reads 0.5 source frames per
    // rendered frame at the user's unity rate — pure conversion.
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddClip(_, clip) if clip.playback().playback_rate == 0.5
    )));
}


#[test]
fn a_user_rate_composes_with_the_materials_own_rate_conversion() {
    // 24 kHz material on a 48 kHz engine converts by 0.5; a user rate of
    // 2.0 on top of that composes by multiplication back to unity — the
    // arithmetic itself is observed here, not just that the field is set.
    let mut samples = TimelineSamplePool::default();
    samples.insert(
        "half-rate".to_string(),
        TimelineSample {
            left: vec![0.5; 24_000].into(),
            right: [].into(),
            sample_rate: 24_000.0,
        },
    );
    let batch = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "schedule-clip", "playback": {
            "trackId": "t1", "source": { "sourceId": "half-rate" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.5,
            "playbackRate": 2.0, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
    ]));

    let mapped = map_unbound_batch(&batch, &mut GraphRegistry::default(), &samples, 48_000.0)
        .expect("a composed rate should map");

    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddClip(_, clip) if clip.playback().playback_rate == 1.0
    )));
}
