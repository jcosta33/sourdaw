//! Tests for the owned built-in body.

// @generated-imports-begin
use daw_dsp::grand_boule::GrandBouleInstance;
use daw_dsp::grand_boule::GRAND_BOULE_BLOCK_FRAMES;

use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_MAX_VOICES;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_RUN_FRAMES;
use crate::scheduler::devices::instruments::grand_boule::GrandBouleBody;
use crate::scheduler::tests::support::*;
// @generated-imports-end

use super::*;

/// The instance buffers exactly the frames the host's slices are bounded
/// by.
///
/// [`GrandBouleBody::render_run`] reads `frames` samples out of the
/// pointers `process` returns, and that is sound because
/// `frames <= GRAND_BOULE_RUN_FRAMES <= GRAND_BOULE_BLOCK_FRAMES` while
/// the instance's buffers are exactly `GRAND_BOULE_BLOCK_FRAMES` long.
/// The middle link is a relation between two constants and is refused at
/// compile time beside `GRAND_BOULE_RUN_FRAMES`; the outer one is what
/// this reads, off a real instance, because only the instance can say how
/// long its buffers were actually built.
///
/// Sizing the `daw-dsp` buffers at half `GRAND_BOULE_BLOCK_FRAMES` fails
/// the equality here instead of reading past an allocation at run time.
#[test]
fn a_grand_boule_instance_buffers_exactly_the_frames_the_host_trusts() {
    let instance = GrandBouleInstance::new(GRAND_BOULE_RATE, GRAND_BOULE_MAX_VOICES);

    assert_eq!(
        instance.block_frames(),
        GRAND_BOULE_BLOCK_FRAMES,
        "the instance's buffers are not the length the host's slices are bounded by"
    );
}

/// The hosted body renders exactly what the worklet's own driving of
/// [`GrandBouleInstance`] renders for the same programme.
///
/// The worklet hands the instance [`GRAND_BOULE_RUN_FRAMES`] at a time,
/// and the instrument takes a per-note sample offset through
/// `push_note_on`'s and `push_note_off_on_channel`'s last argument.
/// Pushing the same note-on and note-off at the same offset on the
/// 128-frame reference blocks and on the hosted body's own runs renders
/// identical samples.
///
/// Two mutations red this: dividing the velocity by 100 rather than by
/// [`MIDI_VELOCITY_FULL_SCALE`] sounds the reference note at a different
/// dynamic, and delivering every event at the head of the callback rather
/// than at its own run moves the release off run nine.
#[test]
fn a_hosted_grand_boule_renders_the_worklet_samples_for_the_same_programme() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 8;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const NOTE: u8 = 60;
    /// The run the release is stamped inside, chosen off a callback
    /// boundary so a body that only split at callbacks would miss it.
    const RELEASE_RUN: usize = 9;
    const RELEASE_FRAME: u64 = (RELEASE_RUN * GRAND_BOULE_RUN_FRAMES) as u64;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(
        7,
        &[(0, NOTE, true), (RELEASE_FRAME, NOTE, false)],
    ));
    let (hosted_left, hosted_right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let (worklet_left, worklet_right) =
        render_grand_boule_reference(RENDERED / GRAND_BOULE_RUN_FRAMES, |run, instance| {
            if run == 0 {
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
            }
            if run == RELEASE_RUN {
                assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
            }
        });

    assert!(
        worklet_left[..RELEASE_FRAME as usize]
            .iter()
            .any(|sample| *sample != 0.0),
        "the reference render is silent before the release, so an equality against it proves nothing"
    );
    assert_eq!(
        hosted_left, worklet_left,
        "the hosted body's left channel is not the signal the worklet renders"
    );
    assert_eq!(
        hosted_right, worklet_right,
        "the hosted body's right channel is not the signal the worklet renders"
    );
}

/// A span the absolute 128-frame grid does not divide still renders the
/// worklet's own samples.
///
/// The callback is 192 frames, so every span after the first starts off the
/// grid the worklet counts its blocks from: span 1 begins at frame 192,
/// and the body's own run 0 covers frames 192..320 while the worklet's
/// block 1 covers 128..256. Before the instrument took a sample offset the
/// body could only sound a note at the head of one of its own runs, which
/// put this note-on at frame 192 — 8 frames early, and 200 frames into a
/// window the equality below requires to be silent. With the offset the
/// body rebases the stamp onto its run and the two renders agree sample for
/// sample.
#[test]
fn a_hosted_grand_boule_off_grid_span_renders_the_worklet_samples() {
    /// Deliberately not a multiple of [`GRAND_BOULE_RUN_FRAMES`]: this is
    /// what puts every later span off the worklet's absolute grid.
    const CALLBACK: usize = 192;
    const CALLBACKS: usize = 8;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const NOTE: u8 = 60;
    const ONSET_FRAME: u64 = 200;
    const RELEASE_FRAME: u64 = 1_000;
    /// The worklet's own block and offset for frame 200: 200 = 1 * 128 + 72.
    const ONSET_BLOCK: usize = 1;
    const ONSET_OFFSET: u32 =
        ONSET_FRAME as u32 - (ONSET_BLOCK * GRAND_BOULE_RUN_FRAMES) as u32;
    /// And for frame 1000: 1000 = 7 * 128 + 104.
    const RELEASE_BLOCK: usize = 7;
    const RELEASE_OFFSET: u32 =
        RELEASE_FRAME as u32 - (RELEASE_BLOCK * GRAND_BOULE_RUN_FRAMES) as u32;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(
        7,
        &[(ONSET_FRAME, NOTE, true), (RELEASE_FRAME, NOTE, false)],
    ));
    let (hosted_left, hosted_right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let (worklet_left, worklet_right) =
        render_grand_boule_reference(RENDERED / GRAND_BOULE_RUN_FRAMES, |block, instance| {
            if block == ONSET_BLOCK {
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, ONSET_OFFSET));
            }
            if block == RELEASE_BLOCK {
                assert!(instance.push_note_off_on_channel(NOTE, 0, RELEASE_OFFSET));
            }
        });

    assert!(
        hosted_left[..ONSET_FRAME as usize]
            .iter()
            .all(|sample| *sample == 0.0),
        "the hosted body sounded before the frame the note was stamped for"
    );
    assert!(
        worklet_left[ONSET_FRAME as usize..]
            .iter()
            .any(|sample| *sample != 0.0),
        "the reference render is silent past the onset, so an equality against it \
         proves nothing"
    );
    assert_eq!(
        hosted_left, worklet_left,
        "the hosted body's left channel is not the signal the worklet renders across \
         off-grid spans"
    );
    assert_eq!(
        hosted_right, worklet_right,
        "the hosted body's right channel is not the signal the worklet renders across \
         off-grid spans"
    );
}

/// A note sounds from the frame it was stamped for, and every frame ahead
/// of it is silent.
///
/// The instrument takes a per-note sample offset, so the frame — not the
/// run holding it — is where the note is expected. Two bodies fail the
/// leading assertion: one delivering every event at the head of the
/// callback sounds this note at frame 0, and one delivering it at the head
/// of its own run sounds it at frame 128, both inside the window this reads
/// as exact silence.
#[test]
fn a_grand_boule_note_on_sounds_from_its_stamped_frame() {
    const CALLBACK: usize = 512;
    const STAMPED_FRAME: u32 = 200;
    /// The run holding frame 200, and the offset inside it the worklet
    /// pushes the note at.
    const SOUNDING_RUN: usize = 1;
    const OFFSET_IN_RUN: u32 = STAMPED_FRAME - (SOUNDING_RUN * GRAND_BOULE_RUN_FRAMES) as u32;

    let mut body = GrandBouleBody::new(GRAND_BOULE_RATE);
    let mut event = note_on(60);
    event.velocity = GRAND_BOULE_VELOCITY;
    event.frame_offset = STAMPED_FRAME;
    let mut hosted_left = vec![0.0_f32; CALLBACK];
    let mut hosted_right = vec![0.0_f32; CALLBACK];
    let mut diagnostics = ActiveMidiRtDiagnostics::new();
    body.process(
        &mut hosted_left,
        &mut hosted_right,
        CALLBACK,
        std::slice::from_ref(&event),
        &mut diagnostics,
    );

    let (reference_left, reference_right) =
        render_grand_boule_reference(CALLBACK / GRAND_BOULE_RUN_FRAMES, |run, instance| {
            if run == SOUNDING_RUN {
                assert!(instance.push_note_on(
                    event.note,
                    grand_boule_velocity(),
                    0,
                    OFFSET_IN_RUN
                ));
            }
        });

    assert!(
        hosted_left[..STAMPED_FRAME as usize]
            .iter()
            .all(|sample| *sample == 0.0),
        "the body sounded before the frame the note was stamped for"
    );
    assert!(
        reference_left[STAMPED_FRAME as usize..]
            .iter()
            .any(|sample| *sample != 0.0),
        "the reference is silent past the onset, so the equality below proves nothing"
    );
    assert_eq!(
        hosted_left, reference_left,
        "the hosted left channel is not the signal the worklet renders for this note"
    );
    assert_eq!(
        hosted_right, reference_right,
        "the hosted right channel is not the signal the worklet renders for this note"
    );
}

/// A span the run size does not divide still renders its partial final
/// run, rather than stopping at the last whole one.
///
/// [`GrandBouleBody::process`] computes
/// `run_end = rendered + (frames - rendered).min(GRAND_BOULE_RUN_FRAMES)`,
/// so 300 frames — two whole runs and a 44-frame remainder — walks a
/// third, shorter run rather than leaving `[256..300)` untouched. A body
/// whose outer loop instead required a full `GRAND_BOULE_RUN_FRAMES` to
/// start a run would render the first two runs identically and only go
/// silent on that tail, so the tail assertion below is what catches it —
/// without it, a silent tail would match a silent reference by accident.
#[test]
fn a_grand_boule_span_that_the_run_does_not_divide_renders_its_partial_tail() {
    const FRAMES: usize = 300;
    const NOTE: u8 = 60;
    const STAMPED_FRAME: u32 = 200;
    const TAIL_FRAMES: usize = FRAMES - 2 * GRAND_BOULE_RUN_FRAMES;

    let mut body = GrandBouleBody::new(GRAND_BOULE_RATE);
    let mut event = note_on(NOTE);
    event.velocity = GRAND_BOULE_VELOCITY;
    event.frame_offset = STAMPED_FRAME;
    let mut hosted_left = vec![0.0_f32; FRAMES];
    let mut hosted_right = vec![0.0_f32; FRAMES];
    let mut diagnostics = ActiveMidiRtDiagnostics::new();
    body.process(
        &mut hosted_left,
        &mut hosted_right,
        FRAMES,
        std::slice::from_ref(&event),
        &mut diagnostics,
    );

    // The reference drives the instance the way the worklet would: two
    // whole runs, with the stamped note (frame 200, 72 frames into the
    // second run) pushed at that offset before the run renders, then the
    // 44-frame tail.
    let mut instance = GrandBouleInstance::new(GRAND_BOULE_RATE, GRAND_BOULE_MAX_VOICES);
    let mut reference_left = Vec::with_capacity(FRAMES);
    let mut reference_right = Vec::with_capacity(FRAMES);
    for (run, run_frames) in [GRAND_BOULE_RUN_FRAMES, GRAND_BOULE_RUN_FRAMES, TAIL_FRAMES]
        .into_iter()
        .enumerate()
    {
        if run == 1 {
            assert!(instance.push_note_on(
                NOTE,
                grand_boule_velocity(),
                0,
                STAMPED_FRAME - GRAND_BOULE_RUN_FRAMES as u32
            ));
        }
        let rendered_left = instance.process(run_frames as u32);
        let rendered_right = instance.get_right_ptr();
        // SAFETY: `process` has just rendered `run_frames` frames into the
        // instance's own pair of buffers, which are
        // `GRAND_BOULE_BLOCK_FRAMES` long — as
        // `a_grand_boule_instance_buffers_exactly_the_frames_the_host_trusts`
        // pins — and `run_frames` never exceeds that. Both pointers are
        // read and copied here, before the instance is mutated again.
        reference_left.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_left, run_frames)
        });
        // SAFETY: `rendered_right` names the separate right buffer of that
        // pair, rendered and sized exactly as the left one above.
        reference_right.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_right, run_frames)
        });
    }

    assert!(
        hosted_left[(2 * GRAND_BOULE_RUN_FRAMES)..]
            .iter()
            .any(|sample| sample.abs() > 0.0),
        "the partial tail is silent, so a body that skipped it would match a silent \
         reference by accident"
    );
    assert_eq!(
        hosted_left, reference_left,
        "the hosted left channel is not the signal the worklet renders across a partial \
         final run"
    );
    assert_eq!(
        hosted_right, reference_right,
        "the hosted right channel is not the signal the worklet renders across a partial \
         final run"
    );
}

/// A note-off narrowed to one member channel on delivery releases only
/// that channel's voice, leaving a note held on another channel sounding.
///
/// [`GrandBouleBody::deliver`] passes `channel.unwrap_or(0)` to
/// `note_on_with_channel`, so two notes stamped on different wire
/// channels must still sound as two separate voices rather than both
/// folding onto member channel 0 — a body that dropped the channel would
/// voice both notes on channel 0, so the channel-2 note-off would find no
/// channel-2 voice to narrow onto and release neither, leaving both
/// notes ringing where the reference render lets only one continue.
#[test]
fn a_grand_boule_note_off_on_a_channel_releases_only_that_channels_voice() {
    const NOTE: u8 = 60;
    const SPAN: usize = 4 * GRAND_BOULE_RUN_FRAMES;

    let mut hosted_left = vec![0.0_f32; SPAN];
    let mut hosted_right = vec![0.0_f32; SPAN];
    let mut body = GrandBouleBody::new(GRAND_BOULE_RATE);
    let mut diagnostics = ActiveMidiRtDiagnostics::new();

    let mut note_on_channel_1 = note_on(NOTE);
    note_on_channel_1.velocity = GRAND_BOULE_VELOCITY;
    note_on_channel_1.channel = 1;
    let mut note_on_channel_2 = note_on(NOTE);
    note_on_channel_2.velocity = GRAND_BOULE_VELOCITY;
    note_on_channel_2.channel = 2;
    body.process(
        &mut hosted_left[..GRAND_BOULE_RUN_FRAMES],
        &mut hosted_right[..GRAND_BOULE_RUN_FRAMES],
        GRAND_BOULE_RUN_FRAMES,
        &[note_on_channel_1, note_on_channel_2],
        &mut diagnostics,
    );

    let mut note_off_channel_2 = note_on(NOTE);
    note_off_channel_2.is_note_on = false;
    note_off_channel_2.channel = 2;
    body.process(
        &mut hosted_left[GRAND_BOULE_RUN_FRAMES..],
        &mut hosted_right[GRAND_BOULE_RUN_FRAMES..],
        SPAN - GRAND_BOULE_RUN_FRAMES,
        std::slice::from_ref(&note_off_channel_2),
        &mut diagnostics,
    );

    let mut instance = GrandBouleInstance::new(GRAND_BOULE_RATE, GRAND_BOULE_MAX_VOICES);
    let mut reference_left = Vec::with_capacity(SPAN);
    let mut reference_right = Vec::with_capacity(SPAN);
    assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 1, 0));
    assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 2, 0));
    for run in 0..4 {
        if run == 1 {
            assert!(instance.push_note_off_on_channel(NOTE, 2, 0));
        }
        let rendered_left = instance.process(GRAND_BOULE_RUN_FRAMES as u32);
        let rendered_right = instance.get_right_ptr();
        // SAFETY: as in the partial-tail spec above — `rendered_left`
        // names the instance's own left buffer, `GRAND_BOULE_BLOCK_FRAMES`
        // long and never resized, into which `process` has just rendered
        // `GRAND_BOULE_RUN_FRAMES` frames, copied before the instance is
        // mutated again.
        reference_left.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_left, GRAND_BOULE_RUN_FRAMES)
        });
        // SAFETY: `rendered_right` names the separate right buffer of that
        // pair, rendered and sized exactly as the left one above.
        reference_right.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_right, GRAND_BOULE_RUN_FRAMES)
        });
    }

    assert!(
        reference_left[..GRAND_BOULE_RUN_FRAMES]
            .iter()
            .any(|sample| *sample != 0.0),
        "both notes must be audible before the channel-2 release, or the comparison below \
         is against silence"
    );
    assert_eq!(
        hosted_left, reference_left,
        "the hosted left channel is not the signal a channel-narrowed release produces"
    );
    assert_eq!(
        hosted_right, reference_right,
        "the hosted right channel is not the signal a channel-narrowed release produces"
    );
}

/// A note-off carrying no addressable channel releases every voice at its
/// pitch, and one carrying a channel releases only that channel's.
///
/// Two keys at one pitch on two member channels is what an MPE part
/// produces, and the instrument keeps them as separate voices. The two
/// renders here differ only in whether the second channel's voice is
/// released as well, so a body that dropped the note-off altogether — or
/// narrowed the channel-less one to a single member — leaves them the same
/// signal.
#[test]
fn a_grand_boule_note_off_without_a_channel_releases_every_voice_at_the_pitch() {
    const CALLBACK: usize = 512;
    const CALLBACKS: usize = 16;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const NOTE: u8 = 60;
    const RELEASE_FRAME: u32 = 1_024;
    /// Far enough past the release that the damper-lift transient a
    /// channel-less note-off triggers has died away, so what the window
    /// reads is the strings still ringing rather than the thud.
    const TAIL: usize = 3_072;
    /// The channel MIDI has no address for: `member_channel` narrows it to
    /// `None`, which is the route under test.
    const UNADDRESSABLE_CHANNEL: i16 = -1;

    fn render_releasing(release_channel: i16) -> Vec<f32> {
        let mut body = GrandBouleBody::new(GRAND_BOULE_RATE);
        let mut left = vec![0.0_f32; RENDERED];
        let mut right = vec![0.0_f32; RENDERED];

        let mut held = [note_on(NOTE), note_on(NOTE)];
        held[0].channel = 1;
        held[1].channel = 2;
        let mut release = note_on(NOTE);
        release.is_note_on = false;
        release.channel = release_channel;
        release.frame_offset = RELEASE_FRAME;

        let mut events = held.to_vec();
        events.push(release);
        let mut diagnostics = ActiveMidiRtDiagnostics::new();
        body.process(&mut left, &mut right, RENDERED, &events, &mut diagnostics);
        left
    }

    let one_released = render_releasing(1);
    let both_released = render_releasing(UNADDRESSABLE_CHANNEL);

    assert!(
        rms(&one_released[TAIL..]) > 0.0,
        "releasing one channel silenced everything, so the comparison proves nothing"
    );
    assert!(
        rms(&both_released[TAIL..]) < rms(&one_released[TAIL..]),
        "the channel-less release ({}) left as much sound as the one narrowed to a \
         single channel ({}), so it reached at most one of the two voices",
        rms(&both_released[TAIL..]),
        rms(&one_released[TAIL..])
    );
}
