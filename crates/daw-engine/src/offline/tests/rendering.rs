use super::*;

fn renderer_with_clip_and_gain() -> OfflineRenderer {
    let mut renderer = OfflineRenderer::new(48_000.0, 16);
    for command in clip_and_gain_commands() {
        renderer.push(command).expect("the batch should fit");
    }
    renderer
}

#[test]
fn a_clip_through_a_gain_renders_the_expected_samples() {
    let mut renderer = OfflineRenderer::new(48_000.0, 16);
    for command in clip_and_gain_commands() {
        renderer.push(command).expect("the batch should fit");
    }

    let (left, right) = renderer.render(1024);

    // 0.5 material through a 0.5 fader: audibly nonzero and exactly the
    // product, because unity-rate playback is bit-exact by contract.
    assert!(left.iter().any(|sample| *sample != 0.0));
    assert_eq!(left[0], 0.25);
    assert_eq!(right[100], 0.25);
    assert_eq!(left[1023], 0.25);
}

#[test]
fn rendering_in_the_offline_block_size_equals_render() {
    let expected = renderer_with_clip_and_gain().render(2000);
    let actual = renderer_with_clip_and_gain()
        .render_in_blocks(2000, OFFLINE_BLOCK_FRAMES)
        .expect("the offline block size is valid");

    assert_eq!(actual, expected);
}

#[test]
fn a_zero_block_is_refused() {
    let result = renderer_with_clip_and_gain().render_in_blocks(512, 0);

    assert_eq!(result, Err(OfflineBlockError::ZeroBlock));
}

#[test]
fn a_block_above_the_callback_ceiling_is_refused() {
    let mut renderer = renderer_with_clip_and_gain();

    assert_eq!(
        renderer.render_in_blocks(512, MAX_CALLBACK_FRAMES + 1),
        Err(OfflineBlockError::BlockAboveCallbackCeiling {
            requested: MAX_CALLBACK_FRAMES + 1
        })
    );
    assert!(renderer.render_in_blocks(512, MAX_CALLBACK_FRAMES).is_ok());
}

#[test]
fn the_same_batch_renders_bit_identical_output_twice() {
    let render_once = || {
        let mut renderer = OfflineRenderer::new(48_000.0, 16);
        for command in clip_and_gain_commands() {
            renderer.push(command).expect("the batch should fit");
        }
        renderer.render(2048)
    };

    let (first_left, first_right) = render_once();
    let (second_left, second_right) = render_once();

    assert_eq!(first_left, second_left);
    assert_eq!(first_right, second_right);
}

#[test]
fn a_render_spanning_many_blocks_places_the_clip_on_its_absolute_frames() {
    let mut renderer = OfflineRenderer::new(48_000.0, 16);
    let placement = ClipPlacement {
        // Deliberately not block-aligned: the clip must enter mid-block.
        start_frame: OFFLINE_BLOCK_FRAMES as u64 + 3,
        source_offset_frames: 0,
        length_frames: 8,
    };
    renderer
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    renderer
        .push(GraphCommand::AddClip(
            1,
            TimelineClip::new(
                7,
                vec![1.0; 8].into(),
                [].into(),
                placement,
                ClipPlayback::at_gain(1.0),
            ),
        ))
        .unwrap();
    renderer
        .push(GraphCommand::SetTransport(playing_transport()))
        .unwrap();

    let (left, _right) = renderer.render(OFFLINE_BLOCK_FRAMES * 2);

    assert_eq!(left[OFFLINE_BLOCK_FRAMES + 2], 0.0);
    assert_eq!(left[OFFLINE_BLOCK_FRAMES + 3], 1.0);
    assert_eq!(left[OFFLINE_BLOCK_FRAMES + 10], 1.0);
    assert_eq!(left[OFFLINE_BLOCK_FRAMES + 11], 0.0);
}

/// The progress echo's two guarantees, driven synchronously: a fenced
/// batch counts only once it applied whole, and the playhead field is the
/// frame the last block reached — the pair the control-side ledger's
/// release law subtracts against.
#[test]
fn graph_progress_counts_fenced_batches_and_reports_the_playhead() {
    let mut renderer = OfflineRenderer::new(48_000.0, 16);
    assert_eq!(renderer.graph_progress(), GraphProgressSnapshot::default());

    let commands = clip_and_gain_commands();
    renderer
        .push(GraphCommand::BeginBatch {
            commands: commands.len(),
        })
        .expect("the fence fits");
    for command in commands {
        renderer.push(command).expect("the batch fits");
    }

    // Nothing counted before a block drains the ring.
    assert_eq!(renderer.graph_progress().batches_applied, 0);

    renderer.render(OFFLINE_BLOCK_FRAMES * 2);

    let progress = renderer.graph_progress();
    assert_eq!(progress.batches_applied, 1);
    assert_eq!(progress.playhead_frame, OFFLINE_BLOCK_FRAMES as u64 * 2);

    // A loose (unfenced) command is not a batch and must not advance the
    // batch horizon the ledger numbers against.
    renderer
        .push(GraphCommand::SeekFrames(0))
        .expect("the loose command fits");
    renderer.render(OFFLINE_BLOCK_FRAMES);
    assert_eq!(renderer.graph_progress().batches_applied, 1);
}

/// Mutation: remove the `FlushDenormals` guard at the top of
/// `OfflineRenderer::render_blocks` — the reading inside the plugin loses the
/// bits.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
#[test]
fn an_offline_render_flushes_denormals_and_restores_the_thread_register() {
    use crate::float_mode::test_support::{
        clear_flush_bits, control_bits, control_register_probe, read_control, write, FLUSH,
    };

    let original = clear_flush_bits();
    let before = read_control();
    let mut renderer = OfflineRenderer::new(48_000.0, 4);
    let (probe, readings) = control_register_probe();
    renderer
        .push(GraphCommand::AddPlugin(3, Box::new(probe), None))
        .expect("the batch should fit");
    renderer
        .push(GraphCommand::SetTransport(playing_transport()))
        .expect("the batch should fit");

    renderer.render(OFFLINE_BLOCK_FRAMES * 2);

    assert!(
        readings.calls() > 0,
        "the probe must have processed a block"
    );
    assert_eq!(
        control_bits(readings.last_seen()),
        before | FLUSH,
        "the plugin must process with only the flush bits added to the prior control value"
    );
    assert_eq!(
        read_control(),
        before,
        "the render restores the thread's control register"
    );
    drop(renderer);
    write(original);
}

struct PassThrough;

impl crate::plugin_slot::NativePlugin for PassThrough {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

    fn name(&self) -> &str {
        "pass-through"
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}

/// Mutation: drop the admission in `push` — the registration past the
/// table is accepted and the callback drops it.
#[test]
fn a_registration_past_the_effect_table_is_refused_at_the_push() {
    let mut renderer = OfflineRenderer::new(48_000.0, EFFECT_TABLE_CAPACITY + 2);
    for id in 0..EFFECT_TABLE_CAPACITY {
        renderer
            .push(GraphCommand::AddPlugin(id, Box::new(PassThrough), None))
            .expect("the table holds its capacity");
    }

    let refusal = renderer
        .push(GraphCommand::AddPlugin(
            EFFECT_TABLE_CAPACITY,
            Box::new(PassThrough),
            None,
        ))
        .expect_err("one past the table must refuse");

    assert_eq!(refusal, OfflineCommandError::EffectTableFull);
    assert_eq!(
        refusal.to_string(),
        format!(
            "effect-table-full: the offline render already holds its maximum of \
             {EFFECT_TABLE_CAPACITY} native devices and plugins"
        )
    );
    assert_eq!(
        OfflineCommandError::QueueFull.to_string(),
        "Offline command queue full"
    );
    renderer
        .push(GraphCommand::RemovePlugin(0))
        .expect("a removal frees a slot");
    renderer
        .push(GraphCommand::AddPlugin(
            EFFECT_TABLE_CAPACITY,
            Box::new(PassThrough),
            None,
        ))
        .expect("the freed slot admits one more");
}

/// Records the `num_samples` of every block the engine hands it.
struct BlockProbe {
    blocks: std::sync::Arc<std::sync::Mutex<Vec<usize>>>,
}

impl crate::plugin_slot::NativePlugin for BlockProbe {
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

/// Mutation: pass `OFFLINE_BLOCK_FRAMES` instead of `block_frames` to
/// `render_blocks` in `render_in_blocks` — the plugin sees one 100-frame
/// block.
#[test]
fn render_in_blocks_hands_the_graph_blocks_of_the_requested_size() {
    let blocks = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut renderer = OfflineRenderer::new(48_000.0, 4);
    renderer
        .push(GraphCommand::AddPlugin(
            3,
            Box::new(BlockProbe {
                blocks: blocks.clone(),
            }),
            None,
        ))
        .expect("the batch should fit");
    renderer
        .push(GraphCommand::SetTransport(playing_transport()))
        .expect("the batch should fit");

    renderer
        .render_in_blocks(100, 37)
        .expect("37 is a legal block size");

    assert_eq!(*blocks.lock().expect("the render returned"), [37, 37, 26]);
}

#[test]
fn an_empty_renderer_renders_silence_and_drops_cleanly() {
    let mut renderer = OfflineRenderer::new(48_000.0, 4);

    let (left, right) = renderer.render(1000);

    assert!(left.iter().all(|sample| *sample == 0.0));
    assert!(right.iter().all(|sample| *sample == 0.0));
    drop(renderer);
}

#[test]
fn render_block_into_refuses_zero_length_slices() {
    let mut renderer = renderer_with_clip_and_gain();
    let mut left = [];
    let mut right = [];

    assert_eq!(
        renderer.render_block_into(&mut left, &mut right),
        Err(OfflineBlockError::ZeroBlock)
    );
}

#[test]
fn render_block_into_refuses_slices_above_callback_ceiling() {
    let mut renderer = renderer_with_clip_and_gain();
    let mut left = vec![0.0f32; MAX_CALLBACK_FRAMES + 1];
    let mut right = vec![0.0f32; MAX_CALLBACK_FRAMES + 1];

    assert_eq!(
        renderer.render_block_into(&mut left, &mut right),
        Err(OfflineBlockError::BlockAboveCallbackCeiling {
            requested: MAX_CALLBACK_FRAMES + 1,
        })
    );
}

#[test]
fn render_block_into_matches_render_in_blocks_bit_for_bit() {
    const TOTAL_FRAMES: usize = 1024;
    const BLOCK_FRAMES: usize = 137;

    let expected = renderer_with_clip_and_gain()
        .render_in_blocks(TOTAL_FRAMES, BLOCK_FRAMES)
        .expect("137 is a legal block size");

    let mut renderer = renderer_with_clip_and_gain();
    let mut actual_left = vec![0.0f32; TOTAL_FRAMES];
    let mut actual_right = vec![0.0f32; TOTAL_FRAMES];
    let mut offset = 0;
    while offset < TOTAL_FRAMES {
        let end = (offset + BLOCK_FRAMES).min(TOTAL_FRAMES);
        renderer
            .render_block_into(
                &mut actual_left[offset..end],
                &mut actual_right[offset..end],
            )
            .expect("each slice is within the callback ceiling");
        offset = end;
    }

    assert!(actual_left.iter().any(|sample| *sample != 0.0));
    assert_eq!((actual_left, actual_right), expected);
}
