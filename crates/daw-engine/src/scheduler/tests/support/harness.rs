//! Shared test support.

// @generated-imports-begin
use rtrb::RingBuffer;

use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::engine::AudioScheduler;
// @generated-imports-end

pub(in crate::scheduler) fn note_on(note: u8) -> MidiNoteEvent {
    MidiNoteEvent {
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
        message: MidiChannelMessage::Note,
        voice_id: None,
    }
}

pub(in crate::scheduler) struct Harness {
    pub(in crate::scheduler) command_tx: rtrb::Producer<GraphCommand>,
    pub(in crate::scheduler) scheduler: AudioScheduler,
    pub(in crate::scheduler) retired_rx: rtrb::Consumer<RetiredGraphObjects>,
}

impl Harness {
    pub(in crate::scheduler) fn new(capacity: usize) -> Self {
        let (command_tx, command_rx) = RingBuffer::new(capacity);
        let (retired_tx, retired_rx) = RingBuffer::new(capacity);
        let scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);
        Self {
            command_tx,
            scheduler,
            retired_rx,
        }
    }

    pub(in crate::scheduler) fn send(&mut self, command: GraphCommand) -> &mut Self {
        assert!(
            self.command_tx.push(command).is_ok(),
            "the command ring should have room"
        );
        self.scheduler.update_graph();
        self
    }

    /// Push several commands as one fenced publication without draining the
    /// graph, so a caller can wrap the drain itself in an allocation guard.
    /// The fence marks what makes it one publication, matching
    /// `EngineHandle::send_graph_batch`.
    pub(in crate::scheduler) fn queue_in_one_drain(
        &mut self,
        commands: impl IntoIterator<Item = GraphCommand>,
    ) -> &mut Self {
        let commands_vec: Vec<GraphCommand> = commands.into_iter().collect();
        let command_count = commands_vec.len();

        assert!(
            self.command_tx
                .push(GraphCommand::BeginBatch {
                    commands: command_count
                })
                .is_ok(),
            "the command ring should have room"
        );

        for command in commands_vec {
            assert!(
                self.command_tx.push(command).is_ok(),
                "the command ring should have room"
            );
        }
        self
    }

    /// Push several commands and apply them in one drain, which is how a
    /// producer's rewrite of a bar reaches the callback: the clear and the
    /// batch replacing what it took out are one publication, never two the
    /// graph could act on separately.
    pub(in crate::scheduler) fn send_in_one_drain(
        &mut self,
        commands: impl IntoIterator<Item = GraphCommand>,
    ) -> &mut Self {
        self.queue_in_one_drain(commands);
        self.scheduler.update_graph();
        self
    }

    pub(in crate::scheduler) fn playing(&mut self) -> &mut Self {
        self.send(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }))
    }

    /// Render one block over a freshly zeroed pair, the way the render
    /// callback does.
    pub(in crate::scheduler) fn render(&mut self, frames: usize) -> (Vec<f32>, Vec<f32>) {
        let mut left = vec![0.0; frames];
        let mut right = vec![0.0; frames];
        self.scheduler.process_block(&mut left, &mut right, frames);
        (left, right)
    }

    pub(in crate::scheduler) fn diagnostics(
        &self,
    ) -> crate::timeline::TimelineRtDiagnosticsSnapshot {
        self.scheduler.timeline().diagnostics()
    }
}
