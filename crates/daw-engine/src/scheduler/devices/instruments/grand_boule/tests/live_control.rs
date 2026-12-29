//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_RUN_FRAMES;
use crate::scheduler::tests::support::*;
use crate::transport_map::LoopRegion;
// @generated-imports-end

use super::*;

/// A loop wrap leaves the musician's foot on the damper, exactly as it
/// leaves their hands on the keys.
///
/// The seam strands a scheduled note-off, which is the whole reason a
/// stored note is released there. A pedal is neither scheduled nor
/// stranded, and no DAW lifts a pedal where a region starts again, so
/// `release_sounding_notes` never touches a controller for either
/// [`ReleaseScope`] — it only queues note-offs, and the wrap's seam
/// takes [`ReleaseScope::Stored`].
///
/// The key is let go under the damper before the first wrap, so the voice
/// is ringing on nothing but the pedal when the seam arrives. The
/// discriminating reference lifts the damper at the run the wrap's release
/// lands on, which is what a body that wrongly lifted the pedal there
/// would render.
#[test]
fn a_loop_wrap_leaves_the_grand_boule_damper_down() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 20;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const RUNS: usize = RENDERED / GRAND_BOULE_RUN_FRAMES;
    const RUNS_PER_CALLBACK: usize = CALLBACK / GRAND_BOULE_RUN_FRAMES;
    const NOTE: u8 = 60;
    /// A whole number of callbacks, so the seam lands on a block boundary
    /// and the instrument's runs stay on the 128-frame grid its reference
    /// walks.
    const LOOP_CALLBACKS: usize = 4;
    const LOOP_END: u64 = (LOOP_CALLBACKS * CALLBACK) as u64;
    /// Where the damper goes down and the key is let go, before the wrap.
    const PEDAL_CALLBACK: usize = 1;
    const PEDAL_RUN: usize = PEDAL_CALLBACK * RUNS_PER_CALLBACK;
    /// The wrap falls at the end of the last callback inside the region, so
    /// a release taken on the seam reaches the instrument from the next
    /// callback's first run.
    const SEAM_RUN: usize = LOOP_CALLBACKS * RUNS_PER_CALLBACK;
    /// Far enough past the seam that the window reads the pedal state
    /// rather than the seam's own transient.
    const TAIL: usize = (LOOP_CALLBACKS + 4) * CALLBACK;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let (hosted_left, hosted_right) =
        render_master_at_callback_heads(&mut harness, CALLBACK, CALLBACKS, |callback, harness| {
            if callback == PEDAL_CALLBACK {
                harness.send(pedal(CC_SUSTAIN, 127));
                harness.send(GraphCommand::SendMidiNote(
                    GRAND_BOULE_ID,
                    grand_boule_release(NOTE),
                ));
            }
        });

    let reference = |lifted_at_seam: bool| {
        render_grand_boule_reference(RUNS, move |run, instance| {
            if run == 0 {
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
            }
            if run == PEDAL_RUN {
                instance.set_sustain(127.0 / CONTROLLER_FULL_SCALE);
                assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
            }
            if lifted_at_seam && run == SEAM_RUN {
                instance.set_sustain(0.0);
            }
        })
    };
    let (held_left, held_right) = reference(false);
    let (wrap_lifted_left, _wrap_lifted_right) = reference(true);

    assert!(
        rms(&held_left[TAIL..]) > 0.0,
        "the damper was holding nothing past the seam, so the equality below proves nothing"
    );
    assert!(
        rms(&wrap_lifted_left[TAIL..]) < rms(&held_left[TAIL..]),
        "lifting the damper on the seam renders the same tail as leaving it down ({} against \
         {}), so the equality below cannot tell one from the other",
        rms(&wrap_lifted_left[TAIL..]),
        rms(&held_left[TAIL..])
    );
    assert_eq!(
        hosted_left, held_left,
        "the hosted left channel is not the signal a wrap that leaves the damper down renders"
    );
    assert_eq!(
        hosted_right, held_right,
        "the hosted right channel is not the signal a wrap that leaves the damper down renders"
    );
}

/// The hosted body renders exactly what the worklet's own driving of
/// [`GrandBouleInstance`] renders for a programme that sweeps the damper.
///
/// The sibling of
/// [`a_hosted_grand_boule_renders_the_worklet_samples_for_the_same_programme`]
/// for the pedal wire: the damper is pressed at one callback head mid-note,
/// taken to half at a second, and lifted at a third, all before the store's
/// note-off. The reference applies each position at
/// `callback * (CALLBACK / GRAND_BOULE_RUN_FRAMES)`, which is the run a
/// controller drained between callbacks lands on.
///
/// The half position is what makes this a continuous controller rather than
/// a switch: a body that latched CC64 at 64 would write full scale where the
/// reference writes `64/127`, and half pedalling — a pianist's whole
/// vocabulary of partial damping — would be unreachable.
#[test]
fn a_hosted_grand_boule_renders_the_worklet_samples_for_a_damper_sweep() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 16;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const RUNS: usize = RENDERED / GRAND_BOULE_RUN_FRAMES;
    const RUNS_PER_CALLBACK: usize = CALLBACK / GRAND_BOULE_RUN_FRAMES;
    const NOTE: u8 = 60;
    const PRESS_CALLBACK: usize = 2;
    const HALF_CALLBACK: usize = 4;
    const LIFT_CALLBACK: usize = 6;
    /// A run inside callback seven, past the lift and off a boundary.
    const RELEASE_RUN: usize = 15;
    const RELEASE_FRAME: u64 = (RELEASE_RUN * GRAND_BOULE_RUN_FRAMES) as u64;
    const HALF: u8 = 64;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    harness.send(schedule_phrase(
        GRAND_BOULE_ID,
        &[(0, NOTE, true), (RELEASE_FRAME, NOTE, false)],
    ));
    let (hosted_left, hosted_right) =
        render_master_at_callback_heads(&mut harness, CALLBACK, CALLBACKS, |callback, harness| {
            match callback {
                PRESS_CALLBACK => {
                    harness.send(pedal(CC_SUSTAIN, 127));
                }
                HALF_CALLBACK => {
                    harness.send(pedal(CC_SUSTAIN, HALF));
                }
                LIFT_CALLBACK => {
                    harness.send(pedal(CC_SUSTAIN, 0));
                }
                _ => {}
            }
        });

    let sweep = |positions: [f32; 3]| {
        render_grand_boule_reference(RUNS, move |run, instance| {
            if run == 0 {
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
            }
            for (callback, position) in [PRESS_CALLBACK, HALF_CALLBACK, LIFT_CALLBACK]
                .iter()
                .zip(positions)
            {
                if run == callback * RUNS_PER_CALLBACK {
                    instance.set_sustain(position);
                }
            }
            if run == RELEASE_RUN {
                assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
            }
        })
    };

    let (worklet_left, worklet_right) = sweep([
        127.0 / CONTROLLER_FULL_SCALE,
        f32::from(HALF) / CONTROLLER_FULL_SCALE,
        0.0,
    ]);
    let (latched_left, _latched_right) = sweep([
        127.0 / CONTROLLER_FULL_SCALE,
        127.0 / CONTROLLER_FULL_SCALE,
        0.0,
    ]);

    assert_ne!(
        worklet_left, latched_left,
        "half pedalling renders exactly what a fully pressed pedal renders, so the equality \
         below cannot tell a continuous controller from a latched one"
    );
    assert_eq!(
        hosted_left, worklet_left,
        "the hosted body's left channel is not the signal the worklet renders for this sweep"
    );
    assert_eq!(
        hosted_right, worklet_right,
        "the hosted body's right channel is not the signal the worklet renders for this sweep"
    );
}
