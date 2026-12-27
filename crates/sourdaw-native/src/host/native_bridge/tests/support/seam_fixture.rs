//! Shared recording slot and block helpers for seam and retention tests.

use super::*;

// ── Retention across a bypassed block ──────────────────────────────────
//
// A block the runtime could not be handed — non-RT control owning the
// access seam, an unloading or inactive instance — is bypassed, and the
// scheduler clears the buffer it handed over all the same. #3655 was the
// note-off that clearing destroyed. The slot's retention queue is the
// defined recovery, and these tests are what fails if it stops keeping
// what a declined block owed.

/// A slot whose note log and control seam the test drives directly.
pub(crate) fn seam_recording_slot() -> (
    HostedPluginSlot<MidiRecordingPlugin>,
    Arc<SharedHostedPlugin<MidiRecordingPlugin>>,
    RecordedNotes,
) {
    let notes = Arc::new(Mutex::new(Vec::new()));
    let shared = Arc::new(SharedHostedPlugin::new(MidiRecordingPlugin {
        processing: Arc::new(ProcessingGate::default()),
        notes: Arc::clone(&notes),
    }));
    (HostedPluginSlot::new(Arc::clone(&shared)), shared, notes)
}

pub(crate) fn render_block_with_events(
    slot: &mut HostedPluginSlot<MidiRecordingPlugin>,
    events: &[MidiNoteEvent],
) {
    let mut left = [0.0f32; 64];
    let mut right = [0.0f32; 64];
    slot.process_with_events(
        &mut left,
        &mut right,
        64,
        events,
        &TransportState::default(),
    );
}
