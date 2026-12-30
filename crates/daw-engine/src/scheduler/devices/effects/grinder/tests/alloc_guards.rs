//! Tests for the owned built-in body.

// @generated-imports-begin
use assert_no_alloc::assert_no_alloc;

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::ChainEntry;
use crate::timeline::ClipPlacement;
use crate::timeline::ClipPlayback;
use crate::timeline::DeviceKind;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// A hosted Grinder amplifies a callback without allocating.
///
/// The body is built outside the guard, where its cabinet convolution
/// rings, its neural-capture buffers and its pedal state are
/// legitimately allocated (ADR 0020), and it is registered and
/// spliced the way the mapper registers an insert — detached with no
/// note store, then placed on the chain — so what runs inside the
/// guard is the whole callback path a strip carrying the device
/// takes, not the body alone.
///
/// The patch drives the amp's gain well past unity so the ramp comes
/// out reshaped rather than merely scaled, because `process_block`
/// walks its whole per-sample path only while there is signal to
/// amplify: a guard around a silent render would abort on nothing and
/// prove nothing.
#[test]
fn a_grinder_body_processes_a_callback_without_allocating() {
    const FRAMES: usize = 512;

    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    let ramp: Vec<f32> = (0..FRAMES).map(|frame| frame as f32 + 1.0).collect();
    let patch = [
        (
            BuiltinParamName::parse("gain").expect("a well-shaped name"),
            8.0,
        ),
        (
            BuiltinParamName::parse("cabEnabled").expect("a well-shaped name"),
            1.0,
        ),
    ];
    let entry = ChainEntry {
        effect_id: 7,
        kind: DeviceKind::Effect,
    };
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    command_tx
        .push(GraphCommand::AddClip(
            1,
            TimelineClip::new(
                101,
                ramp.into(),
                [].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: FRAMES as u64,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::AddDetachedEffect(
            7,
            PluginCore::grinder_with_patch(48_000.0, &patch),
            None,
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry,
            index: 0,
            hold: entry.input_hold(),
        })
        .unwrap();
    command_tx
        .push(GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        })
        .unwrap();
    scheduler.update_graph();

    let mut left = [0.0_f32; FRAMES];
    let mut right = [0.0_f32; FRAMES];
    assert_no_alloc(|| {
        scheduler.process_block(&mut left, &mut right, FRAMES);
    });

    assert!(
        left.iter().any(|sample| *sample != 0.0),
        "the guarded callback rendered silence, so it covered no amplification"
    );
    assert!(
        left.iter()
            .zip(0..FRAMES)
            .any(|(sample, frame)| *sample != frame as f32 + 1.0),
        "the guarded callback returned its input, so the amp never ran"
    );
}
