use super::decode_interleaved_stereo;
use crate::block_on_test;
use crate::commands::graph::offline::renderer::settle_offline_head;
use crate::commands::graph::offline::{OfflineRenderHead, OfflineRenderRequest};
use crate::commands::graph::tests::support::{strip_with_device, track_strip};
use crate::commands::graph::{
    begin_graph_offline_with, next_graph_offline_section, register_timeline_sample,
    render_graph_offline, OFFLINE_SECTION_FRAMES,
};
use crate::commands::offline_plugins::OfflinePluginSeams;
use crate::host::plugin_window::NoWindowHost;
use crate::host::ui_thread::UiThread;
use crate::state::AppState;
use daw_engine::offline::OfflineRenderer;
use daw_engine::scheduler::GraphCommand;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

// ── The sectioned native render ─────────────────────────────────────

static SECTIONED_TEST_RENDER: AtomicUsize = AtomicUsize::new(0);

fn sectioned_test_render_id() -> String {
    format!(
        "sectioned-test-{}",
        SECTIONED_TEST_RENDER.fetch_add(1, Ordering::Relaxed)
    )
}

/// Render a batch through the retained sectioned session, pulling until
/// the requested output is whole. An empty section is progress while the
/// compensation head is still being consumed.
fn render_sectioned_bytes(
    state: &AppState,
    batch: Value,
    frames: u32,
    sample_rate: f64,
    head: OfflineRenderHead,
) -> Result<Vec<u8>, String> {
    let render_id = sectioned_test_render_id();
    block_on_test(async {
        begin_graph_offline_with(
            batch,
            OfflineRenderRequest {
                frames,
                sample_rate,
                head,
            },
            render_id.clone(),
            Arc::new(NoWindowHost) as Arc<dyn UiThread>,
            state,
            &OfflinePluginSeams::production(),
        )
        .await
        .map_err(|refusal| refusal.to_string())?;

        let expected = frames as usize * 2 * 4;
        let mut bytes = Vec::with_capacity(expected);
        while bytes.len() < expected {
            match next_graph_offline_section(render_id.clone(), state).await {
                Ok(section) => bytes.extend_from_slice(&section),
                Err(refusal) => return Err(refusal),
            }
        }
        Ok(bytes)
    })
}

/// Compare two interleaved stereo prints by frame, naming the first
/// disagreement instead of dumping the whole programme.
fn assert_prints_equal(actual: &[u8], expected: &[u8], what: &str) {
    assert_eq!(actual.len(), expected.len(), "{what}: lengths differ");
    for (frame, (actual, expected)) in actual
        .as_chunks::<8>()
        .0
        .iter()
        .zip(expected.as_chunks::<8>().0.iter())
        .enumerate()
    {
        if actual != expected {
            let actual_left = f32::from_le_bytes([actual[0], actual[1], actual[2], actual[3]]);
            let actual_right = f32::from_le_bytes([actual[4], actual[5], actual[6], actual[7]]);
            let expected_left =
                f32::from_le_bytes([expected[0], expected[1], expected[2], expected[3]]);
            let expected_right =
                f32::from_le_bytes([expected[4], expected[5], expected[6], expected[7]]);
            panic!(
                "{what}: frame {frame} differs: sectioned {actual_left}/{actual_right}, \
                 one-shot {expected_left}/{expected_right}"
            );
        }
    }
}

/// A sample whose two channels vary every frame, so a section boundary
/// landing off by one frame shows in the comparison.
fn register_varying_sample(state: &AppState, source_id: &str, frames: usize) {
    let mut bytes = Vec::with_capacity(frames * 2 * 4);
    for frame in 0..frames {
        let phase = (frame % 257) as f32 / 257.0;
        let left = 0.25 + phase * 0.5;
        let right = -(0.25 + phase * 0.25);
        bytes.extend_from_slice(&left.to_le_bytes());
        bytes.extend_from_slice(&right.to_le_bytes());
    }
    block_on_test(register_timeline_sample(
        source_id.to_string(),
        48_000.0,
        2,
        bytes,
        state,
    ))
    .expect("register varying sample");
}

fn clip_of_frames(track_id: &str, clip_id: &str, source_id: &str, frames: usize) -> Value {
    json!({
        "kind": "schedule-clip",
        "playback": {
            "trackId": track_id,
            "clipId": clip_id,
            "source": { "kind": "sample", "sourceId": source_id },
            "startTime": 0.0,
            "sourceOffsetSeconds": 0.0,
            "durationSeconds": frames as f64 / 48_000.0,
            "gain": 1.0,
            "playbackRate": 1.0,
            "fade": { "microFadeSeconds": 0.0 }
        }
    })
}

/// A sustained clip crossing one section boundary and ending inside the
/// next section prints sample-for-sample what the one-shot render prints.
#[test]
fn a_sectioned_print_matches_the_one_shot_print_across_a_section_boundary() {
    let state = AppState::default();
    let frames = OFFLINE_SECTION_FRAMES + 777;
    register_varying_sample(&state, "src-section-ramp", frames);
    let batch_json = json!({
        "schemaVersion": 1,
        "commands": [
            track_strip("t1"),
            clip_of_frames("t1", "c1", "src-section-ramp", frames)
        ]
    });

    let one_shot = block_on_test(render_graph_offline(
        batch_json.clone(),
        frames as u32,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("the one-shot print renders");

    let sectioned = render_sectioned_bytes(
        &state,
        batch_json,
        frames as u32,
        48_000.0,
        OfflineRenderHead::EngineFrameZero,
    )
    .expect("the sectioned print renders");

    assert_eq!(sectioned.len(), frames * 2 * 4);
    assert_prints_equal(
        &sectioned,
        &one_shot,
        "the sectioned print must be the one-shot print, sample for sample",
    );

    let (left, _) = decode_interleaved_stereo(&sectioned);
    assert!(
        left[OFFLINE_SECTION_FRAMES] != 0.0,
        "the clip sounds on the first frame after the section boundary"
    );
    assert!(
        left[frames - 1] != 0.0,
        "the clip sounds through its last frame"
    );
}

/// A built-in effect with a tail: the clip ends inside the first section,
/// and the effect's tail rings across the boundary into the second. The
/// sectioned print must carry that ringing tail exactly like one-shot.
#[test]
fn a_sectioned_print_carries_a_builtin_effects_tail_across_the_boundary() {
    let state = AppState::default();
    let section_frames = OFFLINE_SECTION_FRAMES;
    let frames = section_frames + 8_192;
    let clip_frames = section_frames - 1_024;

    let mut bytes = Vec::with_capacity(clip_frames * 2 * 4);
    for frame in 0..clip_frames {
        let sample = 0.5 * (2.0 * std::f32::consts::PI * 220.0 * frame as f32 / 48_000.0).sin();
        bytes.extend_from_slice(&sample.to_le_bytes());
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    block_on_test(register_timeline_sample(
        "src-sustained-tone".to_string(),
        48_000.0,
        2,
        bytes,
        &state,
    ))
    .expect("register sustained tone");

    let mut commands = strip_with_device("d-oven", "dutch-oven", json!({}));
    commands
        .as_array_mut()
        .expect("a strip with its device")
        .push(clip_of_frames(
            "t1",
            "c1",
            "src-sustained-tone",
            clip_frames,
        ));
    let batch_json = json!({ "schemaVersion": 1, "commands": commands });

    let one_shot = block_on_test(render_graph_offline(
        batch_json.clone(),
        frames as u32,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("the one-shot print renders");

    let sectioned = render_sectioned_bytes(
        &state,
        batch_json,
        frames as u32,
        48_000.0,
        OfflineRenderHead::EngineFrameZero,
    )
    .expect("the sectioned print renders");

    assert_prints_equal(
        &sectioned,
        &one_shot,
        "the sectioned print must be the one-shot print, sample for sample",
    );
    let (left, _) = decode_interleaved_stereo(&sectioned);
    assert!(
        left[..clip_frames].iter().any(|sample| *sample != 0.0),
        "the tone reaches the effect"
    );
    assert!(
        left[section_frames..].iter().any(|sample| *sample != 0.0),
        "the effect's tail rings on past the section boundary"
    );
}

/// A plugin that records the `num_samples` of every block handed to it.
struct BlockProbe {
    blocks: Arc<Mutex<Vec<usize>>>,
}

impl daw_engine::plugin_slot::NativePlugin for BlockProbe {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], num_samples: usize) {
        self.blocks
            .lock()
            .expect("only the render thread writes")
            .push(num_samples);
    }

    fn name(&self) -> &str {
        "block-probe"
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}

/// Drive one renderer through `render_controlled_into` in the named calls
/// and answer the block sizes its plugin saw.
fn probe_block_sequence(total: usize, chunks: &[usize]) -> Vec<usize> {
    let blocks = Arc::new(Mutex::new(Vec::new()));
    let mut renderer = OfflineRenderer::new(48_000.0, 4);
    renderer
        .push(GraphCommand::AddPlugin(
            3,
            Box::new(BlockProbe {
                blocks: Arc::clone(&blocks),
            }),
            None,
        ))
        .expect("the probe fits");
    renderer
        .push(GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        })
        .expect("the transport fits");

    let control = daw_engine::offline::OfflineRenderControl::default();
    let mut left = vec![0.0f32; total];
    let mut right = vec![0.0f32; total];
    let mut offset = 0;
    for &chunk in chunks {
        left[offset..offset + chunk].fill(0.0);
        right[offset..offset + chunk].fill(0.0);
        renderer
            .render_controlled_into(
                &mut left[offset..offset + chunk],
                &mut right[offset..offset + chunk],
                &control,
            )
            .expect("the probe control is never cancelled");
        offset += chunk;
    }
    assert_eq!(offset, total, "the chunks cover the programme");
    let seen = blocks.lock().expect("the render returned").clone();
    seen
}

/// The session's control seam, `render_controlled_into`, hands the graph
/// the same block grain in section-sized calls as in one whole-programme
/// call: every block is 512 frames, the final partial block is 265, and a
/// section boundary never splits or resumes a block.
#[test]
fn sectioned_control_calls_hand_the_graph_the_same_block_sequence_as_one_call() {
    let total = OFFLINE_SECTION_FRAMES * 2 + 777;
    let mut expected = vec![daw_engine::offline::OFFLINE_BLOCK_FRAMES; total / 512];
    let final_partial = total % 512;
    expected.push(final_partial);
    assert_eq!(final_partial, 265, "the programme ends on a partial block");

    let one_shot = probe_block_sequence(total, &[total]);
    let sectioned = probe_block_sequence(
        total,
        &[
            OFFLINE_SECTION_FRAMES,
            OFFLINE_SECTION_FRAMES,
            total - 2 * OFFLINE_SECTION_FRAMES,
        ],
    );

    assert_eq!(one_shot, expected);
    assert_eq!(sectioned, one_shot);
}

/// An automation write late in the second section lands identically in
/// the one-shot and sectioned prints: the sustained material keeps unity
/// through the first section, and the fader's step to 0.5 applies in the
/// second without the section boundary resetting or losing the lane.
#[test]
fn a_fader_step_crossing_a_section_boundary_lands_identically() {
    let state = AppState::default();
    let frames = OFFLINE_SECTION_FRAMES + 4_096;
    let step_frame = OFFLINE_SECTION_FRAMES + 1_024;
    let mut bytes = Vec::with_capacity(frames * 2 * 4);
    for _ in 0..frames {
        bytes.extend_from_slice(&1.0f32.to_le_bytes());
        bytes.extend_from_slice(&0.5f32.to_le_bytes());
    }
    block_on_test(register_timeline_sample(
        "src-section-fader".to_string(),
        48_000.0,
        2,
        bytes,
        &state,
    ))
    .expect("register the sustained stereo sample");
    let batch_json = json!({
        "schemaVersion": 1,
        "commands": [
            track_strip("t1"),
            clip_of_frames("t1", "c1", "src-section-fader", frames),
            {
                "kind": "write-parameter",
                "target": { "kind": "track-fader", "trackId": "t1" },
                "write": {
                    "shape": "step",
                    "value": 0.5,
                    "time": step_frame as f64 / 48_000.0
                }
            }
        ]
    });

    let one_shot = block_on_test(render_graph_offline(
        batch_json.clone(),
        frames as u32,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("the one-shot print renders");
    let sectioned = render_sectioned_bytes(
        &state,
        batch_json,
        frames as u32,
        48_000.0,
        OfflineRenderHead::EngineFrameZero,
    )
    .expect("the sectioned print renders");

    assert_prints_equal(
        &sectioned,
        &one_shot,
        "the fader step must land identically through the section boundary",
    );
    let (left, right) = decode_interleaved_stereo(&sectioned);
    assert_eq!(left[OFFLINE_SECTION_FRAMES], 1.0, "unity before the step");
    assert_eq!(right[OFFLINE_SECTION_FRAMES], 0.5, "unity before the step");
    assert_eq!(left[step_frame + 1_024], 0.5, "the step applied after it");
    assert_eq!(right[step_frame + 1_024], 0.25, "the step applied after it");
}

/// A no-head request is the engine's frame zero and settles no
/// compensation head: the shipped one-shot path therefore renders exactly
/// its requested frames with no extra head span.
#[test]
fn a_no_head_request_is_engine_frame_zero_and_settles_no_head() {
    assert_eq!(
        OfflineRenderHead::from_request(None),
        OfflineRenderHead::EngineFrameZero
    );
    assert_eq!(
        OfflineRenderHead::from_request(Some(false)),
        OfflineRenderHead::EngineFrameZero
    );
    let mut renderer = OfflineRenderer::new(48_000.0, 4);
    assert_eq!(
        settle_offline_head(&mut renderer, OfflineRenderHead::EngineFrameZero),
        0,
        "the engine-frame-zero arm renders no compensation head"
    );
}
