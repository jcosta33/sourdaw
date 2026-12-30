//! Crumbs plugin slot — adapts CrumbsEngine for the native audio thread, with its take lifecycle.

use crate::events::EventSink;
use daw_dsp::crumbs::engine::{CrumbsEngine, CrumbsMetering, PendingRecordCommit};
use daw_dsp::crumbs::types::{CrumbsCommand, CrumbsMode, RecordState};
use daw_engine::plugin_slot::{CaptureInputBlock, MidiNoteEvent, NativePlugin, TransportState};
use daw_engine::{CaptureFirstInput, CapturePeriodObservation};
use rtrb::Consumer;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};

/// Crumbs plugin slot — adapts CrumbsEngine for the native audio thread.
///
/// A committed take handed off by the engine in O(1).
pub struct PendingRecordingCommit {
    pub left: Vec<f32>,
    pub right: Vec<f32>,
    pub sample_rate: u32,
    pub target_pad: u8,
}

/// An emptied record-buffer pair returned by the command side for reuse.
pub type RecordBufferPair = (Vec<f32>, Vec<f32>);

pub(crate) const TAKE_PREPARING: u8 = 0;
pub(crate) const TAKE_WAITING: u8 = 1;
pub(crate) const TAKE_RECORDING: u8 = 2;
pub(crate) const TAKE_FINISHING: u8 = 3;
pub(crate) const TAKE_COMPLETED: u8 = 4;
pub(crate) const TAKE_CANCELLED: u8 = 5;
pub(crate) const TAKE_FAILED: u8 = 6;

/// Published by the slot's off-RT destructor, never by a callback before a drop.
#[derive(Default)]
pub struct CrumbsSlotLifetime {
    pub stopped: AtomicBool,
}

#[derive(Clone, Copy)]
pub struct NativeTakeReadout {
    pub revision: u64,
    pub phase: u8,
    pub first_input: Option<CaptureFirstInput>,
    pub failure: u8,
}

/// One accepted preparation. Only the slot writes its actual DSP/input witnesses.
/// Control-side original PCM remains owned here if retirement interrupts cloning.
pub struct NativeTakeSession {
    pub instance_id: String,
    pub incarnation: u64,
    pub take_id: u64,
    pub period: OnceLock<CapturePeriodObservation>,
    pub valid: AtomicBool,
    pub slot_enqueued: AtomicBool,
    pub admitted: AtomicBool,
    pub released: AtomicBool,
    pub complete: AtomicBool,
    pub cancel_requested: AtomicBool,
    pub cancel_revision: AtomicU64,
    pub rt_phase: AtomicU8,
    pub failure: AtomicU8,
    pub first_position: AtomicU64,
    pub first_frames: AtomicUsize,
    pub has_commit: AtomicBool,
    pub sample_id: AtomicU32,
    pub sample_safe: AtomicBool,
    pub original_commit: Mutex<Option<Arc<PendingRecordingCommit>>>,
    pub published: Mutex<NativeTakeReadout>,
    pub revisions: Arc<AtomicU64>,
    pub lifetime: Arc<CrumbsSlotLifetime>,
    pub events: Weak<dyn EventSink>,
    #[cfg(test)]
    pub before_materialize: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    pub publication_attempts: AtomicU64,
}

impl NativeTakeSession {
    pub fn new(
        instance_id: String,
        incarnation: u64,
        take_id: u64,
        revisions: Arc<AtomicU64>,
        lifetime: Arc<CrumbsSlotLifetime>,
        events: Weak<dyn EventSink>,
    ) -> Self {
        let revision = revisions.fetch_add(1, Ordering::Relaxed) + 1;
        Self {
            instance_id,
            incarnation,
            take_id,
            period: OnceLock::new(),
            valid: AtomicBool::new(true),
            slot_enqueued: AtomicBool::new(false),
            admitted: AtomicBool::new(false),
            released: AtomicBool::new(false),
            complete: AtomicBool::new(false),
            cancel_requested: AtomicBool::new(false),
            cancel_revision: AtomicU64::new(0),
            rt_phase: AtomicU8::new(TAKE_PREPARING),
            failure: AtomicU8::new(0),
            first_position: AtomicU64::new(0),
            first_frames: AtomicUsize::new(0),
            has_commit: AtomicBool::new(false),
            sample_id: AtomicU32::new(0),
            sample_safe: AtomicBool::new(false),
            original_commit: Mutex::new(None),
            published: Mutex::new(NativeTakeReadout {
                revision,
                phase: TAKE_PREPARING,
                first_input: None,
                failure: 0,
            }),
            revisions,
            lifetime,
            events,
            #[cfg(test)]
            before_materialize: Mutex::new(None),
            #[cfg(test)]
            publication_attempts: AtomicU64::new(0),
        }
    }

    pub fn first_input(&self) -> Option<CaptureFirstInput> {
        let frames = self.first_frames.load(Ordering::Acquire);
        (frames != 0).then(|| CaptureFirstInput {
            position_frames: self.first_position.load(Ordering::Relaxed),
            frames,
        })
    }

    /// Cancellation is separate from the slot's actual terminal/handback witness.
    pub fn invalidate(&self) {
        self.valid.store(false, Ordering::Release);
        self.cancel_requested.store(true, Ordering::Release);
        if self.cancel_revision.load(Ordering::Acquire) == 0 {
            let revision = self.revisions.fetch_add(1, Ordering::Relaxed) + 1;
            let _ = self.cancel_revision.compare_exchange(
                0,
                revision,
                Ordering::Release,
                Ordering::Relaxed,
            );
        }
    }

    pub fn readout(&self) -> NativeTakeReadout {
        let mut value = *self
            .published
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let cancelled = self.cancel_revision.load(Ordering::Acquire);
        if cancelled > value.revision {
            value.revision = cancelled;
            value.phase = TAKE_CANCELLED;
            value.first_input = self.first_input();
        }
        value
    }

    /// A bounded worker visit; copying this readout never clones PCM or emits.
    pub fn publish(&self, phase: u8, complete: bool) -> Option<NativeTakeReadout> {
        #[cfg(test)]
        self.publication_attempts.fetch_add(1, Ordering::Relaxed);
        let Ok(mut value) = self.published.try_lock() else {
            return None;
        };
        let first_input = self.first_input();
        let failure = self.failure.load(Ordering::Acquire);
        if value.phase != phase || value.first_input != first_input || value.failure != failure {
            *value = NativeTakeReadout {
                revision: self.revisions.fetch_add(1, Ordering::Relaxed) + 1,
                phase,
                first_input,
                failure,
            };
        }
        if complete {
            // Polls and listeners may rearm as soon as they observe the terminal readout.
            self.complete.store(true, Ordering::Release);
        }
        Some(*value)
    }
}

pub struct NativePreparedTake {
    pub session: Arc<NativeTakeSession>,
    pub threshold: f32,
    pub target_pad: u8,
    pub max_duration_secs: f32,
}

pub enum NativeCrumbsCommand {
    Engine(CrumbsCommand),
    PrepareTake(NativePreparedTake),
    StopTake { take_id: u64 },
}

/// The Crumbs command ring had no free slot, so the command was not queued.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CrumbsCommandQueueFull;

impl std::fmt::Display for CrumbsCommandQueueFull {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Command queue full")
    }
}

impl std::error::Error for CrumbsCommandQueueFull {}

/// Why a pad audition was not started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PadAuditionError {
    /// No room for the audition and the release it reserves.
    QueueFull(CrumbsCommandQueueFull),
    /// Every audition receipt id has been issued.
    IdsExhausted,
}

impl std::fmt::Display for PadAuditionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::QueueFull(full) => full.fmt(f),
            Self::IdsExhausted => f.write_str("Crumbs pad audition ids exhausted"),
        }
    }
}

impl std::error::Error for PadAuditionError {}

static LAST_PAD_AUDITION_ID: AtomicU32 = AtomicU32::new(0);

/// The control-side producer for one attached slot. Each accepted pad audition
/// reserves one entry of this FIFO until its release is written.
pub struct CrumbsCommandSender {
    producer: rtrb::Producer<NativeCrumbsCommand>,
    held_auditions: Vec<u32>,
}

impl CrumbsCommandSender {
    pub fn new(producer: rtrb::Producer<NativeCrumbsCommand>) -> Self {
        Self {
            producer,
            held_auditions: Vec::new(),
        }
    }

    pub fn push(&mut self, command: CrumbsCommand) -> Result<(), CrumbsCommandQueueFull> {
        self.push_native(NativeCrumbsCommand::Engine(command))
    }

    pub fn push_native(
        &mut self,
        command: NativeCrumbsCommand,
    ) -> Result<(), CrumbsCommandQueueFull> {
        if self.producer.slots() <= self.held_auditions.len() {
            return Err(CrumbsCommandQueueFull);
        }
        self.producer
            .push(command)
            .map_err(|_| CrumbsCommandQueueFull)
    }

    pub fn start_pad_audition(&mut self, note: u8, velocity: u8) -> Result<u32, PadAuditionError> {
        if self.producer.slots() < self.held_auditions.len() + 2 {
            return Err(PadAuditionError::QueueFull(CrumbsCommandQueueFull));
        }

        // Receipts must never alias after a slot with the same instance id
        // is attached, so stop issuing them when the counter is exhausted.
        let previous = LAST_PAD_AUDITION_ID
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |previous| {
                previous.checked_add(1)
            })
            .map_err(|_| PadAuditionError::IdsExhausted)?;
        let audition_id = previous + 1;
        self.push(CrumbsCommand::PadAuditionOn {
            note,
            velocity,
            audition_id,
        })
        .map_err(PadAuditionError::QueueFull)?;
        self.held_auditions.push(audition_id);
        Ok(audition_id)
    }

    pub fn release_pad_audition(&mut self, audition_id: u32) -> Result<(), CrumbsCommandQueueFull> {
        let Some(index) = self.held_auditions.iter().position(|id| *id == audition_id) else {
            return Ok(());
        };
        // This sender is the only producer, and its other writes can never
        // occupy the capacity reserved for an active audition's release.
        self.producer
            .push(NativeCrumbsCommand::Engine(CrumbsCommand::PadAuditionOff {
                audition_id,
            }))
            .map_err(|_| CrumbsCommandQueueFull)?;
        self.held_auditions.swap_remove(index);
        Ok(())
    }

    #[cfg(test)]
    pub fn slots(&self) -> usize {
        self.producer.slots()
    }

    #[cfg(test)]
    pub fn capacity(&self) -> usize {
        self.producer.buffer().capacity()
    }
}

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
        self.drain_control();

        // Render up to each event's own frame before dispatching it, so a note
        // sounds on the sample it was written for rather than at the head of
        // the block that carried it. Dispatching the whole list first puts
        // every note up to a buffer early, which is a timing no DAW invents.
        // The engine stamps its events non-decreasing, so the cursor only ever
        // moves forward.
        let mut cursor = 0;
        let mut peak_left = 0.0f32;
        let mut peak_right = 0.0f32;
        for event in midi_events {
            let offset = (event.frame_offset as usize).min(num_samples);
            if offset > cursor {
                self.render_segment(left, right, cursor, offset);
                peak_left = peak_left.max(self.engine.read_peak_left());
                peak_right = peak_right.max(self.engine.read_peak_right());
                cursor = offset;
            }
            self.dispatch_note(event);
        }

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
                self.engine
                    .handle_command(CrumbsCommand::NoteOnWithVoice {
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
            self.engine
                .handle_command(CrumbsCommand::NoteOffWithVoice {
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
