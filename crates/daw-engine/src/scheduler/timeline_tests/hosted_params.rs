//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use super::support::*;
use crate::midi::note_store::MidiNoteStore;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::DeviceParam;
use crate::timeline::DeviceParamTarget;
use crate::transport_map::LoopRegion;
// @generated-imports-end

/// A hosted stamp reaches the plugin at the sample that renders its frame,
/// measured from the head of the block it lands in. Several points for one
/// parameter inside one block all arrive, in stamp order, interleaved with
/// the other parameter's point by frame. Landing them all at the block head
/// — the block-granular contract this replaces — moves a point up to a
/// buffer early and collapses a ramp onto its last value.
#[test]
fn a_hosted_stamp_reaches_the_plugin_at_the_offset_of_its_frame() {
    let mut harness = Harness::new(32);
    harness.playing();
    let offsets = hosted_on_a_track(&mut harness, 3);
    automate_hosted(&mut harness, 3, 4, 0.2, 10);
    automate_hosted(&mut harness, 3, 7, 0.5, 100);
    automate_hosted(&mut harness, 3, 4, 0.8, 200);
    automate_hosted(&mut harness, 3, 4, 0.6, 256 + 30);

    harness.render(256);
    assert_eq!(
        *offsets.lock().expect("the offset log"),
        vec![(4, 0.2, 10), (7, 0.5, 100), (4, 0.8, 200)],
        "every point of the block reaches the plugin at its own frame, in frame order"
    );

    harness.render(256);
    assert_eq!(
        offsets.lock().expect("the offset log")[3..],
        [(4, 0.6, 30)],
        "the offset is measured from the head of the block that renders the \
         frame, not from the start of the timeline"
    );
}

/// Across a loop seam a stamp belongs to the span that renders its frame.
/// A callback that straddles the seam lands a stamp just ahead of the seam
/// inside its first span, and once the playhead has wrapped, a stamp the
/// producer re-arms for the next pass is measured from the wrapped
/// playhead — not from the absolute frames the transport has walked.
#[test]
fn a_hosted_stamp_is_measured_from_the_span_that_renders_it_across_a_loop_seam() {
    const LOOP_END: u64 = 1_024;
    const CALLBACK: usize = 384;

    let mut harness = Harness::new(32);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.playing();
    let offsets = hosted_on_a_track(&mut harness, 3);
    harness.render(CALLBACK);
    harness.render(CALLBACK);

    // The third callback renders 768..1024 and wraps onto 0..128.
    automate_hosted(&mut harness, 3, 4, 0.3, 1_000);
    harness.render(CALLBACK);
    assert_eq!(
        *offsets.lock().expect("the offset log"),
        vec![(4, 0.3, 1_000 - 768)],
        "the stamp ahead of the seam lands inside the span before it"
    );

    // The playhead now stands at 128 of the next pass.
    automate_hosted(&mut harness, 3, 4, 0.9, 200);
    harness.render(CALLBACK);
    assert_eq!(
        offsets.lock().expect("the offset log")[1..],
        [(4, 0.9, 200 - 128)],
        "a stamp on the next pass is measured from the wrapped playhead"
    );
}

/// A stamp due while the device is bypassed is discarded, and the block
/// after the bypass ends lands its own stamp at that block's offset: the
/// discarded write is not delivered late at the head of the next block,
/// and the next write is not moved to the head either.
#[test]
fn a_hosted_stamp_after_a_bypassed_block_lands_at_its_own_offset() {
    let mut harness = Harness::new(32);
    harness.playing();
    let offsets = hosted_on_a_track(&mut harness, 3);
    harness.send(GraphCommand::SetBypass(3, true));
    automate_hosted(&mut harness, 3, 4, 0.1, 100);
    automate_hosted(&mut harness, 3, 4, 0.7, 256 + 40);

    harness.render(256);
    harness.send(GraphCommand::SetBypass(3, false));
    harness.render(256);

    assert_eq!(
        *offsets.lock().expect("the offset log"),
        vec![(4, 0.7, 40)],
        "only the stamp the un-bypassed block renders arrives, at its own frame"
    );
}

/// A hosted stamp is measured from where the block its device is handed
/// begins. A span after a loop seam begins `SPAN_OFFSET` frames into the
/// callback; a master insert, handed the whole callback in one block,
/// takes that offset into its stamp and a track device does not.
///
/// Driven through `apply_due_device_params` because no callback can place
/// a due stamp in a span after the seam: a stamp the playhead has passed
/// is already popped by the span before it, at that span's own head.
const SPAN_OFFSET: usize = 256;

#[test]
fn a_hosted_stamp_on_a_master_insert_is_measured_from_the_callback() {
    let mut harness = Harness::new(32);
    harness.playing();
    let (plugin, _queued, offsets) = offset_recording_plugin(true);
    harness.send(GraphCommand::AddPlugin(
        3,
        plugin,
        Some(MidiNoteStore::new()),
    ));
    automate_hosted(&mut harness, 3, 4, 0.6, 40);

    harness
        .scheduler
        .apply_due_device_params(0, 128, SPAN_OFFSET);

    assert_eq!(
        *offsets.lock().expect("the offset log"),
        vec![(4, 0.6, SPAN_OFFSET as u32 + 40)],
        "the master insert's block began at the callback, so the span's \
         offset is part of the stamp"
    );
}

#[test]
fn a_hosted_stamp_on_a_track_device_is_measured_from_its_span() {
    let mut harness = Harness::new(32);
    harness.playing();
    let offsets = hosted_on_a_track(&mut harness, 3);
    automate_hosted(&mut harness, 3, 4, 0.6, 40);

    harness
        .scheduler
        .apply_due_device_params(0, 128, SPAN_OFFSET);

    assert_eq!(
        *offsets.lock().expect("the offset log"),
        vec![(4, 0.6, 40)],
        "a track device is handed each span on its own, so the span's \
         offset in the callback is not part of the stamp"
    );
}

/// The other side of the asymmetry, and the reason the discard is matched
/// on the target rather than taken before the match: a knead engine holds
/// its parameters in its own struct, written straight through here, so a
/// bypassed one still takes the stamp and is already current when the user
/// un-bypasses it. Gate this arm on the same condition the hosted arm uses
/// and the parameter silently keeps its old value instead.
#[test]
fn a_builtin_stamp_still_applies_while_the_effect_is_bypassed() {
    let mut harness = Harness::new(16);
    harness.playing();
    harness.send(GraphCommand::AddEffect(7, knead_instance(), None));
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
        value: 5.0,
        at_frame: 6,
    });

    harness.render(4);
    match &harness.scheduler.effects[0].instance {
        PluginCore::Knead(engine) => assert_eq!(
            engine.shift_semitones, 0.0,
            "a change stamped ahead of the playhead must not land early, \
             bypassed or not"
        ),
        _ => panic!("expected the knead effect"),
    }

    harness.render(4);
    match &harness.scheduler.effects[0].instance {
        PluginCore::Knead(engine) => assert_eq!(
            engine.shift_semitones, 5.0,
            "a built-in takes its stamp while bypassed: the value must be \
             current the moment the effect is un-bypassed"
        ),
        _ => panic!("expected the knead effect"),
    }
    assert_eq!(
        harness
            .scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unmapped_set_param_calls,
        0,
        "a stamp the built-in applied is not an unmapped call"
    );
}
