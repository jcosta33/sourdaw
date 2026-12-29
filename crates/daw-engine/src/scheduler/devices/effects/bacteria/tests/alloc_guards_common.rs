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

/// The rate every Bacteria guard below builds its body at, and the
/// rate the burst material is written against — a multi-effect's
/// filters, crossover corners, grain sizes and codec frames are all
/// derived from it, so a body and a signal built at different rates
/// would not be the pair the guard means to run.
pub(in crate::scheduler) const BACTERIA_GUARD_RATE: f32 = 48_000.0;

/// `DistortionMode::from_index`'s Smudge arm
/// (`crates/daw-dsp/src/bacteria/distortion.rs`), the one mode with an
/// overlap-add transform behind it — so a guard naming it covers the
/// analysis path the other seven modes do not have.
pub(in crate::scheduler) const BACTERIA_SMUDGE_MODE: f32 = 7.0;

/// Engine-spelled Bacteria names in the carrier a patch and a
/// `SetParam` both travel in.
///
/// Built here, outside every guard, because [`BuiltinParamName::parse`]
/// is a copy into a fixed buffer and the `Vec` that holds the results
/// is not: a name parsed inside a guard would be the allocation the
/// guard exists to catch rather than anything the body did.
pub(in crate::scheduler) fn bacteria_guard_writes(
    entries: &[(&str, f32)],
) -> Vec<(BuiltinParamName, f32)> {
    entries
        .iter()
        .map(|(name, value)| {
            (
                BuiltinParamName::parse(name)
                    .expect("the fixture spells a well-shaped parameter name"),
                *value,
            )
        })
        .collect()
}

/// A decaying two-partial burst inside unity, `frames` long.
///
/// Bounded on purpose: the patches below drive a waveshaper, a lo-fi
/// codec and a convolver, and the bare index ramp the guards above
/// feed their amp and limiter would saturate all three into a constant
/// where a signal inside unity walks their whole curves.
pub(in crate::scheduler) fn bacteria_guard_material(frames: usize) -> Vec<f32> {
    (0..frames)
        .map(|frame| {
            let t = frame as f32 / BACTERIA_GUARD_RATE;
            let decay = (-2.0 * t).exp();
            let fundamental = (2.0 * std::f32::consts::PI * 220.0 * t).sin();
            let partial = 0.5 * (2.0 * std::f32::consts::PI * 1_100.0 * t).sin();
            decay * (fundamental + partial) / 3.0
        })
        .collect()
}

/// Splice a hosted Bacteria carrying `patch` onto a fresh track and
/// render `material.len()` frames of it, `FRAMES` at a time, inside
/// an allocation guard.
///
/// The body is built outside the guard, where its band chains, STFT
/// and Smudge workspaces, granular rings, codec frames and the
/// convolution response the patch loads are legitimately allocated
/// (ADR 0020), and it is registered and spliced the way the mapper
/// registers an insert — detached with no note store, then placed on
/// the chain — so what runs inside the guard is the whole callback
/// path a strip carrying the device takes, not the body alone.
///
/// Every callback is inside the guard, the first one included: a
/// warm-up run outside it would be exactly where a lazily sized
/// buffer grew.
pub(in crate::scheduler) fn render_bacteria_patch(
    patch: &[(BuiltinParamName, f32)],
    material: &[f32],
) -> Vec<f32> {
    const FRAMES: usize = 512;
    let frame_total = material.len();
    assert!(
        frame_total.is_multiple_of(FRAMES),
        "the fixture material must be a whole number of callbacks"
    );
    let callbacks = frame_total / FRAMES;

    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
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
                material.to_vec().into(),
                [].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: frame_total as u64,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::AddDetachedEffect(
            7,
            PluginCore::bacteria_with_patch(BACTERIA_GUARD_RATE, patch, &[]),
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
    // Sized outside the guard: the whole render has to be kept to
    // assert against, and a `Vec` grown inside would be an allocation
    // the test performed rather than the callback.
    let mut rendered = vec![0.0_f32; frame_total];
    assert_no_alloc(|| {
        for callback in 0..callbacks {
            scheduler.process_block(&mut left, &mut right, FRAMES);
            rendered[callback * FRAMES..(callback + 1) * FRAMES].copy_from_slice(&left);
        }
    });
    rendered
}
