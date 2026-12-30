//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use std::any::Any;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::NativePlugin;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::midi_fx_kind::MidiFxKind;
use crate::scheduler::tests::support::*;
use crate::timeline::TimelineTrack;
use crate::transport_map::LoopRegion;
use crate::transport_map::TempoMap;
use crate::transport_map::TempoSegment;
use crate::transport_map::TimeSignatureMap;
use crate::transport_map::TimeSignatureSegment;
use crate::transport_map::TransportMaps;
// @generated-imports-end

/// Counts the note-ons its chain hands it, so a MIDI FX whose clock is the
/// transport can be observed by how often it fires rather than by reading
/// its own state.
struct NoteOnCountingPlugin {
    note_ons: Arc<AtomicUsize>,
}

impl NativePlugin for NoteOnCountingPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

    fn process_with_events(
        &mut self,
        _left: &mut [f32],
        _right: &mut [f32],
        _num_samples: usize,
        midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        let note_ons = midi_events.iter().filter(|event| event.is_note_on).count();
        self.note_ons.fetch_add(note_ons, Ordering::Relaxed);
    }

    fn name(&self) -> &str {
        "note-on-counting-plugin"
    }

    fn accepts_midi(&self) -> bool {
        true
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// The device period the transport tests render on: small enough that a
/// tempo-driven step lands close to the frame it names, and a divisor of
/// one second at 48 kHz so a test can split its render on a second.
const TRANSPORT_TEST_BLOCK: usize = 480;

/// Render `frames` frames the way a device does — a sequence of callbacks,
/// not one buffer. `process_block` clamps a single call to
/// [`MAX_CALLBACK_FRAMES`], so a test that asked for a second in one call
/// would silently render a fraction of it.
fn render_frames(harness: &mut Harness, frames: usize) {
    let mut rendered = 0;
    while rendered < frames {
        let block = (frames - rendered).min(TRANSPORT_TEST_BLOCK);
        harness.render(block);
        rendered += block;
    }
}

pub(super) fn tempo_maps(segments: &[TempoSegment]) -> Box<TransportMaps> {
    Box::new(TransportMaps {
        tempo: TempoMap::new(segments, 48_000.0).expect("the test map is well formed"),
        time_signature: TimeSignatureMap::flat(4, 4).expect("4/4 is well formed"),
        sample_rate: 48_000.0,
    })
}

/// The map is the transport's clock: tempo, meter and beat position at the
/// playhead all come from it, and the beat position is the integral across
/// every segment rather than the current tempo scaled by elapsed time.
#[test]
fn the_transport_reads_tempo_meter_and_beats_from_the_map_at_the_playhead() {
    let mut harness = Harness::new(16);
    harness.playing();
    harness.send(GraphCommand::SetTransportMaps(Box::new(TransportMaps {
        tempo: TempoMap::new(
            &[
                TempoSegment {
                    start_frame: 0,
                    beats_per_minute: 120.0,
                },
                TempoSegment {
                    start_frame: 48_000,
                    beats_per_minute: 240.0,
                },
            ],
            48_000.0,
        )
        .expect("the test map is well formed"),
        time_signature: TimeSignatureMap::new(&[
            TimeSignatureSegment {
                start_frame: 0,
                numerator: 4,
                denominator: 4,
            },
            TimeSignatureSegment {
                start_frame: 48_000,
                numerator: 7,
                denominator: 8,
            },
        ])
        .expect("the test meter map is well formed"),
        sample_rate: 48_000.0,
    })));

    render_frames(&mut harness, 48_000);
    let transport = harness.scheduler.transport;
    assert_eq!(transport.tempo, 120.0);
    assert_eq!((transport.time_sig_num, transport.time_sig_denom), (4, 4));
    // The final span of that render starts one block short of the change.
    assert!(transport.song_pos_beats < 2.0);

    render_frames(&mut harness, 48_000);
    let transport = harness.scheduler.transport;
    assert_eq!(transport.tempo, 240.0);
    assert_eq!((transport.time_sig_num, transport.time_sig_denom), (7, 8));
    // Two beats of 120 plus almost four of 240. The flat-scalar answer the
    // map replaces would scale the whole elapsed time by the *current*
    // tempo and land near eight.
    assert!(transport.song_pos_beats > 5.0 && transport.song_pos_beats < 6.0);
}

/// The tempo map moves the output, not just a readout: the arpeggiator's
/// step clock is `song_pos_beats`, so a tempo change inside the render
/// changes the frames its notes land on. Doubling the tempo doubles the
/// steps the same span of frames holds.
#[test]
fn a_tempo_change_shifts_the_frames_the_arpeggiator_emits_on() {
    const SECOND: usize = 48_000;

    let steps_per_second = |segments: &[TempoSegment]| {
        let mut harness = Harness::new(32);
        let note_ons = Arc::new(AtomicUsize::new(0));
        harness.send(GraphCommand::AddPlugin(
            1,
            Box::new(NoteOnCountingPlugin {
                note_ons: Arc::clone(&note_ons),
            }),
            None,
        ));
        harness.send(GraphCommand::AddMidiFx(1, MidiFxKind::Arpeggiator.build()));
        harness.send(GraphCommand::SetTransportMaps(tempo_maps(segments)));
        harness.playing();
        // One held note is the whole chord: the arp keeps its active-note
        // list across blocks and steps on the transport alone.
        harness.send(GraphCommand::SendMidiNote(1, note_on(60)));

        render_frames(&mut harness, SECOND);
        let first_second = note_ons.load(Ordering::Relaxed);
        render_frames(&mut harness, SECOND);
        (
            first_second,
            note_ons.load(Ordering::Relaxed) - first_second,
        )
    };

    // The arp's default rate is a sixteenth note, so 120 BPM is eight steps
    // a second and 240 BPM is sixteen.
    let (flat_first, flat_second) = steps_per_second(&[TempoSegment {
        start_frame: 0,
        beats_per_minute: 120.0,
    }]);
    assert_eq!((flat_first, flat_second), (8, 8));

    let (changed_first, changed_second) = steps_per_second(&[
        TempoSegment {
            start_frame: 0,
            beats_per_minute: 120.0,
        },
        TempoSegment {
            start_frame: SECOND as u64,
            beats_per_minute: 240.0,
        },
    ]);
    assert_eq!((changed_first, changed_second), (8, 16));
}

/// The ledger's release evidence across a seam. The published playhead is
/// back at the loop start the moment a pass ends, so it can never prove a
/// stamp inside the region was consumed; `last_wrap_frame` states the frame
/// the closing pass walked to, which is exactly that proof.
#[test]
fn the_progress_echo_reports_the_frame_each_loop_seam_walked_to() {
    const LOOP_END: u64 = 1_024;

    let mut harness = Harness::new(16);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.playing();

    // Nothing has wrapped yet, so there is no seam to report.
    harness.render(512);
    let before = harness.scheduler.graph_progress();
    assert_eq!(before.loop_wraps, 0);
    assert_eq!(before.last_wrap_frame, 0);

    harness.render(512);
    let closed = harness.scheduler.graph_progress();
    assert_eq!(closed.loop_wraps, 1);
    assert_eq!(
        closed.last_wrap_frame, LOOP_END,
        "the pass walked to the region's end before the seam closed"
    );
    assert_eq!(
        closed.playhead_frame, 0,
        "and the playhead alone proves nothing about the region it just walked"
    );

    // The seam is not a one-off: every pass restates the frame it reached.
    harness.render(LOOP_END as usize);
    let again = harness.scheduler.graph_progress();
    assert_eq!(again.loop_wraps, 2);
    assert_eq!(again.last_wrap_frame, LOOP_END);
}

/// The position channel is the cursor's, and separate from the ledger's on
/// purpose: reading it must not disturb what the ledger's own snapshot
/// says.
#[test]
fn the_position_channel_reports_the_transport_without_touching_the_ledgers() {
    let mut harness = Harness::new(16);
    harness.playing();
    harness.render(256);

    let position = harness.scheduler.transport_position();
    assert!(position.playing);
    assert_eq!(position.playhead_frame, 256);
    assert_eq!(position.loop_wraps, 0);
    assert_eq!(position.tempo, 120.0);
    assert_eq!((position.time_sig_num, position.time_sig_denom), (4, 4));

    // The ledger's own snapshot still answers its own question.
    assert_eq!(harness.scheduler.graph_progress().playhead_frame, 256);
    assert_eq!(harness.scheduler.graph_progress().batches_applied, 0);
}

/// The cursor's channel carries the ledger's batch count, and carries the
/// same number the ledger's own snapshot reports.
///
/// A consumer holds this count against the fence a command was admitted at
/// to decide whether this position postdates that command. Read from the
/// progress channel instead, it would be a count from one callback beside a
/// playhead from another, because the two channels are published in
/// sequence and a reader between them sees only one of the two writes.
#[test]
fn the_position_channel_carries_the_batch_count_the_ledger_reports() {
    let mut harness = Harness::new(16);
    harness.playing();
    assert_eq!(harness.scheduler.transport_position().batches_applied, 0);

    // Two fenced batches, each pushed whole before the drain runs: the
    // fence defers the drain until every command of it is visible.
    for track_id in [1_usize, 2] {
        harness
            .command_tx
            .push(GraphCommand::BeginBatch { commands: 1 })
            .expect("the fence fits");
        harness
            .command_tx
            .push(GraphCommand::AddTrack(TimelineTrack::new(track_id)))
            .expect("the body fits");
        harness.scheduler.update_graph();
    }
    harness.render(256);

    let position = harness.scheduler.transport_position();
    assert_eq!(position.batches_applied, 2);
    assert_eq!(
        position.batches_applied,
        harness.scheduler.graph_progress().batches_applied,
        "one count, however many channels report it"
    );
    assert_eq!(position.playhead_frame, 256);
}

/// The maps arrive built and leave through the retirement channel, exactly
/// as every other owning payload does: the callback never builds one and
/// never frees one (ADR 0020).
#[test]
fn installing_new_maps_retires_the_pair_they_replaced() {
    let mut harness = Harness::new(16);
    harness.send(GraphCommand::SetTransportMaps(tempo_maps(&[
        TempoSegment {
            start_frame: 0,
            beats_per_minute: 100.0,
        },
    ])));
    assert!(
        harness.retired_rx.pop().is_err(),
        "the first install replaces nothing, so it retires nothing"
    );

    harness.send(GraphCommand::SetTransportMaps(tempo_maps(&[
        TempoSegment {
            start_frame: 0,
            beats_per_minute: 200.0,
        },
    ])));
    assert!(
        harness.retired_rx.pop().is_ok(),
        "the replaced pair leaves over the retirement ring"
    );

    harness.playing();
    harness.render(48_000);
    assert_eq!(harness.scheduler.transport.tempo, 200.0);
}

/// A tempo map's beat integral is a function of the rate it was built
/// against, so a map for another rate is refused rather than read here —
/// and refused the same way everything else is, by retiring the box the
/// callback did not take.
#[test]
fn a_map_built_for_another_sample_rate_is_retired_unapplied() {
    let mut harness = Harness::new(16);
    harness.send(GraphCommand::SetTransportMaps(tempo_maps(&[
        TempoSegment {
            start_frame: 0,
            beats_per_minute: 100.0,
        },
    ])));
    assert!(harness.retired_rx.pop().is_err());

    // The harness opens at 48 kHz; this pair was integrated at 44.1 kHz.
    harness.send(GraphCommand::SetTransportMaps(Box::new(TransportMaps {
        tempo: TempoMap::flat(200.0, 44_100.0).expect("a flat map is well formed"),
        time_signature: TimeSignatureMap::flat(3, 4).expect("3/4 is well formed"),
        sample_rate: 44_100.0,
    })));
    assert!(
        harness.retired_rx.pop().is_ok(),
        "the refused pair leaves over the retirement ring rather than being freed here"
    );

    harness.playing();
    harness.render(48_000);
    // The 100 BPM map built for this rate is still the one in force. Had
    // the refused map been installed, the transport would read 200 BPM and
    // 3/4, and every beat position it reported would be 8.8% adrift.
    assert_eq!(harness.scheduler.transport.tempo, 100.0);
    assert_eq!(
        (
            harness.scheduler.transport.time_sig_num,
            harness.scheduler.transport.time_sig_denom
        ),
        (4, 4)
    );
}
