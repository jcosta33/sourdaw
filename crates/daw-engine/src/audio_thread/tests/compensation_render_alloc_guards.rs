use super::DeviceRenderer;
use crate::midi::diagnostics::active_midi_rt_diagnostics_channel;
use crate::midi::note_store::{MidiNoteStore, TimedMidiNote};
use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use crate::plugin_slot::{MidiNoteEvent, NativePlugin, TransportState};
use crate::scheduler::{
    graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler,
    BuiltinEffectType, GraphCommand, PluginCore, RetiredGraphObjects,
};
use crate::timeline::{
    timeline_rt_diagnostics_channel, BuiltinParamName, ChainEntry, ClipPlacement, ClipPlayback,
    DeviceKind, DeviceParam, RouteTarget, SendTap, TimelineBus, TimelineClip, TimelineTrack,
};
use assert_no_alloc::assert_no_alloc;
use rtrb::{Consumer, Producer, RingBuffer};
use std::any::Any;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

const SAMPLE_RATE: f32 = 48_000.0;
const DEVICE_CHANNELS: usize = 2;
const CALLBACK_FRAMES: usize = 128;
const COMMAND_CAPACITY: usize = 32;
const EFFECT_ID: usize = 900;

struct CompensationHarness {
    command_tx: Producer<GraphCommand>,
    retired_rx: Consumer<RetiredGraphObjects>,
    renderer: DeviceRenderer,
}

impl CompensationHarness {
    fn new() -> Self {
        let (command_tx, command_rx) = RingBuffer::new(COMMAND_CAPACITY);
        let (retired_tx, retired_rx) = RingBuffer::new(COMMAND_CAPACITY + 1);
        let (midi_diagnostics_tx, _midi_reader) = active_midi_rt_diagnostics_channel();
        let (timeline_diagnostics_tx, _timeline_reader) = timeline_rt_diagnostics_channel();
        let (graph_progress_tx, _progress_reader) = graph_progress_channel();
        let (transport_position_tx, _position_reader) = transport_position_channel();
        let (meter_tx, _meter_reader) = meter_channel();
        let scheduler = AudioScheduler::with_rt_diagnostics(
            command_rx,
            retired_tx,
            SAMPLE_RATE,
            midi_diagnostics_tx,
            timeline_diagnostics_tx,
            graph_progress_tx,
            transport_position_tx,
            meter_tx,
        );
        let (_capture_feed_tx, capture_feed_rx) = super::capture::capture_feed_channel();
        Self {
            command_tx,
            retired_rx,
            renderer: DeviceRenderer::new(
                scheduler,
                capture_feed_rx,
                Arc::new(AtomicU64::new(0)),
                Arc::new(AtomicUsize::new(0)),
                Arc::new(AtomicUsize::new(0)),
                crate::capture_clock::CaptureClock::new(),
                SAMPLE_RATE,
            ),
        }
    }

    fn send(&mut self, command: GraphCommand) {
        self.command_tx
            .push(command)
            .map_err(|_| "the command ring should hold this test's batch")
            .expect("push");
    }
}

/// Something for the effect table to hold, so a declared latency lands on a
/// registered effect and the second declaration replaces the first's line
/// rather than being refused.
struct SilentPlugin;

impl NativePlugin for SilentPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

    fn name(&self) -> &str {
        "silent-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// The command the control thread builds for a declared latency.
fn set_latency(latency_frames: usize) -> GraphCommand {
    GraphCommand::SetEffectLatency {
        effect_id: EFFECT_ID,
        latency_frames,
        dry_delay: CompensationDelay::for_latency(latency_frames),
    }
}

/// One mono clip of a constant value from frame zero, so the frame the
/// material first sounds on is the only thing the assertion has to read.
fn constant_clip(clip_id: usize, value: f32, frames: usize) -> Box<TimelineClip> {
    TimelineClip::new(
        clip_id,
        vec![value; frames].into(),
        [].into(),
        ClipPlacement {
            start_frame: 0,
            source_offset_frames: 0,
            length_frames: frames as u64,
        },
        ClipPlayback::at_gain(1.0),
    )
}

#[test]
fn compensating_the_graph_neither_allocates_nor_frees_on_the_callback() {
    const CALLBACKS: usize = 4;
    const GROUP_CLIP_ID: usize = 202;
    const GROUP_CLIP_VALUE: f32 = 0.5;
    const HELD_FRAMES: usize = 128;
    /// The callback each bypass switch is sent on, so the guard covers a
    /// running device's dry line and a bypassed one's alike.
    const BYPASS_AT: usize = 1;
    const UNBYPASS_AT: usize = 2;

    let mut harness = CompensationHarness::new();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    // The group's own material, so the render has something to hold and the
    // hold is readable at the master rather than only in the graph's state.
    harness.send(GraphCommand::AddClip(
        2,
        constant_clip(GROUP_CLIP_ID, GROUP_CLIP_VALUE, CALLBACKS * CALLBACK_FRAMES),
    ));
    harness.send(GraphCommand::SetTransport(TransportState {
        is_playing: true,
        ..TransportState::default()
    }));
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::AddSend {
        track_id: 1,
        bus_id: 50,
        tap: SendTap::PostFader,
        level: 0.5,
        delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
    });
    harness.send(GraphCommand::AddPlugin(
        EFFECT_ID,
        Box::new(SilentPlugin),
        None,
    ));
    harness.send(GraphCommand::InsertTrackDevice {
        track_id: 3,
        entry: ChainEntry {
            effect_id: EFFECT_ID,
            kind: DeviceKind::Effect,
        },
        index: 0,
        hold: None,
    });
    // A group: the latent track sums into track 2's input, which puts
    // track 2's source line at a non-zero delay and so on the render this
    // guard wraps.
    harness.send(GraphCommand::SetTrackOutput(3, RouteTarget::Track(2)));
    // Two on one effect: the second replaces the line the first installed,
    // which is the free this guard exists to catch.
    harness.send(set_latency(64));
    harness.send(set_latency(128));
    // Gives up a track that owns an output line, a source line and a send
    // line.
    harness.send(GraphCommand::RemoveTrack(1));

    // Sized outside, the way a device buffer is: the callback is what is
    // under test, not the buffer it is handed. So is the master the render
    // is read back from, for the same reason.
    let mut data = vec![0.0f32; CALLBACK_FRAMES * DEVICE_CHANNELS];
    let mut heard = vec![0.0f32; CALLBACKS * CALLBACK_FRAMES];

    assert_no_alloc(|| {
        for callback in 0..CALLBACKS {
            // The two passes a dry line takes are different code on the
            // callback: a running device feeds its line, a bypassed one
            // reads it. Switching inside the guard puts both under it,
            // along with the block each switch lands on.
            match callback {
                BYPASS_AT => harness.send(GraphCommand::SetBypass(EFFECT_ID, true)),
                UNBYPASS_AT => harness.send(GraphCommand::SetBypass(EFFECT_ID, false)),
                _ => {}
            }
            harness.renderer.render(&mut data, DEVICE_CHANNELS, 0);
            let block = &mut heard[callback * CALLBACK_FRAMES..][..CALLBACK_FRAMES];
            for (frame, sample) in block.iter_mut().enumerate() {
                *sample = data[frame * DEVICE_CHANNELS];
            }
        }
    });

    // The feed a route line takes while it holds nothing is callback code
    // too, and this graph runs it inside the guard: the latent track
    // arrives at the group's input at exactly the group's depth, so its
    // output line holds nothing and is written rather than read on every
    // block above.
    assert_eq!(
        harness
            .renderer
            .scheduler
            .timeline()
            .track(3)
            .expect("the latent track is in the graph")
            .output_delay_frames(),
        0,
        "the latent track's output line held nothing, so the guard covered the \
             zero-hold feed as well as the holds"
    );

    // The guard only covers what the callback ran, and a line holding
    // nothing reads nothing back. Aiming it says the graph asked for the
    // hold; the master says the render took it. Both are needed, because
    // compensation aims a line whether or not the render path that runs it
    // was ever reached.
    assert_eq!(
        harness
            .renderer
            .scheduler
            .timeline()
            .track(2)
            .expect("the group track is in the graph")
            .source_delay_frames(),
        HELD_FRAMES,
        "the group's source line was aimed at the depth of the latent track feeding it"
    );
    let mut expected = vec![GROUP_CLIP_VALUE; CALLBACKS * CALLBACK_FRAMES];
    expected[..HELD_FRAMES].fill(0.0);
    assert_eq!(
        heard, expected,
        "the group's own clip waits the whole hold at the master, so the callback ran the line"
    );

    // Freed here, on the control side, which is the whole point of the
    // route: two objects the callback let go of and did not drop.
    let mut retired = 0;
    while harness.retired_rx.pop().is_ok() {
        retired += 1;
    }
    assert_eq!(
        retired, 2,
        "the replaced dry line and the removed track both leave over the retirement route"
    );
}

/// The guard above splices only a [`DeviceKind::Effect`], so
/// `TrackDeviceChain::run_generator` and the `resolve_effect` lookup it
/// shares with `run_device` never ran inside it. A hosted instrument
/// arrives spliced exactly the way the control thread splices one:
/// `AddHostedPlugin` registers it homed detached, and the splice ships
/// the generator's input hold with it, the same pair the scheduler's own
/// `insert_track_generator` test helper sends.
///
/// The allocation guard alone proves only that the callback stayed
/// allocation-free, not which code ran inside it: a mutation that routed
/// `DeviceKind::Generator` through `run_device` in place of
/// `run_generator`, or a refused splice that left the chain untouched,
/// would still pass it. Reading the master back below is what turns this
/// into a guard over `run_generator` and the `resolve_effect` lookup it
/// shares with `run_device`: only that path holds the strip's own
/// material back by the declared latency before summing the (silent)
/// generator output over it.
#[test]
fn compensating_a_generator_neither_allocates_nor_frees_on_the_callback() {
    const CALLBACKS: usize = 2;
    // Non-zero, so `run_generator`'s dry-line pass over the pass-through
    // signal actually runs the ring rather than the zero-delay no-op.
    const LATENCY: usize = 16;
    const CLIP_VALUE: f32 = 0.5;

    let mut harness = CompensationHarness::new();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddClip(
        1,
        constant_clip(301, CLIP_VALUE, CALLBACKS * CALLBACK_FRAMES),
    ));
    harness.send(GraphCommand::SetTransport(TransportState {
        is_playing: true,
        ..TransportState::default()
    }));
    harness.send(GraphCommand::AddHostedPlugin(
        EFFECT_ID,
        Box::new(SilentPlugin),
        MidiNoteStore::new(),
    ));
    let entry = ChainEntry {
        effect_id: EFFECT_ID,
        kind: DeviceKind::Generator,
    };
    harness.send(GraphCommand::InsertTrackDevice {
        track_id: 1,
        entry,
        index: 0,
        hold: entry.input_hold(),
    });
    harness.send(set_latency(LATENCY));

    // Sized outside the guard, the way the sibling above sizes its own
    // buffers: the callback is what is under test, not the buffer it is
    // handed or the master it is read back from.
    let mut data = vec![0.0f32; CALLBACK_FRAMES * DEVICE_CHANNELS];
    let mut heard = vec![0.0f32; CALLBACKS * CALLBACK_FRAMES];

    assert_no_alloc(|| {
        for callback in 0..CALLBACKS {
            harness.renderer.render(&mut data, DEVICE_CHANNELS, 0);
            let block = &mut heard[callback * CALLBACK_FRAMES..][..CALLBACK_FRAMES];
            for (frame, sample) in block.iter_mut().enumerate() {
                *sample = data[frame * DEVICE_CHANNELS];
            }
        }
    });

    // The first callback's dry line still holds its initial silence for
    // the first LATENCY frames, so the strip's own clip only reaches the
    // master LATENCY frames late; the second callback's line is already
    // full of the clip's own material, so every frame is the clip.
    // Bypassing `run_generator` for `run_device`, or refusing the
    // splice, would leave the clip arriving with no hold at all, or not
    // arriving.
    let mut expected = vec![CLIP_VALUE; CALLBACKS * CALLBACK_FRAMES];
    expected[..LATENCY].fill(0.0);
    assert_eq!(
            heard, expected,
            "the strip's own clip waited the generator's declared latency at the master, \
             so the callback ran the generator's dry line rather than an effect splice or none at all"
        );
}

/// How many notes a [`ReceivedNoteLog`] holds.
const RECORDED_NOTE_CAPACITY: usize = 16;

/// The frames a [`NoteRecordingPlugin`] was handed a note on.
///
/// A fixed array of atomics rather than a `Vec` behind a `Mutex`: this log
/// is written inside the allocation guard, where both a `Vec` that grew
/// and a mutex allocating its OS primitive on first lock would trip the
/// guard over the fixture rather than over the engine.
struct ReceivedNoteLog {
    frames: [AtomicU64; RECORDED_NOTE_CAPACITY],
    len: AtomicUsize,
}

impl ReceivedNoteLog {
    fn new() -> Self {
        Self {
            frames: std::array::from_fn(|_| AtomicU64::new(0)),
            len: AtomicUsize::new(0),
        }
    }

    fn record(&self, frame: u64) {
        let index = self.len.fetch_add(1, Ordering::Relaxed);
        assert!(index < RECORDED_NOTE_CAPACITY, "the note log is full");
        self.frames[index].store(frame, Ordering::Relaxed);
    }

    fn frames(&self) -> Vec<u64> {
        self.frames[..self.len.load(Ordering::Relaxed)]
            .iter()
            .map(|frame| frame.load(Ordering::Relaxed))
            .collect()
    }
}

/// A hosted instrument that records the absolute frame every note it
/// receives lands on: the frames it has already rendered, plus the event's
/// own offset inside the block that carried it.
struct NoteRecordingPlugin {
    processed: u64,
    received: Arc<ReceivedNoteLog>,
}

impl NoteRecordingPlugin {
    fn with_log() -> (Box<dyn NativePlugin>, Arc<ReceivedNoteLog>) {
        let received = Arc::new(ReceivedNoteLog::new());
        let plugin = Box::new(Self {
            processed: 0,
            received: Arc::clone(&received),
        });
        (plugin, received)
    }
}

impl NativePlugin for NoteRecordingPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], num_samples: usize) {
        self.processed += num_samples as u64;
    }

    fn process_with_events(
        &mut self,
        _left: &mut [f32],
        _right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        for event in midi_events {
            self.received
                .record(self.processed + u64::from(event.frame_offset));
        }
        self.processed += num_samples as u64;
    }

    fn name(&self) -> &str {
        "note-recording-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// One note-on stamped for a timeline frame.
fn timed_note(at_frame: u64, note: u8) -> TimedMidiNote {
    TimedMidiNote {
        at_frame,
        event: MidiNoteEvent {
            note,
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
            message: crate::plugin_slot::MidiChannelMessage::Note,
            voice_id: None,
        },
    }
}

/// A hosted instrument holding scheduled notes renders across callbacks —
/// and is released when the transport stops — without allocating or
/// freeing on any of them.
///
/// The batch is built control-side and drained on the callback, the store
/// is written and merged into frame order on the callback, the due entries
/// are copied into the pending buffer on the callback, and the stop walks
/// the sounding set and queues a note-off per held key on the callback —
/// every one a place a `Vec` that grew, a set that hashed, or a batch
/// dropped on the audio thread instead of retired would allocate.
///
/// Two batches, whose frames interleave, so the second one runs the store's
/// merge rather than an append: the merge writes both runs into the store's
/// scratch, and a scratch taken per call is the allocation the reserve
/// exists to avoid.
///
/// The guard alone proves only that nothing allocated, not that any of it
/// ran. Reading the recorded frames back is what makes this a guard over
/// the delivery path: the notes straddle the callback boundary, so only a
/// scan that took each block's own start and stamped each event's offset
/// produces them, and the releases only appear if the stop walked the set.
#[test]
fn scheduled_notes_reach_a_hosted_instrument_without_allocating_on_the_callback() {
    const CALLBACKS: usize = 2;
    const SCHEDULED: [u64; 4] = [3, 127, 128, 200];
    /// One note per scheduled frame, so the release owes one note-off per
    /// entry rather than one for a key pressed four times.
    const NOTES: [u8; 4] = [60, 61, 62, 63];
    /// A second batch, landing between the first's frames rather than
    /// after them.
    const INTERLEAVED: [u64; 2] = [5, 130];
    const INTERLEAVED_NOTES: [u8; 2] = [64, 65];

    let mut harness = CompensationHarness::new();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddClip(
        1,
        constant_clip(302, 0.5, CALLBACKS * CALLBACK_FRAMES),
    ));
    harness.send(GraphCommand::SetTransport(TransportState {
        is_playing: true,
        ..TransportState::default()
    }));
    let (instrument, received) = NoteRecordingPlugin::with_log();
    harness.send(GraphCommand::AddHostedPlugin(
        EFFECT_ID,
        instrument,
        MidiNoteStore::new(),
    ));
    let entry = ChainEntry {
        effect_id: EFFECT_ID,
        kind: DeviceKind::Generator,
    };
    harness.send(GraphCommand::InsertTrackDevice {
        track_id: 1,
        entry,
        index: 0,
        hold: entry.input_hold(),
    });
    harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: EFFECT_ID,
        notes: SCHEDULED
            .iter()
            .zip(NOTES)
            .map(|(frame, note)| timed_note(*frame, note))
            .collect(),
    });
    harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: EFFECT_ID,
        notes: INTERLEAVED
            .iter()
            .zip(INTERLEAVED_NOTES)
            .map(|(frame, note)| timed_note(*frame, note))
            .collect(),
    });

    // Sized outside the guard, the way its siblings size theirs: the
    // callback is what is under test, not the buffer it is handed.
    let mut data = vec![0.0f32; CALLBACK_FRAMES * DEVICE_CHANNELS];

    assert_no_alloc(|| {
        for _ in 0..CALLBACKS {
            harness.renderer.render(&mut data, DEVICE_CHANNELS, 0);
        }
    });

    // Queued control-side; the stop itself is applied on the next
    // callback, inside the guard, and so is the release it triggers.
    harness.send(GraphCommand::SetTransport(TransportState::default()));

    assert_no_alloc(|| {
        harness.renderer.render(&mut data, DEVICE_CHANNELS, 0);
    });

    let stop_frame = (CALLBACKS * CALLBACK_FRAMES) as u64;
    let mut expected: Vec<u64> = SCHEDULED
        .iter()
        .chain(INTERLEAVED.iter())
        .copied()
        .collect();
    expected.sort_unstable();
    expected.extend(std::iter::repeat_n(
        stop_frame,
        NOTES.len() + INTERLEAVED_NOTES.len(),
    ));
    assert_eq!(
        received.frames(),
        expected,
        "every scheduled note of both batches reached the instrument on its own frame over \
             two callbacks, in one frame-ordered run, and the stop released each of them at the \
             head of the third"
    );
}

/// A hosted Fermenter renders its due notes and takes a parameter write on
/// the callback without allocating or freeing on it.
///
/// Everything the built-in body does is callback code: the command drain
/// applies the named write straight into the instrument, the store's due
/// entries are copied into the pending buffer, the body chunks the callback
/// into the instance's own block length and pushes each event into the
/// instance's event list, and the rendered pair is summed into the chain's
/// scratch. A body that built a `Vec` of events per block, resized the
/// instance's buffers for the callback it was handed, or dropped its
/// pending batch here instead of retiring it would allocate or free in one
/// of those places.
///
/// The guard alone proves only that nothing allocated. Reading the master
/// back is what makes this a guard over the Fermenter's own render path:
/// silence is what a body that never ran leaves behind.
#[test]
fn a_hosted_fermenter_renders_due_notes_without_allocating_on_the_callback() {
    const CALLBACKS: usize = 4;
    /// The filter cutoff, written while the instrument is already sounding
    /// so the write lands on a drain the guard wraps.
    const CUTOFF: DeviceParam =
        DeviceParam::BuiltinNamed(match BuiltinParamName::parse("cutoff") {
            Some(name) => name,
            None => panic!("'cutoff' is shaped like one of the instrument's names"),
        });
    const WRITE_AT: usize = 2;

    let mut harness = CompensationHarness::new();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::SetTransport(TransportState {
        is_playing: true,
        ..TransportState::default()
    }));
    harness.send(GraphCommand::AddDetachedEffect(
        EFFECT_ID,
        PluginCore::builtin(BuiltinEffectType::Fermenter, SAMPLE_RATE).unwrap(),
        Some(MidiNoteStore::new()),
    ));
    let entry = ChainEntry {
        effect_id: EFFECT_ID,
        kind: DeviceKind::Generator,
    };
    harness.send(GraphCommand::InsertTrackDevice {
        track_id: 1,
        entry,
        index: 0,
        hold: entry.input_hold(),
    });
    // Frames either side of a callback boundary, so the body runs its
    // chunking with events in more than one of its own blocks.
    harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: EFFECT_ID,
        notes: [timed_note(3, 60), timed_note(130, 67)].into(),
    });

    // Sized outside the guard, the way its siblings size theirs: the
    // callback is what is under test, not the buffer it is handed. So is
    // the master the render is read back from.
    let mut data = vec![0.0f32; CALLBACK_FRAMES * DEVICE_CHANNELS];
    let mut heard = vec![0.0f32; CALLBACKS * CALLBACK_FRAMES];

    assert_no_alloc(|| {
        for callback in 0..CALLBACKS {
            if callback == WRITE_AT {
                harness.send(GraphCommand::SetParam(EFFECT_ID, CUTOFF, 0.3));
            }
            harness.renderer.render(&mut data, DEVICE_CHANNELS, 0);
            let block = &mut heard[callback * CALLBACK_FRAMES..][..CALLBACK_FRAMES];
            for (frame, sample) in block.iter_mut().enumerate() {
                *sample = data[frame * DEVICE_CHANNELS];
            }
        }
    });

    assert!(
        heard.iter().any(|sample| *sample != 0.0),
        "the master is silent, so the guard wrapped a callback the instrument never ran on"
    );
}
