//! Crumbs plugin slot — adapts CrumbsEngine for the native audio thread, with its take lifecycle.

use daw_dsp::crumbs::engine::{CrumbsEngine, CrumbsMetering, PendingRecordCommit};
use daw_dsp::crumbs::types::{CrumbsCommand, CrumbsMode, CrumbsParam, RecordState};
use daw_engine::plugin_slot::{CaptureInputBlock, MidiNoteEvent, NativePlugin, TransportState};
use daw_engine::timeline::DEVICE_PARAM_QUEUE_CAPACITY;
use rtrb::Consumer;
use std::sync::atomic::Ordering;
use std::sync::Arc;

mod command_sender;
mod take;

pub use command_sender::{CrumbsCommandQueueFull, CrumbsCommandSender, PadAuditionError};
pub use take::{
    CrumbsSlotLifetime, NativeCrumbsCommand, NativePreparedTake, NativeTakeReadout,
    NativeTakeSession, PendingRecordingCommit, RecordBufferPair,
};
#[allow(unused_imports)]
// Preserved crate-visible path; the constants are used inside `take` and `crumbs`.
pub(crate) use take::{
    TAKE_CANCELLED, TAKE_COMPLETED, TAKE_FAILED, TAKE_FINISHING, TAKE_PREPARING, TAKE_RECORDING,
    TAKE_WAITING,
};

pub(crate) const fn crumbs_param_to_id(param: CrumbsParam) -> u32 {
    match param {
        CrumbsParam::MasterGain => 0,
        CrumbsParam::Attack => 1,
        CrumbsParam::Hold => 2,
        CrumbsParam::Decay => 3,
        CrumbsParam::Sustain => 4,
        CrumbsParam::Release => 5,
        CrumbsParam::FilterCutoff => 6,
        CrumbsParam::FilterResonance => 7,
        CrumbsParam::FilterType => 8,
        CrumbsParam::LoopMode => 9,
        CrumbsParam::LoopStart => 10,
        CrumbsParam::LoopEnd => 11,
        CrumbsParam::LoopCrossfade => 12,
        CrumbsParam::PlaybackMode => 13,
        CrumbsParam::RootNote => 14,
        CrumbsParam::Tune => 15,
        CrumbsParam::Pan => 16,
        CrumbsParam::StackCount => 17,
        CrumbsParam::DetuneSpread => 18,
        CrumbsParam::StackSpread => 19,
    }
}

pub(crate) const fn crumbs_param_from_id(id: u32) -> Option<CrumbsParam> {
    match id {
        0 => Some(CrumbsParam::MasterGain),
        1 => Some(CrumbsParam::Attack),
        2 => Some(CrumbsParam::Hold),
        3 => Some(CrumbsParam::Decay),
        4 => Some(CrumbsParam::Sustain),
        5 => Some(CrumbsParam::Release),
        6 => Some(CrumbsParam::FilterCutoff),
        7 => Some(CrumbsParam::FilterResonance),
        8 => Some(CrumbsParam::FilterType),
        9 => Some(CrumbsParam::LoopMode),
        10 => Some(CrumbsParam::LoopStart),
        11 => Some(CrumbsParam::LoopEnd),
        12 => Some(CrumbsParam::LoopCrossfade),
        13 => Some(CrumbsParam::PlaybackMode),
        14 => Some(CrumbsParam::RootNote),
        15 => Some(CrumbsParam::Tune),
        16 => Some(CrumbsParam::Pan),
        17 => Some(CrumbsParam::StackCount),
        18 => Some(CrumbsParam::DetuneSpread),
        19 => Some(CrumbsParam::StackSpread),
        _ => None,
    }
}

#[derive(Clone, Copy)]
struct ScheduledCrumbsParam {
    param: CrumbsParam,
    value: f32,
    sample_offset: u32,
}

impl ScheduledCrumbsParam {
    const SETTLED: Self = Self {
        param: CrumbsParam::MasterGain,
        value: 0.0,
        sample_offset: 0,
    };
}

/// Crumbs plugin slot — adapts CrumbsEngine for the native audio thread.
pub struct CrumbsPluginSlot {
    pub engine: CrumbsEngine,
    pub command_rx: Consumer<NativeCrumbsCommand>,
    pub commit_tx: rtrb::Producer<PendingRecordingCommit>,
    pub recycle_rx: Consumer<RecordBufferPair>,
    pub retired_take_tx: rtrb::Producer<Arc<NativeTakeSession>>,
    pub lifetime: Arc<CrumbsSlotLifetime>,
    active_take: Option<Arc<NativeTakeSession>>,
    pending_prepare: Option<NativePreparedTake>,
    pub(super) pending_commit: Option<PendingRecordingCommit>,
    pending_params: [ScheduledCrumbsParam; DEVICE_PARAM_QUEUE_CAPACITY],
    pending_param_len: usize,
    /// The same `Arc` the engine publishes into (`CrumbsEngine::with_metering`).
    /// `process_block_internal` overwrites it with the whole block's peak once
    /// every segment has rendered — see `publish_block_peak`.
    pub metering: Arc<CrumbsMetering>,
}

impl CrumbsPluginSlot {
    pub fn new(
        engine: CrumbsEngine,
        command_rx: Consumer<NativeCrumbsCommand>,
        commit_tx: rtrb::Producer<PendingRecordingCommit>,
        recycle_rx: Consumer<RecordBufferPair>,
        retired_take_tx: rtrb::Producer<Arc<NativeTakeSession>>,
        lifetime: Arc<CrumbsSlotLifetime>,
        metering: Arc<CrumbsMetering>,
    ) -> Self {
        Self {
            engine,
            command_rx,
            commit_tx,
            recycle_rx,
            retired_take_tx,
            lifetime,
            metering,
            active_take: None,
            pending_prepare: None,
            pending_commit: None,
            pending_params: [ScheduledCrumbsParam::SETTLED; DEVICE_PARAM_QUEUE_CAPACITY],
            pending_param_len: 0,
        }
    }

    fn prepare_take(&mut self, prepared: NativePreparedTake) {
        let NativePreparedTake {
            session,
            threshold,
            target_pad,
            max_duration_secs,
        } = prepared;
        if session.valid.load(Ordering::Acquire) && self.engine.mode() == CrumbsMode::Record {
            self.engine.handle_command(CrumbsCommand::ArmRecording {
                threshold,
                target_pad,
                max_duration_secs,
            });
            if self.engine.record_state() != RecordState::Armed {
                session.failure.store(1, Ordering::Release);
                session.rt_phase.store(TAKE_FINISHING, Ordering::Release);
            }
        } else {
            if session.valid.load(Ordering::Acquire) {
                session.failure.store(1, Ordering::Release);
            }
            session.rt_phase.store(TAKE_FINISHING, Ordering::Release);
        }
        self.active_take = Some(session);
    }

    fn stop_take(&mut self) {
        self.engine.handle_command(CrumbsCommand::StopRecording);
        if let Some(take) = &self.active_take {
            take.rt_phase.store(TAKE_FINISHING, Ordering::Release);
        }
    }

    /// Both render and capture call this; capture runs first in the scheduler.
    fn drain_control(&mut self) {
        while let Ok((left, right)) = self.recycle_rx.pop() {
            self.engine.return_record_buffers(left, right);
        }
        if self.active_take.is_none() {
            if let Some(prepared) = self.pending_prepare.take() {
                self.prepare_take(prepared);
            }
        }
        if self.pending_prepare.is_none() {
            while let Ok(command) = self.command_rx.pop() {
                match command {
                    NativeCrumbsCommand::PrepareTake(prepared) => {
                        if self.active_take.is_some() {
                            self.pending_prepare = Some(prepared);
                            break;
                        }
                        self.prepare_take(prepared);
                    }
                    NativeCrumbsCommand::StopTake { take_id } => {
                        if self
                            .active_take
                            .as_ref()
                            .is_some_and(|take| take.take_id == take_id)
                        {
                            self.stop_take();
                        }
                    }
                    NativeCrumbsCommand::Engine(command) => {
                        if matches!(&command, CrumbsCommand::SetMode(mode) if *mode != CrumbsMode::Record)
                            && self.engine.record_state() != RecordState::Idle
                        {
                            self.stop_take();
                        }
                        self.engine.handle_command(command);
                    }
                }
            }
        }
        if self
            .active_take
            .as_ref()
            .is_some_and(|take| take.cancel_requested.load(Ordering::Acquire))
        {
            self.stop_take();
        }
        self.forward_terminal();
    }

    fn forward_terminal(&mut self) {
        if self.pending_commit.is_none() {
            if let Some(PendingRecordCommit {
                left,
                right,
                target_pad,
            }) = self.engine.take_pending_commit()
            {
                if let Some(take) = &self.active_take {
                    take.has_commit.store(true, Ordering::Release);
                }
                self.pending_commit = Some(PendingRecordingCommit {
                    left,
                    right,
                    sample_rate: self.engine.sample_rate() as u32,
                    target_pad,
                });
            }
        }
        if let Some(commit) = self.pending_commit.take() {
            if let Err(rtrb::PushError::Full(commit)) = self.commit_tx.push(commit) {
                self.pending_commit = Some(commit);
            }
        }
        if self.engine.record_state() != RecordState::Idle || self.pending_commit.is_some() {
            return;
        }
        if let Some(take) = self.active_take.take() {
            take.rt_phase.store(TAKE_FINISHING, Ordering::Release);
            // The actual slot-owned Arc moves off RT. A full ring retains it.
            if let Err(rtrb::PushError::Full(take)) = self.retired_take_tx.push(take) {
                self.active_take = Some(take);
            }
        }
    }
    /// Shared block body for every render path.
    ///
    /// The slot adds its voice into the mix it is handed, and nothing here may
    /// zero the buffers.
    ///
    /// On the strip chain that borrows this instance the slot is a
    /// `DeviceKind::Generator`: the chain hands it generator scratch it has
    /// already zeroed, renders it, then sums the result into the strip's own
    /// buffer and carries that on through the rest of the chain. Zeroing here
    /// would cost that chain nothing, but the law is not about the caller:
    /// wherever the slot is handed a buffer it did not get exclusively — a
    /// chain member ordered ahead of it on a shared buffer — zeroing erases
    /// that member outright, and `CrumbsEngine::process_block` sums rather than
    /// writes precisely so this slot never has to know which case it is in.
    ///
    /// The buffers carry no input audio either way. Record input reaches the
    /// engine only through [`NativePlugin::process_capture_input`], from the
    /// device's own capture tap; feeding render buffers to the recorder would
    /// splice a device buffer of the mix into every take, so no path here
    /// touches the record input.
    fn process_block_internal(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
    ) {
        let num_samples = num_samples.min(left.len()).min(right.len());
        self.drain_control();

        // Render up to each event's own frame before dispatching it, so a note
        // sounds on the sample it was written for — and a scheduled parameter
        // updates the engine on the sample it was stamped for — rather than at
        // the head of the block that carried it. Parameters tie-break ahead of
        // MIDI notes at the same sample offset so a note-on at sample N picks
        // up any parameter automated at sample N.
        let mut cursor = 0;
        let mut peak_left = 0.0f32;
        let mut peak_right = 0.0f32;
        let mut midi_idx = 0usize;
        let mut param_idx = 0usize;
        let param_len = self.pending_param_len;

        while param_idx < param_len || midi_idx < midi_events.len() {
            let next_param_offset = if param_idx < param_len {
                (self.pending_params[param_idx].sample_offset as usize).min(num_samples)
            } else {
                usize::MAX
            };
            let next_midi_offset = if midi_idx < midi_events.len() {
                (midi_events[midi_idx].frame_offset as usize).min(num_samples)
            } else {
                usize::MAX
            };

            if next_param_offset <= next_midi_offset {
                if next_param_offset > cursor {
                    self.render_segment(left, right, cursor, next_param_offset);
                    peak_left = peak_left.max(self.engine.read_peak_left());
                    peak_right = peak_right.max(self.engine.read_peak_right());
                    cursor = next_param_offset;
                }
                let scheduled = self.pending_params[param_idx];
                self.engine.handle_command(CrumbsCommand::SetParam {
                    param: scheduled.param,
                    value: scheduled.value,
                });
                param_idx += 1;
            } else {
                if next_midi_offset > cursor {
                    self.render_segment(left, right, cursor, next_midi_offset);
                    peak_left = peak_left.max(self.engine.read_peak_left());
                    peak_right = peak_right.max(self.engine.read_peak_right());
                    cursor = next_midi_offset;
                }
                self.dispatch_note(&midi_events[midi_idx]);
                midi_idx += 1;
            }
        }
        self.pending_param_len = 0;

        // The tail runs unconditionally, empty or not: `process_block` is what
        // publishes this slot's metering, and a block that happened to end on
        // an event still owes that publication.
        //
        // The slice is the block the scheduler asked for, because
        // `process_block` measures its own work from the slice length rather
        // than from a frame count.
        self.engine.process_block(
            &mut left[cursor..num_samples],
            &mut right[cursor..num_samples],
        );
        peak_left = peak_left.max(self.engine.read_peak_left());
        peak_right = peak_right.max(self.engine.read_peak_right());
        self.publish_block_peak(peak_left, peak_right);

        self.forward_terminal();
    }

    /// Render `from..to` of the block through the engine, which sums into
    /// whatever the buffers already carry.
    fn render_segment(&mut self, left: &mut [f32], right: &mut [f32], from: usize, to: usize) {
        self.engine
            .process_block(&mut left[from..to], &mut right[from..to]);
    }

    /// Overwrite the shared metering with the whole block's peak.
    ///
    /// Every `process_block` call — one per segment — measures and publishes
    /// only the peak of the slice it just rendered, so a block split at MIDI
    /// event offsets otherwise leaves the atomics holding just the tail
    /// segment's peak. The meter owes the block's peak, not its last slice's,
    /// so this replaces it with the maximum this caller tracked across every
    /// segment, tail included.
    fn publish_block_peak(&self, peak_left: f32, peak_right: f32) {
        self.metering
            .peak_left
            .store(peak_left.to_bits(), Ordering::Relaxed);
        self.metering
            .peak_right
            .store(peak_right.to_bits(), Ordering::Relaxed);
    }

    /// Hand one engine event to the sampler as the command it names. The
    /// sampler voices keys with their channel and source voice identity, so a
    /// release cannot cut a same-pitch voice from another source or channel.
    fn dispatch_note(&mut self, event: &MidiNoteEvent) {
        if !event.is_note() {
            return;
        }
        let channel = u8::try_from(event.channel)
            .ok()
            .filter(|channel| *channel < 16);
        if event.is_note_on {
            if let Some(voice_id) = event.voice_id {
                self.engine.handle_command(CrumbsCommand::NoteOnWithVoice {
                    note: event.note,
                    velocity: event.velocity,
                    channel: channel.unwrap_or(0),
                    voice_id,
                });
            } else if let Some(channel) = channel {
                self.engine
                    .handle_command(CrumbsCommand::NoteOnWithChannel {
                        note: event.note,
                        velocity: event.velocity,
                        channel,
                    });
            } else {
                self.engine.handle_command(CrumbsCommand::NoteOn {
                    note: event.note,
                    velocity: event.velocity,
                });
            }
            return;
        }
        if let Some(0) = event.voice_id {
            self.engine
                .handle_command(CrumbsCommand::NoteOff { note: event.note });
            return;
        }
        if let Some(voice_id) = event.voice_id {
            self.engine.handle_command(CrumbsCommand::NoteOffWithVoice {
                note: event.note,
                voice_id,
            });
        } else if let Some(channel) = channel {
            self.engine
                .handle_command(CrumbsCommand::NoteOffWithChannel {
                    note: event.note,
                    channel,
                });
        } else {
            self.engine
                .handle_command(CrumbsCommand::NoteOff { note: event.note });
        }
    }
}

impl NativePlugin for CrumbsPluginSlot {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        self.process_block_internal(left, right, num_samples, &[]);
    }

    fn process_with_events(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        self.process_block_internal(left, right, num_samples, midi_events);
    }

    fn apply_parameter_on_audio_thread(
        &mut self,
        id: u32,
        value: f64,
        sample_offset: u32,
    ) -> bool {
        let Some(param) = crumbs_param_from_id(id) else {
            return false;
        };
        let narrowed = value as f32;
        if !value.is_finite()
            || !narrowed.is_finite()
            || self.pending_param_len == self.pending_params.len()
        {
            return false;
        }
        let entry = ScheduledCrumbsParam {
            param,
            value: narrowed,
            sample_offset,
        };
        let mut index = self.pending_param_len;
        while index > 0 && self.pending_params[index - 1].sample_offset > sample_offset {
            self.pending_params[index] = self.pending_params[index - 1];
            index -= 1;
        }
        self.pending_params[index] = entry;
        self.pending_param_len += 1;
        true
    }

    /// Drain native controls before delivering this very input block. A new
    /// take requires its exact period and its own first served block, including
    /// when joining an old period during refill. Later unserved blocks retain
    /// their duration as zeros. The witness is published before native readiness.
    fn process_capture_input(&mut self, block: CaptureInputBlock<'_>) {
        self.drain_control();
        if self.engine.record_state() == RecordState::Idle {
            return;
        }
        if let Some(take) = &self.active_take {
            if !take.valid.load(Ordering::Acquire) || take.cancel_requested.load(Ordering::Acquire)
            {
                return;
            }
            if take.first_frames.load(Ordering::Acquire) == 0 {
                let eligible = take.period.get().is_some_and(|period| {
                    let state = period.snapshot();
                    state.opened
                        && state.first_served.is_some()
                        && !state.closed
                        && state.failure.is_none()
                });
                if !eligible || !block.served || block.frames == 0 {
                    return;
                }
                take.first_position
                    .store(block.position_frames, Ordering::Relaxed);
                take.first_frames.store(block.frames, Ordering::Release);
            }
        }
        self.engine.process_record_input(block.left, block.right);
        if let Some(take) = &self.active_take {
            let phase = match self.engine.record_state() {
                RecordState::Armed => TAKE_WAITING,
                RecordState::Recording => TAKE_RECORDING,
                RecordState::Idle => TAKE_FINISHING,
            };
            take.rt_phase.store(phase, Ordering::Release);
        }
        self.forward_terminal();
    }

    fn name(&self) -> &str {
        "Crumbs"
    }

    fn accepts_midi(&self) -> bool {
        true
    }

    /// Every callback, spliced or not.
    ///
    /// The render pass drains controls even without a capture feed. The slot is
    /// registered detached — the strip's chain splices it in later, or never,
    /// if the strip stays on the Web Audio path. A block only while a chain
    /// carried it would leave every arm, note, parameter and sample load the
    /// panel pushed banked in the ring, the recorder unarmed against a caller
    /// the command told `Ok`, and a finished take unforwarded.
    fn runs_while_detached(&self) -> bool {
        true
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}

impl Drop for CrumbsPluginSlot {
    fn drop(&mut self) {
        self.lifetime.stopped.store(true, Ordering::Release);
    }
}

#[cfg(all(test, debug_assertions))]
#[global_allocator]
static CRUMBS_TEST_ALLOCATOR: assert_no_alloc::AllocDisabler = assert_no_alloc::AllocDisabler;
