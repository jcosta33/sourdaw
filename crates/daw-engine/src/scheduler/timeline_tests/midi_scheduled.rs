//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use crate::midi::note_store::MidiNoteStore;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::transport_map::LoopRegion;
// @generated-imports-end

/// A scheduled note reaches the instrument on the sample that renders its
/// timeline frame, in the block that renders it.
///
/// The frames named straddle a block boundary, so a delivery that shipped
/// no offset and one that measured the offset from the wrong block both
/// land somewhere the assertion names.
#[test]
fn a_scheduled_note_reaches_the_instrument_on_its_timeline_frame_across_a_block_boundary() {
    const BLOCK: usize = 32;
    const SCHEDULED: [u64; 4] = [5, 31, 32, 63];

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_notes(7, &SCHEDULED));

    harness.render(BLOCK);
    harness.render(BLOCK);

    assert_eq!(received_frames(&received), SCHEDULED.to_vec());
}

/// A scheduled note belongs to its frame, not to a pass over it: every
/// loop pass that renders that frame delivers the note again. The entry
/// persists, so the second time round the region sounds like the first.
#[test]
fn a_scheduled_note_fires_on_every_loop_pass_that_renders_its_frame() {
    const LOOP_START: u64 = 512;
    const LOOP_END: u64 = 1_536;
    const NOTE_FRAME: u64 = 600;
    const PASS: u64 = LOOP_END - LOOP_START;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: LOOP_START,
        end_frame: LOOP_END,
    }));
    harness.playing();
    harness.send(GraphCommand::SeekFrames(LOOP_START));
    harness.send(schedule_notes(7, &[NOTE_FRAME]));

    // One callback long enough to hold both passes, so the seam splits it
    // and the assertion is about the spans the seam yields rather than
    // about two separate callbacks.
    harness.render(2 * PASS as usize);

    let into_region = NOTE_FRAME - LOOP_START;
    assert_eq!(
        received_notes(&received),
        vec![
            (into_region, 60, true),
            // The seam closes the note the first pass left sounding, on
            // the frame the region restarts at.
            (PASS, 60, false),
            (PASS + into_region, 60, true),
        ],
        "the second pass delivers the note again, one region later in the render stream"
    );
}

/// A locate past a scheduled note leaves it where it is. No block rendered
/// its frame, so nothing fires — and nothing is counted late, because
/// lateness is about where the playhead stood when the note was scheduled,
/// not about where it has been since.
#[test]
fn a_locate_past_a_scheduled_note_does_not_fire_it() {
    const NOTE_FRAME: u64 = 100;
    const LOCATE_TO: u64 = 512;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_notes(7, &[NOTE_FRAME]));
    harness.send(GraphCommand::SeekFrames(LOCATE_TO));

    harness.render(64);

    assert!(
        received_frames(&received).is_empty(),
        "a note the playhead skipped over is not fired at the head of the block after it"
    );
    assert_eq!(midi_diagnostics(&harness).late_midi_notes, 0);
}

/// Clearing a window takes out exactly the notes inside it. The bounds are
/// half-open, so a clear aimed between two notes leaves both of them.
#[test]
fn clearing_a_window_removes_only_the_notes_inside_it() {
    const SCHEDULED: [u64; 3] = [10, 40, 70];
    const WINDOW_FROM: u64 = 32;
    const WINDOW_TO: u64 = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_notes(7, &SCHEDULED));
    harness.send(GraphCommand::ClearMidiNotes {
        plugin_id: 7,
        from_frame: WINDOW_FROM,
        to_frame: WINDOW_TO,
    });

    harness.render(96);

    assert_eq!(received_frames(&received), vec![10, 70]);
}

/// A batch past the store's free capacity is refused whole and counted.
/// Keeping the prefix that fits would silence an arbitrary tail of a
/// phrase and leave the caller nothing to notice it by.
#[test]
fn an_over_capacity_batch_is_refused_whole_and_counted() {
    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    let over_capacity: Vec<u64> =
        (0..crate::midi::note_store::MIDI_NOTE_STORE_CAPACITY as u64 + 1).collect();
    harness.send(schedule_notes(7, &over_capacity));

    assert_eq!(stored_note_count(&harness, 7), 0);
    assert_eq!(midi_diagnostics(&harness).midi_note_batches_refused, 1);

    harness.send(schedule_notes(7, &[5]));
    harness.render(32);

    assert_eq!(
        received_frames(&received),
        vec![5],
        "a refusal is about the batch, so the next batch that fits still applies"
    );
}

/// A note scheduled behind the playhead is stored and counted late, never
/// fired. Firing it would put it out of order against everything already
/// sounding, and dropping it would lose it for the next pass over its
/// frame.
#[test]
fn a_note_behind_the_playhead_is_stored_and_counted_late() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.render(BLOCK);

    harness.send(schedule_notes(7, &[0]));

    assert_eq!(midi_diagnostics(&harness).late_midi_notes, 1);

    harness.render(BLOCK);

    assert!(
        received_frames(&received).is_empty(),
        "a late note is not fired at the head of the next block"
    );

    harness.send(GraphCommand::SeekFrames(0));
    harness.render(BLOCK);

    assert_eq!(
        received_frames(&received),
        vec![2 * BLOCK as u64],
        "the stored note sounds on frame 0 of the pass that renders it, two blocks into \
         the render stream"
    );
}

/// An effect ships no note store, so a batch aimed at one is refused whole
/// and counted rather than reaching a device with nowhere to keep it.
#[test]
fn an_effect_without_a_store_refuses_scheduled_notes() {
    let mut harness = Harness::new(32);
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 1_024);
    let (instrument, received) = FrameRecordingInstrument::with_log();
    harness.send(GraphCommand::AddPlugin(7, instrument, None));
    harness.send(insert_track_device(1, effect(7), 0));
    harness.playing();

    harness.send(schedule_notes(7, &[5]));
    harness.render(32);

    assert_eq!(midi_diagnostics(&harness).midi_note_batches_refused, 1);
    assert!(received_frames(&received).is_empty());
}

/// A stopped transport sounds no scheduled note. The playhead stands still,
/// so every callback renders the same span: a note under it would retrigger
/// at the block rate for as long as the transport stayed stopped. Notes
/// written against the timeline are arrangement material exactly as a clip
/// is, and a stopped transport plays neither.
#[test]
fn a_stopped_transport_does_not_re_fire_a_scheduled_note_every_callback() {
    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.send(schedule_notes(7, &[5]));

    for _ in 0..3 {
        harness.render(32);
    }

    assert!(received_frames(&received).is_empty());
}

/// Two batches written against overlapping frames reach the instrument in
/// one non-decreasing run, whatever order their producers authored them
/// in. A plugin is owed a block's events in time order — CLAP requires it
/// — and two notes sharing a frame keep the order they were stored in,
/// which is the only order a producer can express for them.
#[test]
fn notes_scheduled_in_two_interleaving_batches_reach_the_instrument_in_frame_order() {
    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    harness.send(schedule_authored(7, &[(40, 63), (10, 60)]));
    harness.send(schedule_authored(7, &[(25, 62), (10, 61)]));

    harness.render(64);

    assert_eq!(
        received_notes(&received),
        vec![
            (10, 60, true),
            (10, 61, true),
            (25, 62, true),
            (40, 63, true),
        ],
        "the two batches merge into one run in frame order, the pair on frame 10 in the \
         order the batches carrying them arrived"
    );
}

/// Stopping the transport releases every note the store has sounded. The
/// playhead stands still, so the frame each note's note-off was written
/// for is never rendered, and the instrument would hold those keys for as
/// long as the transport stayed stopped.
///
/// A note the store already released is not released twice: its note-off
/// was delivered where the producer wrote it, and a second one is a
/// message the instrument never asked for.
#[test]
fn stopping_the_transport_releases_every_note_the_store_has_sounded() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(
        7,
        &[(10, 60, true), (20, 61, true), (30, 61, false)],
    ));

    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        received_notes(&received),
        vec![
            (10, 60, true),
            (20, 61, true),
            (30, 61, false),
            (BLOCK as u64, 60, false),
        ],
        "only the note still sounding is released, at the head of what renders next"
    );
}

/// A locate while playing releases every note the store has sounded. The
/// playhead leaves the frames those notes' note-offs were written for
/// behind, so nothing is going to render them.
///
/// A note scheduled past the locate target sounds on its own frame in the
/// same block. Without it the release alone would read the same whether
/// the locate resumed playback or silenced the instrument for good.
#[test]
fn a_locate_while_playing_releases_every_note_the_store_has_sounded() {
    const BLOCK: usize = 64;
    const LOCATE_TO: u64 = 4_096;
    const AFTER_LOCATE: u64 = 10;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(
        7,
        &[
            (10, 60, true),
            (700, 60, false),
            (LOCATE_TO + AFTER_LOCATE, 62, true),
        ],
    ));

    harness.render(BLOCK);
    harness.send(GraphCommand::SeekFrames(LOCATE_TO));
    harness.render(BLOCK);

    assert_eq!(
        received_notes(&received),
        vec![
            (10, 60, true),
            (BLOCK as u64, 60, false),
            (BLOCK as u64 + AFTER_LOCATE, 62, true),
        ],
        "the note sounding when the playhead moved is released at the head of what plays \
         from the new position, and the new position goes on playing"
    );
}

/// A master insert's stamps are measured from the callback's first frame,
/// not from the span's.
///
/// The master insert chain drains once per callback over the whole buffer,
/// so a device there is handed one block covering every span. Stamping it
/// from the span would put every delivery after a loop seam a seam's worth
/// early — and out of order behind the deliveries before it, which is a
/// block no plugin is allowed to be handed.
///
/// [`GraphCommand::AddPlugin`] with a store is the registration Crumbs
/// takes, and it places the device on the master chain.
#[test]
fn a_master_chain_instrument_is_stamped_from_the_callback_start_across_a_loop_seam() {
    const LOOP_END: u64 = 512;
    const CALLBACK: usize = 640;
    const NOTE_ON: u64 = 8;

    let mut harness = Harness::new(32);
    let (instrument, received) = FrameRecordingInstrument::with_log();
    harness.send(GraphCommand::AddPlugin(
        7,
        instrument,
        Some(MidiNoteStore::new()),
    ));
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.playing();
    harness.send(schedule_notes(7, &[NOTE_ON]));

    harness.render(CALLBACK);

    assert_eq!(
        received_notes(&received),
        vec![
            (NOTE_ON, 60, true),
            (LOOP_END, 60, false),
            (LOOP_END + NOTE_ON, 60, true),
        ],
        "the second pass is stamped from the callback's start, past the seam, and the \
         whole block reads in non-decreasing time"
    );
}
