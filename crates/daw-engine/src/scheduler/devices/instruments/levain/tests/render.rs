//! Tests for the owned built-in body.

// @generated-imports-begin
// @generated-imports-end

use super::*;

/// The body renders exactly what the instrument it wraps renders, run by
/// run, for the same strike and the same release.
///
/// This is the whole claim of the body's process path: the split into runs,
/// the note and channel a strike addresses, the velocity scale it carries
/// on, the release reaching `note_off_on_channel`, and the sum into the
/// pair.
///
/// The release is stamped at frame 1500, inside run 11, and the reference
/// lifts the key at the head of that same run. A body that delivered every
/// event at the head of the callback would release at run 0 and render a
/// note that barely sounded, so the run split is observed rather than
/// assumed.
///
/// The two assertions beside the equalities refuse a vacuous pass: a silent
/// render matches a silent reference, and a render whose channels are equal
/// would match a reference that had copied one channel into both — which is
/// the live hazard here, because the instrument publishes its two channels
/// through two pointers and a body reading the left one twice would
/// otherwise pass.
#[test]
fn a_levain_body_renders_what_the_instance_renders_run_by_run() {
    /// The floor the reference's peak must clear. A sample played at unity
    /// through a velocity of 100 stands far above this, so a fixture that
    /// silently failed to load its bank is caught here rather than passing
    /// an equality of two silences.
    const AUDIBLE: f32 = 0.05;

    let events = [
        levain_hit(LEVAIN_SPEC_NOTE, 0, 0),
        levain_release(LEVAIN_SPEC_NOTE, 0, LEVAIN_RELEASE_FRAME),
    ];
    let mut body = levain_body(&[]);
    let (body_left, body_right) = levain_render(&mut body, LEVAIN_PARITY_FRAMES, &events);

    let (instance_left, instance_right) =
        render_levain_reference(LEVAIN_PARITY_FRAMES, |run, instance| {
            if run == 0 {
                instance.note_on_with_channel(LEVAIN_SPEC_NOTE, LEVAIN_SPEC_VELOCITY, 0);
            }
            if run == LEVAIN_RELEASE_RUN {
                instance.note_off_on_channel(LEVAIN_SPEC_NOTE, 0);
            }
        });

    assert_eq!(
        body_left, instance_left,
        "the body's left channel is not what the instrument renders for the same strike and \
         release"
    );
    assert_eq!(
        body_right, instance_right,
        "the body's right channel is not what the instrument renders for the same strike and \
         release"
    );
    assert!(
        levain_peak(&instance_left).max(levain_peak(&instance_right)) > AUDIBLE,
        "the reference rendered near silence, so the equalities above say nothing"
    );
    assert_ne!(
        body_left, body_right,
        "the two channels are identical, so the fixture's panned mic never moved and a body \
         that read one channel twice would pass"
    );
}

/// A strike carrying an articulation sounds that articulation, through the
/// instrument's own articulated door.
///
/// A body that dropped the id would still sound: the plain door plays
/// whatever articulation the channel was last left on, so the failure is an
/// audibly wrong sound rather than silence. That is what the inequality
/// against the plain render refuses — it fails if the tagged zone is
/// unreachable, or if both doors resolve to the same zone, and with it the
/// two equalities say nothing.
#[test]
fn a_levain_body_sounds_the_articulation_its_note_carries() {
    let mut strike = levain_hit(LEVAIN_SPEC_NOTE, 0, 0);
    strike.articulation_id = Some(LEVAIN_SPEC_ARTICULATION);
    let mut body = levain_body(&[]);
    let (body_left, body_right) = levain_render(&mut body, LEVAIN_PARITY_FRAMES, &[strike]);

    let (articulated_left, articulated_right) =
        render_levain_reference(LEVAIN_PARITY_FRAMES, |run, instance| {
            if run == 0 {
                instance.note_on_with_channel_and_articulation(
                    LEVAIN_SPEC_NOTE,
                    LEVAIN_SPEC_VELOCITY,
                    0,
                    LEVAIN_SPEC_ARTICULATION,
                );
            }
        });
    let (plain_left, _) = render_levain_reference(LEVAIN_PARITY_FRAMES, |run, instance| {
        if run == 0 {
            instance.note_on_with_channel(LEVAIN_SPEC_NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
    });

    assert_eq!(
        body_left, articulated_left,
        "the body's left channel is not what the instrument renders for a strike on this \
         articulation"
    );
    assert_eq!(
        body_right, articulated_right,
        "the body's right channel is not what the instrument renders for a strike on this \
         articulation"
    );
    assert_ne!(
        articulated_left, plain_left,
        "the articulated strike renders what a plain one does, so the equalities above would \
         hold for a body that dropped the id"
    );
}
