//! The Crumbs slot: capture takes, arming, voicing and metering.

use super::support::*;
use super::*;

/// Wiring-boundary regression (ledger #508 row 24): what an armed take
/// holds is the capture block the slot was fed, channel for channel.
/// Pre-fix the input was never delivered at all, so an armed recording
/// captured silence end-to-end.
#[test]
fn first_served_block_acknowledges_each_take_and_preserves_its_transient() {
    crate::commands::crumbs::tests::first_served_native_take_probe();
}

#[test]
fn joining_take_waits_through_refill_despite_period_first_serve() {
    crate::commands::crumbs::tests::joining_native_take_probe();
}

#[cfg(debug_assertions)]
#[test]
fn take_callback_transitions_never_allocate_or_free() {
    crate::commands::crumbs::tests::callback_lifecycle_probe();
    let (mut slot, mut tx, _commits, _recycle) = crumbs_slot_with_rings();
    for _ in 0..2 {
        assert!(slot
            .commit_tx
            .push(PendingRecordingCommit {
                left: vec![0.0; 8],
                right: vec![0.0; 8],
                sample_rate: 48_000,
                target_pad: 0,
            })
            .is_ok());
    }
    tx.push(CrumbsCommand::SetMode(CrumbsMode::Record)).unwrap();
    tx.push(CrumbsCommand::ArmRecording {
        threshold: 0.1,
        target_pad: 0,
        max_duration_secs: 1.0,
    })
    .unwrap();
    let audio = [0.5; 128];
    assert_no_alloc::assert_no_alloc(|| {
        slot.process_capture_input(capture_block(&audio, &audio, true))
    });
    tx.push(CrumbsCommand::StopRecording).unwrap();
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];
    assert_no_alloc::assert_no_alloc(|| slot.process_audio(&mut left, &mut right, 128));
    assert!(
        slot.pending_commit.is_some(),
        "full commit ring retains PCM on the slot"
    );
}

#[test]
fn crumbs_slot_records_the_capture_block_it_is_fed() {
    use daw_dsp::crumbs::types::{CrumbsMode, RecordState};

    let (mut slot, mut tx, mut commit_rx, _recycle_tx) = crumbs_slot_with_rings();

    tx.push(CrumbsCommand::SetMode(CrumbsMode::Record)).unwrap();
    tx.push(CrumbsCommand::ArmRecording {
        threshold: 0.01,
        target_pad: 3,
        max_duration_secs: 10.0,
    })
    .unwrap();
    render_block(&mut slot, 128);
    assert_eq!(
        slot.engine.record_state(),
        RecordState::Armed,
        "the master-chain pass must drain the arm command"
    );

    // Distinct channels, so a swapped feed cannot pass.
    let frames = 256;
    let left = vec![0.5f32; frames];
    let right = vec![0.25f32; frames];
    slot.process_capture_input(capture_block(&left, &right, true));

    assert_eq!(
        slot.engine.record_state(),
        RecordState::Recording,
        "an over-threshold capture block must start the take"
    );

    tx.push(CrumbsCommand::StopRecording).unwrap();
    render_block(&mut slot, 128);

    assert_eq!(slot.engine.record_state(), RecordState::Idle);
    // Handoff mode: the take leaves the engine over the commit ring; the
    // engine pool is updated later by the command side (off-RT).
    assert_eq!(slot.engine.sample_pool().count(), 0);
    let commit = commit_rx
        .pop()
        .expect("stopping an armed take must hand a commit to the ring");
    assert_eq!(commit.left.len(), frames);
    assert_eq!(commit.right.len(), frames);
    assert!(
        commit.left.iter().all(|&s| (s - 0.5).abs() < 1.0e-6),
        "the take's left channel must hold the captured left channel"
    );
    assert!(
        commit.right.iter().all(|&s| (s - 0.25).abs() < 1.0e-6),
        "the take's right channel must hold the captured right channel"
    );
    assert_eq!(commit.sample_rate, 48_000);
    assert_eq!(commit.target_pad, 3);
}

/// PR #564 review (blocking), on the tap driver: the render pass runs on
/// output scratch that carries no input, and the scheduler runs it on
/// this slot every block. It must add nothing to a take — a take spanning
/// two capture blocks holds those two blocks and no third thing.
#[test]
fn crumbs_take_holds_only_capture_blocks_across_render_passes() {
    use daw_dsp::crumbs::types::{CrumbsMode, RecordState};

    let (mut slot, mut tx, mut commit_rx, _recycle_tx) = crumbs_slot_with_rings();

    tx.push(CrumbsCommand::SetMode(CrumbsMode::Record)).unwrap();
    tx.push(CrumbsCommand::ArmRecording {
        threshold: 0.01,
        target_pad: 3,
        max_duration_secs: 10.0,
    })
    .unwrap();
    render_block(&mut slot, 128);

    let left = vec![0.5f32; 128];
    let right = vec![0.5f32; 128];
    slot.process_capture_input(capture_block(&left, &right, true));
    assert_eq!(slot.engine.record_state(), RecordState::Recording);

    // A whole device buffer of master-chain passes between the two
    // capture blocks, in the callback's own chunk size.
    for _ in 0..32 {
        render_block(&mut slot, 128);
    }

    slot.process_capture_input(capture_block(&left, &right, true));

    tx.push(CrumbsCommand::StopRecording).unwrap();
    render_block(&mut slot, 128);

    let commit = commit_rx
        .pop()
        .expect("stopping an armed take must hand a commit to the ring");
    assert_eq!(
        commit.left.len(),
        256,
        "the take must be the two captured blocks alone (got {} frames)",
        commit.left.len()
    );
    assert!(
        commit.left.iter().all(|&s| (s - 0.5).abs() < 1.0e-6),
        "render-pass scratch must not reach the take"
    );
}

/// A capture dropout is a hole in the recorded time, not a cut in it. An
/// unserved block carries zeros and is recorded all the same, so the
/// frames after it stay where the musician played them instead of being
/// pulled earlier by the length of the gap.
#[test]
fn crumbs_take_holds_an_unserved_capture_block_as_its_own_silence() {
    use daw_dsp::crumbs::types::CrumbsMode;

    let (mut slot, mut tx, mut commit_rx, _recycle_tx) = crumbs_slot_with_rings();

    tx.push(CrumbsCommand::SetMode(CrumbsMode::Record)).unwrap();
    tx.push(CrumbsCommand::ArmRecording {
        threshold: 0.01,
        target_pad: 3,
        max_duration_secs: 10.0,
    })
    .unwrap();
    render_block(&mut slot, 128);

    const DROPOUT_FRAMES: usize = 64;
    let played = vec![0.5f32; 128];
    let dropout = vec![0.0f32; DROPOUT_FRAMES];

    slot.process_capture_input(capture_block(&played, &played, true));
    slot.process_capture_input(capture_block(&dropout, &dropout, false));
    slot.process_capture_input(capture_block(&played, &played, true));

    tx.push(CrumbsCommand::StopRecording).unwrap();
    render_block(&mut slot, 128);

    let commit = commit_rx
        .pop()
        .expect("stopping an armed take must hand a commit to the ring");
    assert_eq!(
        commit.left.len(),
        128 + DROPOUT_FRAMES + 128,
        "an unserved block must occupy its own duration in the take"
    );
    assert!(
        commit.left[128..128 + DROPOUT_FRAMES]
            .iter()
            .all(|&s| s == 0.0),
        "the dropout must read as silence where it happened"
    );
    assert!(
        commit.left[128 + DROPOUT_FRAMES..]
            .iter()
            .all(|&s| (s - 0.5).abs() < 1.0e-6),
        "audio after the dropout must resume after it, not in place of it"
    );
}

/// PR #579 review (blocking): a re-arm whose ArmRecording command is
/// processed in the same block that adopts the just-recycled buffers
/// must find capacity. Pre-fix the adoption ran AFTER the command
/// drain, so the arm was silently refused (record_state stayed Idle —
/// silent take loss on fast stop→record).
#[test]
fn crumbs_rearm_right_after_drained_commit_finds_recycled_capacity() {
    use daw_dsp::crumbs::types::{CrumbsMode, RecordState};

    let (mut slot, mut tx, mut commit_rx, mut recycle_tx) = crumbs_slot_with_rings();

    tx.push(CrumbsCommand::SetMode(CrumbsMode::Record)).unwrap();
    tx.push(CrumbsCommand::ArmRecording {
        threshold: 0.01,
        target_pad: 3,
        max_duration_secs: 10.0,
    })
    .unwrap();

    // Take one take and stop it.
    render_block(&mut slot, 128);
    let left = vec![0.5f32; 128];
    let right = vec![0.5f32; 128];
    slot.process_capture_input(capture_block(&left, &right, true));
    tx.push(CrumbsCommand::StopRecording).unwrap();
    render_block(&mut slot, 128);
    let commit = commit_rx.pop().expect("take handed to the commit ring");

    // Simulate the command side (arm_recording's drain): clone the take
    // off-thread, then return the emptied buffers BEFORE the ArmRecording
    // command reaches the engine.
    let (mut buf_left, mut buf_right) = (commit.left, commit.right);
    buf_left.clear();
    buf_right.clear();
    recycle_tx.push((buf_left, buf_right)).unwrap();
    tx.push(CrumbsCommand::ArmRecording {
        threshold: 0.01,
        target_pad: 3,
        max_duration_secs: 10.0,
    })
    .unwrap();

    // One master-chain block: must adopt the recycled pair, THEN process
    // the arm — in that order.
    render_block(&mut slot, 128);

    assert_eq!(
        slot.engine.record_state(),
        RecordState::Armed,
        "re-arm immediately after a drained commit must find recycled capacity"
    );

    // And the re-armed recorder actually captures the next take.
    slot.process_capture_input(capture_block(&left, &right, true));
    assert_eq!(slot.engine.record_state(), RecordState::Recording);
}

/// The same wiring must leave the engine untouched when it is not armed:
/// a capture block in a non-Record mode captures nothing.
#[test]
fn crumbs_slot_ignores_record_input_when_not_armed() {
    let (mut slot, _tx, mut commit_rx, _recycle_tx) = crumbs_slot_with_rings();

    // No SetMode(Record), no ArmRecording — default mode.
    let left = vec![0.5f32; 256];
    let right = vec![0.5f32; 256];
    slot.process_capture_input(capture_block(&left, &right, true));
    slot.process_capture_input(capture_block(&left, &right, true));
    render_block(&mut slot, 128);

    assert!(
        commit_rx.pop().is_err(),
        "an unarmed slot must hand no take to the commit ring"
    );
    assert_eq!(slot.engine.sample_pool().count(), 0);
    assert_eq!(slot.engine.active_sample_id(), None);
}

/// The wrapper is transparent: what the slot voices from the engine's note
/// store is sample-for-sample what the bare `CrumbsEngine` voices from the
/// same note at the same frame.
///
/// This is the claim the strip splice rests on. The slot now renders inside
/// a track's chain rather than on the master insert chain, so the audio a
/// musician hears is whatever this wrapper puts into the generator scratch
/// the chain hands it — and nothing between the note store and
/// `CrumbsEngine::process_block` may colour, delay, or gate it.
///
/// One block of 512 frames, the note at offset 0, so the wrapper's own
/// segmenting reduces to the single unconditional tail render and the two
/// paths are comparable at all.
#[test]
fn the_crumbs_slot_voices_its_note_store_events_like_the_bare_engine() {
    use daw_dsp::crumbs::sample::SampleData;

    const FRAMES: usize = 512;

    let sample = Arc::new(SampleData::from_mono(vec![0.1; 4800], 48_000));

    let (mut slot, mut tx, _commit, _recycle) = crumbs_slot_with_rings();
    tx.push(CrumbsCommand::AddSample {
        id: 1,
        data: Arc::clone(&sample),
    })
    .unwrap();
    tx.push(CrumbsCommand::SetActiveSample(1)).unwrap();

    let mut slot_left = vec![0.0f32; FRAMES];
    let mut slot_right = vec![0.0f32; FRAMES];
    slot.process_with_events(
        &mut slot_left,
        &mut slot_right,
        FRAMES,
        &[engine_note(60, 100, 0, true, 0)],
        &TransportState::default(),
    );

    // The same engine, built the same way, driven by the commands the
    // wrapper's own `dispatch_note` would have issued.
    let mut bare = CrumbsEngine::with_metering(48_000.0, Arc::new(CrumbsMetering::default()));
    bare.enable_commit_handoff();
    bare.handle_command(CrumbsCommand::AddSample {
        id: 1,
        data: sample,
    });
    bare.handle_command(CrumbsCommand::SetActiveSample(1));
    bare.handle_command(CrumbsCommand::NoteOn {
        note: 60,
        velocity: 100,
    });
    let mut bare_left = vec![0.0f32; FRAMES];
    let mut bare_right = vec![0.0f32; FRAMES];
    bare.process_block(&mut bare_left, &mut bare_right);

    assert!(
        bare_left.iter().any(|&sample| sample != 0.0),
        "two silent blocks would make the comparison vacuous"
    );
    assert_eq!(
        slot_left, bare_left,
        "the wrapper must add nothing of its own to the left channel"
    );
    assert_eq!(
        slot_right, bare_right,
        "the wrapper must add nothing of its own to the right channel"
    );
}

/// A note the engine stamps for a frame inside the block sounds from that
/// frame, not from the block's head.
///
/// The slot is the built-in sampler's whole render path, so a block whose
/// events are all dispatched before the render puts every note up to a
/// buffer early — audible timing the engine's own delivery took care to
/// get right, thrown away at the last hop.
#[test]
fn a_crumbs_note_scheduled_inside_the_block_sounds_from_its_offset() {
    const FRAMES: usize = 512;
    const ONSET: usize = 300;

    let (mut slot, mut tx, _commit, _recycle) = crumbs_slot_with_rings();
    queue_a_loaded_sample(&mut tx);

    let mut left = vec![0.0f32; FRAMES];
    let mut right = vec![0.0f32; FRAMES];
    slot.process_with_events(
        &mut left,
        &mut right,
        FRAMES,
        &[engine_note(60, 100, 0, true, ONSET as u32)],
        &TransportState::default(),
    );

    assert!(
        left[..ONSET].iter().all(|&sample| sample == 0.0)
            && right[..ONSET].iter().all(|&sample| sample == 0.0),
        "nothing sounds before the frame the note was written for"
    );
    assert!(
        left[ONSET..].iter().any(|&sample| sample != 0.0),
        "the note sounds from its own frame, or this test proves nothing"
    );
}

/// A block rendered in segments must publish the peak of the whole block,
/// not the peak of any one segment.
///
/// `CrumbsEngine::process_block` measures and publishes only the slice it
/// was just handed. Splitting a block at each MIDI event's offset calls it
/// once per segment, so the raw per-segment publish leaves the atomics
/// holding only the last-rendered segment's own peak. Three events put
/// the block's loudest audio in the second of four segments — neither the
/// first loop iteration nor, crucially, the *last* one — which no single
/// segment's own peak can stand in for. A publish that merely tracks the
/// final segment rendered (whether that segment comes from the in-loop
/// render or the unconditional tail) would pass a test whose loudest
/// segment happened to be that last one; putting the loudest segment in
/// the middle of the loop is what makes the assertion mean something.
#[test]
fn a_segmented_crumbs_block_publishes_the_peak_of_the_whole_block() {
    const FRAMES: usize = 512;
    const NOTE_ON_OFFSET: usize = 100;
    const NOTE_OFF_OFFSET: usize = 300;
    const REDUNDANT_NOTE_OFF_OFFSET: usize = 450;

    let (mut slot, mut tx, _commit, _recycle) = crumbs_slot_with_rings();
    // Loaded but not pressed, so the first segment is silent and the note
    // sounds from the offset the note-on names.
    queue_a_loaded_sample(&mut tx);

    let mut left = vec![0.0f32; FRAMES];
    let mut right = vec![0.0f32; FRAMES];
    slot.process_with_events(
        &mut left,
        &mut right,
        FRAMES,
        &[
            engine_note(60, 100, 0, true, NOTE_ON_OFFSET as u32),
            engine_note(60, 100, 0, false, NOTE_OFF_OFFSET as u32),
            // A second note-off on the same note, already releasing:
            // `CrumbsEnvelope::note_off` only moves a non-idle envelope
            // into `Release`, so this is a no-op on the audio. Its only
            // job is to split the decaying tail into two loop segments,
            // so the loudest segment (the sustain plateau above) sits
            // before the *last* loop iteration rather than being it.
            engine_note(60, 100, 0, false, REDUNDANT_NOTE_OFF_OFFSET as u32),
        ],
        &TransportState::default(),
    );

    let peak_of = |slice: &[f32]| slice.iter().fold(0.0f32, |peak, &s| peak.max(s.abs()));
    let block_peak = peak_of(&left);
    let head_peak = peak_of(&left[..NOTE_ON_OFFSET]);
    let sustain_peak = peak_of(&left[NOTE_ON_OFFSET..NOTE_OFF_OFFSET]);
    let decay_peak = peak_of(&left[NOTE_OFF_OFFSET..REDUNDANT_NOTE_OFF_OFFSET]);
    let tail_peak = peak_of(&left[REDUNDANT_NOTE_OFF_OFFSET..]);

    assert_eq!(
        sustain_peak, block_peak,
        "the loudest audio must sit in the sustain segment, or this test proves nothing"
    );
    assert!(
        head_peak < block_peak && decay_peak < block_peak && tail_peak < block_peak,
        "only the sustain segment may reach the block's peak, or this test proves \
         nothing"
    );
    assert_eq!(
        slot.engine.read_peak_left(),
        block_peak,
        "a segmented block must publish the peak of the whole block, not the peak of \
         any one segment"
    );
}

/// The slot is one member of the native master chain, and
/// `CrumbsEngine::process_block` sums into the buffers it is handed. It
/// must never zero them: on the master chain they carry what every member
/// ordered ahead of this one already wrote, and clearing them erases that
/// audio while the slot's own voice still comes out — so the chain sounds
/// plausible and everything upstream of the sampler is gone.
#[test]
fn crumbs_slot_adds_its_voice_into_the_mix_it_is_handed() {
    const FRAMES: usize = 128;
    const MIX_L: f32 = 0.25;
    const MIX_R: f32 = 0.5;

    // An idle slot must hand the mix back exactly as it found it.
    let (mut idle, _idle_tx, _idle_commit, _idle_recycle) = crumbs_slot_with_rings();
    let mut left = vec![MIX_L; FRAMES];
    let mut right = vec![MIX_R; FRAMES];
    idle.process_with_events(
        &mut left,
        &mut right,
        FRAMES,
        &[],
        &TransportState::default(),
    );
    assert!(
        left.iter().all(|&s| s == MIX_L) && right.iter().all(|&s| s == MIX_R),
        "an idle slot must leave the mix it was handed untouched"
    );

    // A sounding slot must add to it. Two slots driven identically differ
    // only in what they were handed, so their difference is the mix itself,
    // frame for frame — which holds however the voice or the master gain
    // ramps, because both ramp the same way.
    let (mut voice_only, mut voice_tx, _voice_commit, _voice_recycle) = crumbs_slot_with_rings();
    let (mut over_mix, mut mix_tx, _mix_commit, _mix_recycle) = crumbs_slot_with_rings();
    queue_a_sounding_note(&mut voice_tx);
    queue_a_sounding_note(&mut mix_tx);

    let mut bare_left = vec![0.0f32; FRAMES];
    let mut bare_right = vec![0.0f32; FRAMES];
    voice_only.process_with_events(
        &mut bare_left,
        &mut bare_right,
        FRAMES,
        &[],
        &TransportState::default(),
    );

    let mut mixed_left = vec![MIX_L; FRAMES];
    let mut mixed_right = vec![MIX_R; FRAMES];
    over_mix.process_with_events(
        &mut mixed_left,
        &mut mixed_right,
        FRAMES,
        &[],
        &TransportState::default(),
    );

    assert!(
        bare_left.iter().any(|&s| s != 0.0),
        "the triggered voice must actually sound, or this test proves nothing"
    );
    for frame in 0..FRAMES {
        assert!(
            (mixed_left[frame] - (bare_left[frame] + MIX_L)).abs() < 1.0e-6,
            "frame {frame}: the slot must add its voice to the mix, not replace it"
        );
        assert!(
            (mixed_right[frame] - (bare_right[frame] + MIX_R)).abs() < 1.0e-6,
            "frame {frame}: the slot must add its voice to the mix, not replace it"
        );
    }
}
