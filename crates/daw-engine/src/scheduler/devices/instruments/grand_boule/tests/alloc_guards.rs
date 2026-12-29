//! Tests for the owned built-in body.

// @generated-imports-begin
use assert_no_alloc::assert_no_alloc;

use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiControlEvent;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::devices::instruments::grand_boule::GrandBouleBody;
use crate::scheduler::tests::support::*;
// @generated-imports-end

/// A hosted Grand Boule sounds a note and renders without allocating.
///
/// The body is built outside the guard, where its voice pool and its
/// two channel buffers are legitimately allocated (ADR 0020); inside
/// it, only the note delivery and the render runs may run, and neither
/// may touch the heap. The render reaches the instrument's whole voice
/// bank, its sympathetic strings, its soundboard and its noise
/// generators, so an allocation under any of them aborts here rather
/// than on a musician's callback.
///
/// Both a note-on and a note-off run inside the guard, because the two
/// take different routes through the engine — a note-on allocates a
/// voice and arms the attack, a note-off applies damping and triggers
/// the damper-lift transient — and either could allocate without the
/// other doing so.
#[test]
fn a_grand_boule_note_on_and_render_allocate_nothing() {
    const FRAMES: usize = 512;

    let mut body = GrandBouleBody::new(48_000.0);
    let mut sounding_left = vec![0.0_f32; FRAMES];
    let mut sounding_right = vec![0.0_f32; FRAMES];
    let mut released_left = vec![0.0_f32; FRAMES];
    let mut released_right = vec![0.0_f32; FRAMES];
    let note = MidiNoteEvent {
        note: 60,
        velocity: 100,
        channel: 0,
        is_note_on: true,
        probability_cutoff: crate::midi_fx::PROBABILITY_CUTOFF_RANGE,
        project_probability_seed: 0,
        clip_id_hash: 0,
        event_id_hash: 0,
        absolute_occurrence_index: 0,
        frame_offset: 0,
        articulation_id: None,
        message: MidiChannelMessage::Note,
    };
    let release = MidiNoteEvent {
        is_note_on: false,
        ..note
    };

    let mut diagnostics = ActiveMidiRtDiagnostics::new();

    assert_no_alloc(|| {
        body.process(
            &mut sounding_left,
            &mut sounding_right,
            FRAMES,
            std::slice::from_ref(&note),
            &mut diagnostics,
        );
        body.process(
            &mut released_left,
            &mut released_right,
            FRAMES,
            std::slice::from_ref(&release),
            &mut diagnostics,
        );
    });

    assert!(
        sounding_left.iter().any(|sample| *sample != 0.0),
        "the instrument never sounded, so the guard covered a silent path"
    );
}

/// A hosted Grand Boule takes all three pedals, has them lifted, and is
/// silenced at a stop, without allocating.
///
/// A controller is applied on the audio thread inside the command
/// drain, so it is held to ADR 0020 exactly as a render is. Every
/// pedal has its own route through the instrument — the damper's
/// upward crossing fires a noise burst, its downward one releases the
/// voices it was holding, sostenuto captures the sounding voices on its
/// rising edge and releases them on its falling one, and una corda
/// re-aims the sympathetic send — so all three are pressed and lifted
/// here rather than one standing in for the others.
/// `reset_controllers` and `silence_pedal_held_voices` run inside the
/// guard as well: CC121 and the stop both reach them from that same
/// drain.
///
/// A note sounds first, outside the guard: sostenuto captures nothing
/// on a silent instrument and the damper releases nothing, so a guard
/// over an idle body would cover none of the routes above.
///
/// Every controller is followed by a render inside the guard, because a
/// pedal's cost is mostly paid on the block after it: the damper's
/// crossings, the sostenuto capture and the una corda re-aim all leave
/// state the next `process` walks, and a guard holding controllers
/// alone would never enter those paths.
///
/// Two bodies rather than one, driven identically apart from the damper
/// press. The guard has to cover `note_off`'s release-key route, which
/// is the one a held damper takes, and proving the release really took
/// it needs a pedal-free release of the same key to read against: a
/// body whose damper never reached it damps the string, and its window
/// sits decisively below the ringing one. A single `any != 0.0` read
/// cannot say that — a damped string is not silent either.
///
/// The two windows are read inside the guard and compared outside it: a
/// failing `assert!` formats its message, and an allocation on the panic
/// path would abort the process instead of failing the test.
#[test]
fn a_grand_boule_control_change_allocates_nothing() {
    const FRAMES: usize = 512;
    const CC_SUSTAIN: u8 = 64;
    const CC_SOSTENUTO: u8 = 66;
    const CC_UNA_CORDA: u8 = 67;
    /// How many blocks a release renders for before its window is read.
    ///
    /// The window `a_grand_boule_holds_a_released_note_while_the_damper_is_down`
    /// relies on runs out to 4096 frames past the note-on, which is
    /// 3584 frames past the release that spec takes at frame 512 —
    /// seven of these blocks. Reading the last of seven closes on the
    /// same distance, where that spec has already established a held
    /// string and a damped one are far apart.
    const RELEASE_BLOCKS: usize = 7;
    /// How far above the damped window the held one has to sit.
    ///
    /// How far above the pedal-free window the held one has to sit.
    ///
    /// The two bodies decide it: at this distance past the release the
    /// held string reads 0.0917 against the damped string's 0.0071, a
    /// ratio of about 13. The figure below is well under that, so it is
    /// a margin against voice detail moving rather than a tuned
    /// threshold — and still far above the 1.0 a body that dropped the
    /// damper would land on.
    const DECISIVE: f32 = 4.0;

    /// Let the key go under whatever pedals this body holds, render the
    /// release out, and read the last block.
    ///
    /// The buffers are cleared before each block because `process` sums
    /// into them: residue from the blocks above would read as sound
    /// whatever the damper did.
    fn release_and_read(
        body: &mut GrandBouleBody,
        left: &mut [f32],
        right: &mut [f32],
        release: &MidiNoteEvent,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> f32 {
        let frames = left.len();
        body.process(
            left,
            right,
            frames,
            std::slice::from_ref(release),
            diagnostics,
        );
        let mut window = 0.0;
        for _ in 0..RELEASE_BLOCKS {
            left.fill(0.0);
            right.fill(0.0);
            body.process(left, right, frames, &[], diagnostics);
            let power: f32 = left.iter().map(|sample| sample * sample).sum();
            window = (power / frames as f32).sqrt();
        }
        window
    }

    let note = MidiNoteEvent {
        note: 60,
        velocity: 100,
        channel: 0,
        is_note_on: true,
        probability_cutoff: crate::midi_fx::PROBABILITY_CUTOFF_RANGE,
        project_probability_seed: 0,
        clip_id_hash: 0,
        event_id_hash: 0,
        absolute_occurrence_index: 0,
        frame_offset: 0,
        articulation_id: None,
        message: MidiChannelMessage::Note,
    };
    let release = MidiNoteEvent {
        is_note_on: false,
        ..note
    };
    let control = |controller: u8, value: u8| MidiControlEvent {
        controller,
        value,
        channel: 0,
    };

    let mut left = vec![0.0_f32; FRAMES];
    let mut right = vec![0.0_f32; FRAMES];
    let mut held = GrandBouleBody::new(48_000.0);
    let mut pedal_free = GrandBouleBody::new(48_000.0);
    let mut diagnostics = ActiveMidiRtDiagnostics::new();
    for body in [&mut held, &mut pedal_free] {
        left.fill(0.0);
        right.fill(0.0);
        body.process(
            &mut left,
            &mut right,
            FRAMES,
            std::slice::from_ref(&note),
            &mut diagnostics,
        );
        assert!(
            left.iter().any(|sample| *sample != 0.0),
            "the instrument never sounded, so the guard below covers an idle body"
        );
    }

    let mut held_window = 0.0_f32;
    let mut pedal_free_window = 0.0_f32;

    assert_no_alloc(|| {
        held.control_change(control(CC_SUSTAIN, 127));
        held.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
        held_window =
            release_and_read(&mut held, &mut left, &mut right, &release, &mut diagnostics);
        pedal_free_window = release_and_read(
            &mut pedal_free,
            &mut left,
            &mut right,
            &release,
            &mut diagnostics,
        );

        held.control_change(control(CC_SUSTAIN, 0));
        held.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
        for controller in [CC_SOSTENUTO, CC_UNA_CORDA] {
            held.control_change(control(controller, 127));
            held.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
            held.control_change(control(controller, 0));
            held.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
        }
        held.reset_controllers();
        held.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);

        // The stop's own route on a body standing on the damper, which
        // is the one that kills rather than releasing.
        held.control_change(control(CC_SUSTAIN, 127));
        held.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
        held.silence_pedal_held_voices();
        held.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
    });

    assert!(
        held_window > pedal_free_window * DECISIVE,
        "the key let go under a held damper left {held_window} where the same key let go \
         with no pedal left {pedal_free_window}, so the damper never reached the \
         instrument and the guard covered a damping release rather than the release-key \
         route"
    );
}

/// Scheduled CC64, CC66, CC67 and CC121 delivered via
/// `GrandBouleBody::process` allocate nothing and audibly sustain and
/// release the piano strings.
#[test]
fn a_grand_boule_scheduled_controller_allocates_nothing() {
    const FRAMES: usize = 512;
    const RELEASE_BLOCKS: usize = 7;
    const DECISIVE: f32 = 4.0;

    fn rms(samples: &[f32]) -> f32 {
        let power: f32 = samples.iter().map(|s| s * s).sum();
        (power / samples.len() as f32).sqrt()
    }

    let note = MidiNoteEvent {
        note: 60,
        velocity: 100,
        channel: 9,
        is_note_on: true,
        probability_cutoff: crate::midi_fx::PROBABILITY_CUTOFF_RANGE,
        project_probability_seed: 0,
        clip_id_hash: 0,
        event_id_hash: 0,
        absolute_occurrence_index: 0,
        frame_offset: 0,
        message: MidiChannelMessage::Note,
        articulation_id: None,
    };
    let release = MidiNoteEvent {
        is_note_on: false,
        ..note
    };
    let cc = |controller: u8, value: u8, offset: u32| MidiNoteEvent {
        frame_offset: offset,
        ..MidiNoteEvent::channel_message(
            9,
            MidiChannelMessage::ControlChange { controller, value },
        )
    };

    let mut held = GrandBouleBody::new(48_000.0);
    let mut no_reset = GrandBouleBody::new(48_000.0);
    let mut free = GrandBouleBody::new(48_000.0);
    let mut left = [0.0f32; FRAMES];
    let mut right = [0.0f32; FRAMES];
    let mut diagnostics = ActiveMidiRtDiagnostics::default();
    let mut held_window = 0.0;
    let mut no_reset_window = 0.0;
    let mut free_window = 0.0;
    let mut after_reset_window = 0.0;

    assert_no_alloc(|| {
        let press_and_note = [cc(64, 127, 0), note];
        held.process(
            &mut left,
            &mut right,
            FRAMES,
            &press_and_note,
            &mut diagnostics,
        );
        left.fill(0.0);
        right.fill(0.0);
        no_reset.process(
            &mut left,
            &mut right,
            FRAMES,
            &press_and_note,
            &mut diagnostics,
        );
        left.fill(0.0);
        right.fill(0.0);
        held.process(
            &mut left,
            &mut right,
            FRAMES,
            std::slice::from_ref(&release),
            &mut diagnostics,
        );
        left.fill(0.0);
        right.fill(0.0);
        no_reset.process(
            &mut left,
            &mut right,
            FRAMES,
            std::slice::from_ref(&release),
            &mut diagnostics,
        );
        for _ in 0..RELEASE_BLOCKS {
            left.fill(0.0);
            right.fill(0.0);
            held.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
            held_window = rms(&left);
            left.fill(0.0);
            right.fill(0.0);
            no_reset.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
        }

        // Exercise CC66, CC67 and CC121 under the allocation guard too.
        let other_pedals = [cc(66, 127, 0), cc(67, 127, 64), cc(121, 0, 128)];
        left.fill(0.0);
        right.fill(0.0);
        held.process(
            &mut left,
            &mut right,
            FRAMES,
            &other_pedals,
            &mut diagnostics,
        );
        left.fill(0.0);
        right.fill(0.0);
        no_reset.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
        for _ in 0..RELEASE_BLOCKS {
            left.fill(0.0);
            right.fill(0.0);
            held.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
            after_reset_window = rms(&left);
            left.fill(0.0);
            right.fill(0.0);
            no_reset.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
            no_reset_window = rms(&left);
        }

        left.fill(0.0);
        right.fill(0.0);
        free.process(
            &mut left,
            &mut right,
            FRAMES,
            std::slice::from_ref(&note),
            &mut diagnostics,
        );
        left.fill(0.0);
        right.fill(0.0);
        free.process(
            &mut left,
            &mut right,
            FRAMES,
            std::slice::from_ref(&release),
            &mut diagnostics,
        );
        for _ in 0..RELEASE_BLOCKS {
            left.fill(0.0);
            right.fill(0.0);
            free.process(&mut left, &mut right, FRAMES, &[], &mut diagnostics);
            free_window = rms(&left);
        }
    });

    assert!(
        held_window > free_window * DECISIVE,
        "scheduled CC64 left {held_window} vs unsustained {free_window}"
    );
    assert!(
        no_reset_window > after_reset_window * DECISIVE,
        "scheduled CC121 should release damper (after={after_reset_window}, no_reset={no_reset_window})"
    );
}
