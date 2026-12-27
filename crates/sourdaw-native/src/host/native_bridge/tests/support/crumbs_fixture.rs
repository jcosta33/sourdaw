//! Shared Crumbs slot and ring fixtures.

use super::*;

/// Build a slot the way create_crumbs wires it in production: handoff
/// enabled, commit/recycle rings attached. Returns the slot plus the
/// command-side ring endpoints a test can drive.
pub(crate) fn crumbs_slot_with_rings() -> (
    CrumbsPluginSlot,
    CrumbsCommandSender,
    rtrb::Consumer<PendingRecordingCommit>,
    rtrb::Producer<RecordBufferPair>,
) {
    let (tx, rx) = rtrb::RingBuffer::new(8);
    let (commit_tx, commit_rx) = rtrb::RingBuffer::new(2);
    let (recycle_tx, recycle_rx) = rtrb::RingBuffer::new(2);
    let metering = Arc::new(CrumbsMetering::default());
    let mut engine = CrumbsEngine::with_metering(48_000.0, Arc::clone(&metering));
    engine.enable_commit_handoff();
    let (retired_tx, _retired_rx) = rtrb::RingBuffer::new(2);
    let slot = CrumbsPluginSlot::new(
        engine,
        rx,
        commit_tx,
        recycle_rx,
        retired_tx,
        Arc::new(CrumbsSlotLifetime::default()),
        metering,
    );
    (slot, CrumbsCommandSender::new(tx), commit_rx, recycle_tx)
}

/// One chunk of the engine's input tap, as the render callback hands it
/// to the bus.
pub(crate) fn capture_block<'a>(
    left: &'a [f32],
    right: &'a [f32],
    served: bool,
) -> CaptureInputBlock<'a> {
    CaptureInputBlock {
        left,
        right,
        frames: left.len(),
        served,
        latency_frames: 0,
        position_frames: 0,
    }
}

/// Run one master-chain block over silent output scratch — the pass the
/// scheduler makes on this slot every callback, whether or not the tap
/// delivered anything.
pub(crate) fn render_block(slot: &mut CrumbsPluginSlot, frames: usize) {
    let mut left = vec![0.0f32; frames];
    let mut right = vec![0.0f32; frames];
    slot.process_with_events(
        &mut left,
        &mut right,
        frames,
        &[],
        &TransportState::default(),
    );
}

/// Queue the commands that make a slot sound: a sample, made active, and a
/// note at the root so nothing is transposed.
pub(crate) fn queue_a_sounding_note(tx: &mut CrumbsCommandSender) {
    use daw_dsp::crumbs::sample::SampleData;

    tx.push(CrumbsCommand::AddSample {
        id: 1,
        data: Arc::new(SampleData::from_mono(vec![0.1; 4800], 48_000)),
    })
    .unwrap();
    tx.push(CrumbsCommand::SetActiveSample(1)).unwrap();
    tx.push(CrumbsCommand::NoteOn {
        note: 60,
        velocity: 100,
    })
    .unwrap();
}

/// A sample the slot can sound, with no note pressed: the engine holds it
/// and answers a later note-on with a voice.
pub(crate) fn queue_a_loaded_sample(tx: &mut CrumbsCommandSender) {
    use daw_dsp::crumbs::sample::SampleData;

    tx.push(CrumbsCommand::AddSample {
        id: 1,
        data: Arc::new(SampleData::from_mono(vec![0.1; 4800], 48_000)),
    })
    .unwrap();
    tx.push(CrumbsCommand::SetActiveSample(1)).unwrap();
}
