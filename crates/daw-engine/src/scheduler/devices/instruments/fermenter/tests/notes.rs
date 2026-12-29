//! Tests for the owned built-in body.

// @generated-imports-begin
use daw_dsp::fermenter::FermenterInstance;
use daw_dsp::fermenter::FERMENTER_BLOCK_FRAMES;

use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::midi::note_store::TimedMidiNote;
use crate::offline::OfflineRenderer;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::fermenter::FermenterBody;
use crate::scheduler::devices::instruments::fermenter::FERMENTER_MAX_VOICES;
use crate::scheduler::tests::support::*;
// @generated-imports-end

use super::*;

/// The command batch for a track carrying a Fermenter generator playing
/// `events`, in the order both [`Harness`] and [`OfflineRenderer`] apply
/// commands: the strip from [`fermenter_strip_commands`], then start the
/// transport, then schedule the phrase.
fn fermenter_phrase_commands(
    track_id: usize,
    effect_id: usize,
    events: &[(u64, u8, bool)],
) -> Vec<GraphCommand> {
    let mut commands = fermenter_strip_commands(track_id, effect_id, &[]);
    commands.extend([
        GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }),
        schedule_phrase(effect_id, events),
    ]);
    commands
}

/// The same phrase runs through the live harness at 128-frame blocks and
/// through [`OfflineRenderer`] at
/// [`crate::offline::OFFLINE_BLOCK_FRAMES`] (512-frame) blocks. The
/// note-on (frame 300: live block starts 256, offline block starts 0)
/// and the note-off (frame 900: live block starts 896, offline block
/// starts 512) each land in blocks that start at a different frame on
/// the two sides, so a delivery that depended on block phase would
/// diverge here.
///
/// The body's own samples agree because both grids are whole multiples of
/// [`FERMENTER_BLOCK_FRAMES`] aligned at frame 0, so the instrument sees
/// one and the same run sequence on both sides. A live period that is not
/// a multiple of 128, or a loop seam inside a callback, advances the block
/// smoothers one extra step by the body's own contract and is outside what
/// this pins; see
/// [`a_partial_fermenter_run_advances_the_block_smoothers_one_extra_step`].
#[test]
fn a_fermenter_note_renders_the_same_samples_live_and_offline() {
    const TRACK_ID: usize = 1;
    const EFFECT_ID: usize = 7;
    const NOTE_ON: u64 = 300;
    const NOTE_OFF: u64 = 900;
    const EVENTS: [(u64, u8, bool); 2] = [(NOTE_ON, 60, true), (NOTE_OFF, 60, false)];
    const LIVE_BLOCK: usize = 128;
    const LIVE_CALLBACKS: usize = 12;
    const RENDERED: usize = LIVE_BLOCK * LIVE_CALLBACKS;
    let onset = NOTE_ON as usize;

    let mut harness = Harness::new(32);
    for command in fermenter_phrase_commands(TRACK_ID, EFFECT_ID, &EVENTS) {
        harness.send(command);
    }
    let (live_left, live_right) = render_master(&mut harness, LIVE_BLOCK, LIVE_CALLBACKS);

    let mut offline = OfflineRenderer::new(FERMENTER_RATE, 32);
    for command in fermenter_phrase_commands(TRACK_ID, EFFECT_ID, &EVENTS) {
        offline.push(command).expect("the batch should fit");
    }
    let (offline_left, offline_right) = offline.render(RENDERED);

    assert!(
        live_left[..onset].iter().all(|sample| *sample == 0.0),
        "the live left channel carried signal before the note-on frame"
    );
    assert!(
        live_right[..onset].iter().all(|sample| *sample == 0.0),
        "the live right channel carried signal before the note-on frame"
    );
    assert!(
        offline_left[..onset].iter().all(|sample| *sample == 0.0),
        "the offline left channel carried signal before the note-on frame"
    );
    assert!(
        offline_right[..onset].iter().all(|sample| *sample == 0.0),
        "the offline right channel carried signal before the note-on frame"
    );
    assert!(
        rms(&live_left[onset..NOTE_OFF as usize]) > 0.0,
        "the live render never sounded the note, so parity with silence would be vacuous"
    );
    assert_eq!(
        live_left, offline_left,
        "the live and offline left channels diverged for the same Fermenter phrase"
    );
    assert_eq!(
        live_right, offline_right,
        "the live and offline right channels diverged for the same Fermenter phrase"
    );
}

/// A note-off reaches the Fermenter and its voice decays: the tail is
/// quieter than the held note, and nothing in the render is NaN.
///
/// A release that never reached the instrument leaves the key down, so the
/// tail would read at the held note's level rather than under it.
#[test]
fn a_fermenter_note_off_lets_the_voice_decay_below_the_held_level() {
    const BLOCK: usize = 128;
    const NOTE_ON: u64 = 300;
    const NOTE_OFF: u64 = 700;
    const RENDERED: usize = 2_000;

    /// A one-millisecond amplitude attack and a five-millisecond release,
    /// so the note is at full level across the held window and its release
    /// has run out well inside the tail window. At the shipped envelope
    /// both windows sit on the attack ramp, where a release that arrived
    /// and one that never did read the same.
    const FAST_ENVELOPE: [(&str, f32); 2] = [("amp_attack", 0.001), ("amp_release", 0.005)];

    let mut harness = Harness::new(32);
    track_with_fermenter(&mut harness, 1, 7);
    harness.playing();
    for (name, value) in FAST_ENVELOPE {
        harness.send(GraphCommand::SetParam(7, fermenter_param(name), value));
    }
    harness.send(schedule_phrase(
        7,
        &[(NOTE_ON, 60, true), (NOTE_OFF, 60, false)],
    ));

    let (left, _right) = render_master(&mut harness, BLOCK, RENDERED.div_ceil(BLOCK));

    let held = rms(&left[NOTE_ON as usize..NOTE_OFF as usize]);
    let tail = rms(&left[1_500..RENDERED]);
    assert!(
        held > 0.0,
        "the held note never sounded, so the tail proves nothing"
    );
    assert!(
        tail < held,
        "the tail ({tail}) is not quieter than the held note ({held}): the release \
         never reached the instrument"
    );
    assert!(
        left.iter().all(|sample| sample.is_finite()),
        "the render carried a non-finite sample"
    );
}

/// A note-off releases the voice on its own MIDI channel and leaves a
/// note holding the same pitch on another channel sounding.
///
/// Two keys at one pitch on two channels is what an MPE part or two
/// layered parts on one instrument produce, and the store addresses them
/// separately — one bit per (channel, note). A release that dropped the
/// channel would silence both, cutting a note the producer never asked to
/// end. The two renders here differ only in whether the second channel's
/// note is released too, so a body that ignores the channel makes them the
/// same signal.
#[test]
fn a_fermenter_note_off_releases_only_the_channel_its_note_sounded_on() {
    const BLOCK: usize = 128;
    const CALLBACKS: usize = 16;
    const NOTE: u8 = 60;
    const RELEASE: u64 = 400;
    const TAIL: usize = 1_200;
    /// A one-millisecond attack and a five-millisecond release, so a voice
    /// that was released is gone well inside the tail window and one that
    /// was not is still at full level there.
    const FAST_ENVELOPE: [(&str, f32); 2] = [("amp_attack", 0.001), ("amp_release", 0.005)];

    fn render_releasing(channels: &[i16]) -> Vec<f32> {
        let mut harness = Harness::new(32);
        track_with_fermenter(&mut harness, 1, 7);
        harness.playing();
        for (name, value) in FAST_ENVELOPE {
            harness.send(GraphCommand::SetParam(7, fermenter_param(name), value));
        }
        let mut notes = vec![
            channel_note(0, NOTE, 0, true),
            channel_note(0, NOTE, 1, true),
        ];
        notes.extend(
            channels
                .iter()
                .map(|channel| channel_note(RELEASE, NOTE, *channel, false)),
        );
        harness.send(GraphCommand::ScheduleMidiNotes {
            plugin_id: 7,
            notes: notes.into(),
        });
        render_master(&mut harness, BLOCK, CALLBACKS).0
    }

    let one_released = render_releasing(&[0]);
    let both_released = render_releasing(&[0, 1]);

    assert!(
        rms(&one_released[TAIL..]) > 0.0,
        "releasing one channel silenced the note held on the other"
    );
    assert!(
        rms(&both_released[TAIL..]) < rms(&one_released[TAIL..]),
        "releasing both channels left as much sound as releasing one, so neither \
         release narrowed to a channel"
    );
}

/// One note stamped for a frame, a pitch and a MIDI channel — the shape a
/// producer writes for a part that is not on the base channel.
fn channel_note(at_frame: u64, note: u8, channel: i16, is_note_on: bool) -> TimedMidiNote {
    let mut timed = timed_note(at_frame, note);
    timed.event.channel = channel;
    timed.event.is_note_on = is_note_on;
    timed
}

/// The hosted body renders exactly what the worklet's own driving of
/// [`FermenterInstance`] renders for the same programme.
///
/// The worklet hands the instance 128 frames at a time with each event's
/// offset measured inside that 128, because the instance's buffers are 128
/// frames long and `process` silently clamps anything larger. The scheduler
/// hands the body a 256-frame callback, so a body that passed the callback
/// straight through would render the first 128 frames of every pair and
/// leave the rest as it found them.
#[test]
fn a_hosted_fermenter_renders_the_worklet_samples_for_the_same_programme() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 2;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    /// `(frame, note, is_note_on)`, two of them off a block boundary.
    const PROGRAMME: [(u64, u8, bool); 4] = [
        (0, 48, true),
        (37, 60, true),
        (141, 67, true),
        (300, 60, false),
    ];

    let mut harness = Harness::new(32);
    track_with_fermenter(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(7, &PROGRAMME));
    let (hosted_left, hosted_right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let mut instance = FermenterInstance::new(FERMENTER_RATE, FERMENTER_MAX_VOICES);
    let mut worklet_left = Vec::with_capacity(RENDERED);
    let mut worklet_right = Vec::with_capacity(RENDERED);
    for block in 0..RENDERED / FERMENTER_BLOCK_FRAMES {
        let start = (block * FERMENTER_BLOCK_FRAMES) as u64;
        let end = start + FERMENTER_BLOCK_FRAMES as u64;
        for (frame, note, is_note_on) in PROGRAMME {
            if !(start..end).contains(&frame) {
                continue;
            }
            let offset = (frame - start) as u32;
            let queued = if is_note_on {
                instance.push_note_on(note, 100, 0, offset)
            } else {
                instance.push_note_off_on_channel(note, 0, offset)
            };
            assert!(queued, "the reference instance refused an event");
        }
        let rendered_left = instance.process(FERMENTER_BLOCK_FRAMES as u32);
        let rendered_right = instance.get_right_ptr();
        // SAFETY: `process` has just rendered `FERMENTER_BLOCK_FRAMES`
        // frames into the instance's own pair of buffers, which are exactly
        // that long and are never resized.
        worklet_left.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_left, FERMENTER_BLOCK_FRAMES)
        });
        // SAFETY: `rendered_right` names the separate right buffer of that
        // pair, rendered and sized exactly as the left one above.
        worklet_right.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_right, FERMENTER_BLOCK_FRAMES)
        });
    }

    assert!(
        worklet_left.iter().any(|sample| *sample != 0.0),
        "the reference render is silent, so an equality against it proves nothing"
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

/// A track-chain Fermenter renders no further than the pair it was
/// handed, whatever frame count the caller asks for.
///
/// `process_block` is public, and its frame count is the caller's ask
/// while the buffers are the truth — which is why it clamps the two
/// together at its head. Every stage the chain runs indexes the pair by
/// the count it is given, so an ask past the buffers slices past them and
/// panics on the callback unless that clamped count is what reaches all
/// of them. The declared latency below puts the dry line's own pass over
/// the pair on that same path, ahead of the body.
#[test]
fn a_track_chain_fermenter_renders_no_further_than_the_pair_it_was_handed() {
    /// Shorter than the ask and not a whole number of runs, so the second
    /// run is the one that would reach past the buffer.
    const BUFFER: usize = 192;
    const OVER_ASK: usize = 512;

    let mut harness = Harness::new(32);
    track_with_fermenter(&mut harness, 1, 7);
    harness.send(set_latency(7, 64));
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));

    let mut left = vec![0.0_f32; BUFFER];
    let mut right = vec![0.0_f32; BUFFER];
    harness
        .scheduler
        .process_block(&mut left, &mut right, OVER_ASK);

    assert!(
        left.iter().any(|sample| *sample != 0.0),
        "the instrument never sounded, so the over-ask reached nothing to bound"
    );
    assert!(
        left[FERMENTER_BLOCK_FRAMES..]
            .iter()
            .any(|sample| *sample != 0.0),
        "the render stopped at the first run: the ask was clamped to one run rather \
         than to the buffer"
    );
}

/// A partial run costs the instrument one extra step of its per-block
/// smoothers, and costs the note nothing.
///
/// The body hands the instrument whole blocks of at most
/// [`FERMENTER_BLOCK_FRAMES`], and the instrument advances cutoff,
/// resonance, LFO rate and its effect smoothers one exponential step per
/// call whatever the run length. A 512-frame callback cut at frame 300 —
/// what a loop seam does to one — therefore runs 128, 128, 44, 128, 84
/// where the worklet's fixed quantum runs four 128s, and that fifth step
/// is what this reads.
///
/// The split is driven straight at the body rather than through a loop
/// region on the harness because a region also re-fires the programme at
/// the seam: the divergence below would then be a re-triggered note rather
/// than the smoother, and the spec would pass with the contract broken.
///
/// The filter cutoff is set far from its default so the smoother is still
/// travelling across the whole render. Frames ahead of
/// the seam sit under the same step in both renders; only frames past it
/// may differ.
#[test]
fn a_partial_fermenter_run_advances_the_block_smoothers_one_extra_step() {
    const CALLBACK: usize = 512;
    const SEAM: usize = 300;
    const NOTE_ON: u32 = 40;
    const CUTOFF: &str = "cutoff";
    const CUTOFF_HZ: f32 = 400.0;
    /// The measured ceiling on the per-frame difference ahead of the seam.
    /// Every frame before it renders under the same block-parameter step
    /// in both, and the per-sample state either side of a run boundary is
    /// the same state, so the widest difference measured there is 0.0
    /// exactly: the bound is an equality with a name, not a tolerance this
    /// render needs.
    const AHEAD_OF_SEAM: f32 = 0.0;

    let mut body = FermenterBody::new(FERMENTER_RATE);
    let mut diagnostics = ActiveMidiRtDiagnostics::new();
    body.set_param(CUTOFF, CUTOFF_HZ);
    let mut event = note_on(60);
    event.frame_offset = NOTE_ON;

    let mut hosted_left = vec![0.0_f32; CALLBACK];
    let mut hosted_right = vec![0.0_f32; CALLBACK];
    let (head_left, tail_left) = hosted_left.split_at_mut(SEAM);
    let (head_right, tail_right) = hosted_right.split_at_mut(SEAM);
    body.process(head_left, head_right, SEAM, &[event], &mut diagnostics);
    body.process(
        tail_left,
        tail_right,
        CALLBACK - SEAM,
        &[],
        &mut diagnostics,
    );

    let mut instance = FermenterInstance::new(FERMENTER_RATE, FERMENTER_MAX_VOICES);
    instance.set_param(CUTOFF, CUTOFF_HZ);
    let mut worklet_left = Vec::with_capacity(CALLBACK);
    for block in 0..CALLBACK / FERMENTER_BLOCK_FRAMES {
        if block == 0 {
            assert!(
                instance.push_note_on(60, 100, 0, NOTE_ON),
                "the reference instance refused the note"
            );
        }
        let rendered = instance.process(FERMENTER_BLOCK_FRAMES as u32);
        // SAFETY: `process` has just rendered `FERMENTER_BLOCK_FRAMES`
        // frames into the instance's own left buffer, which is exactly
        // that long and is never resized.
        unsafe {
            worklet_left.extend_from_slice(std::slice::from_raw_parts(
                rendered,
                FERMENTER_BLOCK_FRAMES,
            ));
        }
    }

    let first_sounding = |samples: &[f32]| samples.iter().position(|sample| *sample != 0.0);
    assert_eq!(
        first_sounding(&worklet_left),
        Some(NOTE_ON as usize),
        "the reference never sounded on the frame the note was stamped for, so the \
         comparison below proves nothing"
    );
    assert_eq!(
        first_sounding(&hosted_left),
        first_sounding(&worklet_left),
        "the split runs moved the note off the frame it was stamped for"
    );

    let widest_difference = |range: std::ops::Range<usize>| {
        range
            .map(|frame| (hosted_left[frame] - worklet_left[frame]).abs())
            .fold(0.0_f32, f32::max)
    };
    let ahead_of_seam = widest_difference(0..SEAM);
    let past_seam = widest_difference(SEAM..CALLBACK);

    assert!(
        ahead_of_seam <= AHEAD_OF_SEAM,
        "the runs ahead of the seam diverged by {ahead_of_seam}: every frame before it \
         renders under the same block-parameter step in both, so a note or a run \
         boundary moved"
    );
    assert!(
        worklet_left[SEAM..].iter().any(|sample| *sample != 0.0),
        "the reference is silent past the seam, so the divergence below would read \
         equality it never earned"
    );
    assert!(
        past_seam > 0.0,
        "the renders agree past the seam: the partial run cost no extra smoother \
         step, so this spec no longer observes the contract it names"
    );
}
