//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::sync::Mutex;

use crate::midi::note_store::MidiNoteStore;
use crate::plugin_slot::NativePlugin;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::transport_map::LoopRegion;
// @generated-imports-end

/// A loop wrap releases a note whose note-off lies past the seam. The pass
/// never reaches that frame, so without the release the note is held while
/// the region starts again — and every further pass presses the same key
/// once more.
#[test]
fn a_loop_wrap_releases_a_note_whose_note_off_lies_past_the_seam() {
    const LOOP_END: u64 = 512;
    const NOTE_ON: u64 = 10;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.playing();
    harness.send(schedule_phrase(7, &[(NOTE_ON, 60, true), (700, 60, false)]));

    // One callback holding both passes, so the seam falls inside it and
    // the release is measured against the same render stream as the notes.
    harness.render(2 * LOOP_END as usize);

    assert_eq!(
        received_notes(&received),
        vec![
            (NOTE_ON, 60, true),
            (LOOP_END, 60, false),
            (LOOP_END + NOTE_ON, 60, true),
        ],
        "the release lands on the seam, before the second pass presses the note again"
    );
}

/// A stored note's release is owed exactly as a live note's is while its
/// device [`ActiveEffect::receives_no_block`]: a bypassed device is handed
/// no buffer, so a note-off falling due against it cannot be spent there
/// without lifting a key on nobody. `enqueue_due_midi_notes` gates on the
/// same check `enqueue_midi` and `release_sounding_notes` already state,
/// so the note-off is neither delivered nor cleared from `sounding` — the
/// bit stays held, and the release stays owed to
/// [`AudioScheduler::pay_owed_releases`], which pays it at the
/// head of the first block the device runs again.
#[test]
fn a_bypassed_device_keeps_the_stored_note_release_it_owes_until_it_runs_again() {
    const BLOCK: u64 = 64;
    // Inside the second block, so the block that renders it is the one
    // bypass is already in effect for.
    const NOTE_OFF: u64 = BLOCK + 6;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(7, &[(0, 60, true), (NOTE_OFF, 60, false)]));

    // The note-on lands while the device still runs.
    harness.render(BLOCK as usize);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true)],
        "the note-on is delivered while the device runs"
    );

    // Bypassed before the block that would have delivered the note-off.
    harness.send(GraphCommand::SetBypass(7, true));
    harness.render(BLOCK as usize);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true)],
        "the note-off falling due while bypassed is dropped at the door, not delivered"
    );

    // Un-bypassing pays the release still owed, at the head of the first
    // block the device is handed again.
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK as usize);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true), (BLOCK, 60, false)],
        "the owed release lands at the head of the first block the device runs again, exactly \
         once — the bypassed block was never processed, so the recording instrument's own \
         frame counter never advanced past it"
    );
}

/// A stop's release survives a bypass landing later in the same drain.
///
/// `update_graph` drains the whole command ring before anything renders,
/// so the drain that carries the stop can carry a `SetBypass` after it.
/// Paying the release at the stop's own command would push the note-offs
/// into `pending_midi` with the sounding bits already spent; the bypassed
/// arm then discards the buffer unread and the key stays held for the
/// life of the device — sounding again, with no note-on, the moment the
/// device comes back. The release is recorded at the trigger and paid at
/// the end of the drain, for exactly the devices the drain has left
/// receiving a block.
#[test]
fn a_stop_release_survives_a_bypass_later_in_the_same_drain() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(7, live_note_on(60)));
    harness.render(BLOCK);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true)],
        "the live note is sounding when the drain under test runs"
    );

    // One drain: the stop owes the release, the bypass takes the device
    // away before anything renders.
    harness.send_in_one_drain([
        GraphCommand::SetTransport(TransportState::default()),
        GraphCommand::SetBypass(7, true),
    ]);
    harness.render(BLOCK);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true)],
        "the bypassed arm delivers nothing, and the stop's release is not spent on it"
    );

    // Un-bypassing hands the device its first block since the stop, and
    // the release it owed is answered at the head of it.
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true), (BLOCK as u64, 60, false)],
        "the stop's release survives the same-drain bypass and lifts the key on un-bypass"
    );
}

/// A release owed on un-bypass is not spent by a re-bypass in the same
/// drain.
///
/// The un-bypass and the re-bypass are both in one command ring, and the
/// ring drains whole before the block runs: paying the owed releases at
/// the un-bypass transition would push them into `pending_midi` with the
/// sounding bits already cleared, the bypassed arm would discard the
/// buffer unread, and the key would stay held for the life of the device.
/// The record a transition leaves pays only where the device is actually
/// handed a block, so a device taken away again before it renders keeps
/// record and bits alike.
#[test]
fn a_resume_release_survives_a_re_bypass_in_the_same_drain() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(7, live_note_on(60)));
    harness.render(BLOCK);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true)],
        "the live note is sounding when the device is bypassed"
    );

    // The device is taken away while the key is down...
    harness.send(GraphCommand::SetBypass(7, true));
    harness.render(BLOCK);
    // ...and handed back, then taken away again, inside one drain.
    harness.send_in_one_drain([
        GraphCommand::SetBypass(7, false),
        GraphCommand::SetBypass(7, true),
    ]);
    harness.render(BLOCK);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true)],
        "the release is not spent on a drain whose block the device never received"
    );

    // The un-bypass that finally sticks pays the release exactly once.
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true), (BLOCK as u64, 60, false)],
        "exactly one note-off reaches the instrument, at the head of the block it is \
         finally handed"
    );
}

/// A stripped note's release survives its device being bypassed when the
/// clear lands.
///
/// The settlement answers its candidates once the whole drain has applied,
/// but a device the drain has left bypassed is handed no block, and the
/// bypassed arm discards `pending_midi` unread. Spending the sounding bit
/// at the settlement would throw the note-off away with nothing left to
/// re-owe it, so candidate and bit both wait for the first drain whose
/// block reaches the device.
#[test]
fn a_stripped_notes_release_survives_its_device_being_bypassed() {
    const BLOCK: usize = 64;
    const NOTE_OFF: u64 = 1_024;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(7, &[(0, 60, true), (NOTE_OFF, 60, false)]));

    // The note-on is delivered and sounds; the playhead is nowhere near
    // its note-off.
    harness.render(BLOCK);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true)],
        "the stored note-on is delivered while the device runs"
    );

    // Bypassed, then cleared: the window takes the note-off out of the
    // store, so the sounding note is owed a release the settlement can
    // only pay once a block reaches the device.
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(GraphCommand::ClearMidiNotes {
        plugin_id: 7,
        from_frame: NOTE_OFF - 1,
        to_frame: NOTE_OFF + 1,
    });
    harness.render(BLOCK);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true)],
        "the settlement is not spent on the bypassed block that cannot read it"
    );

    // Un-bypassing hands the device its first block since the clear, and
    // the release is answered at its head.
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    assert_eq!(
        received_notes(&received),
        vec![(0, 60, true), (BLOCK as u64, 60, false)],
        "the owed release reaches the instrument after un-bypass"
    );
}

/// Every processed block carries the current transport, whatever the MIDI
/// density.
///
/// An audio effect that never sees a note is dispatched through the same
/// `process_with_events` seam a note-bearing block is, on both arms that
/// run a native body — the track chain and the master insert. A plugin
/// that stages transport metadata must not have to wait for a note to
/// arrive, or it keeps playing against the tempo and position of the last
/// note-bearing block.
#[test]
fn an_audio_only_block_still_carries_the_current_transport() {
    const BLOCK: usize = 64;
    const CHAIN_DEVICE: usize = 8;
    const MASTER_DEVICE: usize = 9;

    fn recording_plugin() -> (Box<dyn NativePlugin>, SharedTransports, Arc<AtomicUsize>) {
        let transports = Arc::new(Mutex::new(Vec::new()));
        let audio_only_calls = Arc::new(AtomicUsize::new(0));
        let plugin = Box::new(TransportRecordingPlugin {
            transports: Arc::clone(&transports),
            audio_only_calls: Arc::clone(&audio_only_calls),
        });
        (plugin, transports, audio_only_calls)
    }

    let playing_at = |tempo: f64, beats: f64| TransportState {
        tempo,
        is_playing: true,
        song_pos_beats: beats,
        song_pos_seconds: beats * 60.0 / tempo,
        ..TransportState::default()
    };
    // The exact states the test sends, in the order it renders them: a
    // call whose transport is not the one in force when the block ran is
    // the staleness this exists to catch.
    let sent = [
        TransportState::default(),
        playing_at(132.0, 3.5),
        playing_at(90.0, 9.75),
        TransportState::default(),
    ];

    let mut harness = Harness::new(32);
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 8_192);
    let (chain_plugin, chain_transports, chain_audio_only) = recording_plugin();
    harness.send(GraphCommand::AddPlugin(CHAIN_DEVICE, chain_plugin, None));
    harness.send(insert_track_device(1, effect(CHAIN_DEVICE), 0));
    let (master_plugin, master_transports, master_audio_only) = recording_plugin();
    harness.send(GraphCommand::AddPlugin(MASTER_DEVICE, master_plugin, None));

    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(sent[1]));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(sent[2]));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(sent[3]));
    harness.render(BLOCK);

    let expected: Vec<RecordedTransport> = sent
        .iter()
        .map(|transport| RecordedTransport::of(transport, BLOCK))
        .collect();
    assert_eq!(
        *chain_transports.lock().expect("the transport log"),
        expected,
        "every track-chain block carries the transport in force when it ran"
    );
    assert_eq!(
        *master_transports.lock().expect("the transport log"),
        expected,
        "every master-insert block carries the transport in force when it ran"
    );
    assert_eq!(
        chain_audio_only.load(Ordering::Relaxed),
        0,
        "no block reached the track-chain device through the transport-less path"
    );
    assert_eq!(
        master_audio_only.load(Ordering::Relaxed),
        0,
        "no block reached the master insert through the transport-less path"
    );
}

/// A release the pending buffer has no room for leaves its note held, and
/// the next trigger owes it again.
///
/// The key is down either way. Counting the overflow and dropping the bit
/// that records the note turns one refused event into a key nothing can
/// ever lift, because every later trigger walks a set that no longer knows
/// the note is sounding.
#[test]
fn a_release_the_pending_buffer_refuses_is_retried_on_the_next_trigger() {
    const LOOP_END: u64 = 512;
    const LEAD_IN: usize = 64;
    const CALLBACK: usize = 640;
    const NOTE_ON: u64 = 5;
    /// One scheduled note-on per frame below the seam, which is what fills
    /// the master insert's pending buffer to its capacity before the wrap
    /// asks for a release. They all press the note already sounding, so the
    /// sounding set still holds exactly one note when the wrap arrives.
    const FILL_FROM: u64 = LOOP_END - crate::midi_fx::MIDI_EVENT_BUFFER_CAPACITY as u64;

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

    let phrase: Vec<(u64, u8, bool)> = std::iter::once((NOTE_ON, 60, true))
        .chain((FILL_FROM..LOOP_END).map(|frame| (frame, 60, true)))
        .collect();
    harness.send(schedule_phrase(7, &phrase));

    harness.render(LEAD_IN);
    assert_eq!(
        received_notes(&received),
        vec![(NOTE_ON, 60, true)],
        "the note is sounding when the callback under test begins"
    );
    let overflows_before = midi_diagnostics(&harness).scheduler_event_buffer_overflows;

    // One callback holding the rest of the pass, the seam, and the start of
    // the next pass — so the wrap's release is asked for against a buffer
    // the span before it has already filled.
    harness.render(CALLBACK);

    assert_eq!(
        midi_diagnostics(&harness).scheduler_event_buffer_overflows - overflows_before,
        2,
        "the full buffer refused two events: the wrap's release, and the note-on the pass \
         after the seam renders again"
    );
    assert!(
        received_notes(&received)
            .iter()
            .all(|(_, _, is_note_on)| *is_note_on),
        "no note-off reached the instrument in the callback that refused the release"
    );

    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(LEAD_IN);

    assert_eq!(
        received_notes(&received).last().copied(),
        Some(((LEAD_IN + CALLBACK) as u64, 60, false)),
        "the stop still knows the note is sounding and releases it at the head of what \
         renders next"
    );
}
