use crate::commands::graph::offline::*;
use crate::commands::levain::LevainBankStore;
use crate::state::{TimelineSample, TimelineSamplePool};
use daw_engine::scheduler::{GraphCommand, PluginCore};
use serde_json::json;
use serde_json::Value;
use crate::commands::graph::tests::device::render_builtin_clip;
use crate::commands::graph::tests::support::{batch, strip_state};


/// [`render_builtin_clip`] for a bacteria over a 2 kHz tone.
///
/// A tone rather than the sustained step the amp and the limiter are fed:
/// the patch below separates two low-pass corners, and a corner is
/// inaudible on a step — a low-pass passes DC whatever its cutoff is, so
/// both renders would come out identical and the spec would report a patch
/// that never landed as one that did. 2 kHz sits well above the 200 Hz
/// corner and well below the 18 kHz one, so one render is rolled off and
/// the other is not.
pub(super) fn render_bacteria_clip(parameter_values: Value) -> Vec<f32> {
    const RATE: f32 = 48_000.0;
    let material: Vec<f32> = (0..48_000)
        .map(|frame| {
            let t = frame as f32 / RATE;
            0.5 * (2.0 * std::f32::consts::PI * 2_000.0 * t).sin()
        })
        .collect();

    render_builtin_clip("bacteria", "d-bac", parameter_values, material)
}


// ── Modulation-assignment table (#4685 slice 2) ─────────────────────────

/// [`render_builtin_clip`] for a bacteria device that also carries a
/// modulation-assignment table at construction, which that helper's
/// device literal has no slot for.
pub(super) fn render_bacteria_clip_with_mod_assignments(
    parameter_values: Value,
    mod_assignments: Value,
) -> Vec<f32> {
    const RATE: f32 = 48_000.0;
    const FRAMES: usize = 4_800;
    let material: Vec<f32> = (0..48_000)
        .map(|frame| {
            let t = frame as f32 / RATE;
            0.5 * (2.0 * std::f32::consts::PI * 2_000.0 * t).sin()
        })
        .collect();
    let mut samples = TimelineSamplePool::default();
    samples.insert(
        "source-a".to_string(),
        TimelineSample {
            left: material.clone().into(),
            right: material.into(),
            sample_rate: RATE,
        },
    );

    render_offline_batch(
        &batch(json!([
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Bus",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                               "parameterValues": parameter_values,
                               "modAssignments": mod_assignments } ],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "t1",
                    "source": { "sourceId": "source-a" },
                    "startTime": 0,
                    "sourceOffsetSeconds": 0,
                    "durationSeconds": 0.1,
                    "playbackRate": 1,
                    "gain": 1,
                    "fade": { "microFadeSeconds": 0 }
                }
            }
        ])),
        &samples,
        &mut LevainBankStore::default(),
        FRAMES,
        RATE,
    )
    .expect("a bacteria body carrying mod assignments renders offline")
}


/// Where a batch registers its bacteria body, and under which id.
pub(super) fn bacteria_registration(ops: &[GraphCommand]) -> (usize, usize) {
    ops.iter()
        .enumerate()
        .find_map(|(position, op)| match op {
            GraphCommand::AddDetachedEffect(effect_id, PluginCore::Bacteria(_), _) => {
                Some((position, *effect_id))
            }
            _ => None,
        })
        .expect("the batch registers a bacteria body")
}
