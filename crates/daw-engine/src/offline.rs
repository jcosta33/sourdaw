//! Deterministic offline rendering: the scheduler without a device.
//!
//! An [`OfflineRenderer`] is the same [`AudioScheduler`] the render callback
//! drives, built over the same command ring, with the caller's loop standing in
//! for the device: no stream, no negotiation, no wall clock. That identity is
//! the point — it makes this the null-test oracle for the native
//! `AudioGraphBackend`: the same command batch rendered here and played live
//! goes through one graph implementation, so a difference between the two is a
//! transport defect, not a second renderer drifting.
//!
//! Determinism holds by construction: the graph addresses everything in
//! absolute timeline frames, the command ring is drained at block boundaries,
//! and nothing here reads a clock or a device. The same commands over the same
//! frame count produce bit-identical output.

use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::float_mode::FlushDenormals;
use crate::midi::diagnostics::{
    active_midi_rt_diagnostics_channel, ActiveMidiRtDiagnosticsSnapshot,
};
use crate::scheduler::{
    graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler,
    GraphCommand, GraphProgressSnapshot, RetiredGraphObjects, TransportPositionSnapshot,
    EFFECT_TABLE_CAPACITY,
};
use crate::timeline::{timeline_rt_diagnostics_channel, TimelineRtDiagnosticsSnapshot};
use rtrb::{Consumer, Producer, RingBuffer};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// The block size an offline render advances by, matching the period the live
/// engine prefers so block-boundary behaviour (device-parameter landings,
/// block-constant fast paths) is exercised on the same grain.
pub const OFFLINE_BLOCK_FRAMES: usize = 512;

/// The control side's hold on one offline render: the request to stop it, and
/// how far it has got.
///
/// Shared between the thread rendering and whoever may cancel it. Both fields
/// are atomics read and written between blocks, never inside one, so a cancel
/// costs the render loop one load per block and a progress read costs the
/// reader nothing it could wait on.
#[derive(Debug, Default)]
pub struct OfflineRenderControl {
    cancelled: AtomicBool,
    rendered_frames: AtomicUsize,
    rendered_frames_base: AtomicUsize,
}

impl OfflineRenderControl {
    /// Ask the render to stop at its next block boundary. Idempotent, and
    /// effective even before the render starts.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    /// Frames rendered so far, published after each whole block.
    pub fn rendered_frames(&self) -> usize {
        self.rendered_frames.load(Ordering::Acquire)
    }

    /// Frames already rendered before the next controlled call, so a
    /// sectioned render reports progress over the whole programme rather than
    /// only the section in hand. Zero by default: a one-shot render is
    /// unchanged.
    pub fn set_rendered_frames_base(&self, frames: usize) {
        self.rendered_frames_base.store(frames, Ordering::Release);
        self.rendered_frames.store(frames, Ordering::Release);
    }

    fn rendered_frames_base(&self) -> usize {
        self.rendered_frames_base.load(Ordering::Acquire)
    }
}

/// A render that stopped because it was cancelled, with the frames it had
/// rendered whole by then. The partial output is discarded with it: a print
/// cut short is not the batch.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct OfflineRenderCancelled {
    pub rendered_frames: usize,
}

/// Why [`OfflineRenderer::push`] refused a command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OfflineCommandError {
    /// The offline effect table already holds [`EFFECT_TABLE_CAPACITY`] entries.
    EffectTableFull,
    /// The offline command ring has no free slot.
    QueueFull,
}

impl core::fmt::Display for OfflineCommandError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::EffectTableFull => write!(
                f,
                "effect-table-full: the offline render already holds its maximum of \
                 {EFFECT_TABLE_CAPACITY} native devices and plugins"
            ),
            Self::QueueFull => f.write_str("Offline command queue full"),
        }
    }
}

impl std::error::Error for OfflineCommandError {}

/// Why [`OfflineRenderer::render_in_blocks`] refused a block size.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OfflineBlockError {
    /// A block of no frames would never advance the render.
    ZeroBlock,
    /// The block is larger than any callback the live engine can be handed
    /// ([`MAX_CALLBACK_FRAMES`]); the scheduler would clamp it silently.
    BlockAboveCallbackCeiling { requested: usize },
}

impl core::fmt::Display for OfflineBlockError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::ZeroBlock => f.write_str("zero-block: an offline render block needs a frame"),
            Self::BlockAboveCallbackCeiling { requested } => write!(
                f,
                "block-above-callback-ceiling: a block of {requested} frames exceeds the \
                 {MAX_CALLBACK_FRAMES}-frame callback the live engine can be handed"
            ),
        }
    }
}

impl std::error::Error for OfflineBlockError {}

/// The scheduler, a command ring, and a render loop — and no audio stream.
///
/// Field order is drop order and is load bearing, exactly as `AppState`'s is:
/// the command producer must go first so the scheduler's shutdown retirement,
/// which drains the command ring until it is abandoned, finds it abandoned;
/// the retirement consumer goes last so everything the scheduler hands back
/// (including its own shutdown retirement) is freed here, on the control
/// thread that owns this value.
pub struct OfflineRenderer {
    command_tx: Producer<GraphCommand>,
    scheduler: AudioScheduler,
    retired_rx: Consumer<RetiredGraphObjects>,
    sample_rate: f32,
    /// Effect-table entries the pushed commands register, net of the ones
    /// they retire: the offline counterpart of the live engine's ledger, so a
    /// registration past the table is refused at the push rather than dropped
    /// and counted by the callback.
    effect_registrations: usize,
}

impl OfflineRenderer {
    /// Build a renderer whose command ring holds `command_capacity` commands.
    ///
    /// The capacity is the caller's whole-batch guarantee: a caller that sizes
    /// it to its validated batch can push every command before the first block
    /// renders, so the graph is never observed half-built.
    pub fn new(sample_rate: f32, command_capacity: usize) -> Self {
        let command_capacity = command_capacity.max(1);
        // The retirement ring's real bound is the command ring: `update_graph`
        // drains the *entire* command ring in one call, every command can
        // produce at most one retirement, and a retirement the ring cannot
        // take makes `update_graph` return early — deferring the rest of the
        // batch past a rendered block and breaking the whole-batch guarantee.
        // One command ring of slots plus the scheduler's reserved shutdown
        // slot therefore always suffices and never defers — the same
        // arithmetic behind the live engine's `RETIREMENT_QUEUE_CAPACITY`
        // (its 256-slot command ring plus one).
        let (command_tx, command_rx) = RingBuffer::new(command_capacity);
        let (retired_tx, retired_rx) = RingBuffer::new(command_capacity + 1);
        let (midi_diagnostics_tx, _midi_diagnostics_reader) = active_midi_rt_diagnostics_channel();
        let (timeline_diagnostics_tx, _timeline_diagnostics_reader) =
            timeline_rt_diagnostics_channel();
        let (graph_progress_tx, _graph_progress_reader) = graph_progress_channel();
        let (transport_position_tx, _transport_position_reader) = transport_position_channel();
        let (meter_tx, _meter_reader) = meter_channel();
        let scheduler = AudioScheduler::with_rt_diagnostics(
            command_rx,
            retired_tx,
            sample_rate,
            midi_diagnostics_tx,
            timeline_diagnostics_tx,
            graph_progress_tx,
            transport_position_tx,
            meter_tx,
        );

        Self {
            command_tx,
            scheduler,
            retired_rx,
            sample_rate,
            effect_registrations: 0,
        }
    }

    pub const fn sample_rate(&self) -> f32 {
        self.sample_rate
    }

    #[cfg(test)]
    pub fn set_device_resting_enabled(&mut self, enabled: bool) {
        self.scheduler.set_device_resting_enabled(enabled);
    }

    #[cfg(test)]
    pub(crate) fn scheduler(&self) -> &AudioScheduler {
        &self.scheduler
    }

    /// Free slots on the command ring.
    pub fn command_slots(&self) -> usize {
        self.command_tx.slots()
    }

    /// Queue one command. It reaches the graph at the next block boundary.
    ///
    /// Admitted against the effect table first, in push order, exactly as the
    /// live engine admits a batch: the callback can only count a registration
    /// it has no room for, and a render that dropped a device is not the batch.
    pub fn push(&mut self, command: GraphCommand) -> Result<(), OfflineCommandError> {
        let registrations = match command.effect_table_delta() {
            delta if delta > 0 => {
                let admitted = self.effect_registrations + delta.unsigned_abs();
                if admitted > EFFECT_TABLE_CAPACITY {
                    return Err(OfflineCommandError::EffectTableFull);
                }
                admitted
            }
            delta => self
                .effect_registrations
                .saturating_sub(delta.unsigned_abs()),
        };
        self.command_tx
            .push(command)
            .map_err(|_| OfflineCommandError::QueueFull)?;
        self.effect_registrations = registrations;
        Ok(())
    }

    /// The graph's refusal counters, for callers proving a batch was taken
    /// whole rather than partially dropped.
    pub fn timeline_diagnostics(&self) -> TimelineRtDiagnosticsSnapshot {
        self.scheduler.timeline().diagnostics()
    }

    /// The MIDI refusal counters: a scheduled-note batch the store refused and
    /// a note the block's event buffer could not hold are counted here and
    /// nowhere else, so a caller that prints without reading them prints the
    /// dropped notes as rests.
    pub fn midi_diagnostics(&self) -> ActiveMidiRtDiagnosticsSnapshot {
        self.scheduler.midi_rt_diagnostics()
    }

    /// The progress echo the live engine publishes per callback, read
    /// directly here because this thread *is* the render thread — the offline
    /// stand-in for [`crate::EngineHandle::graph_progress_snapshot`], with no
    /// lag by construction. Batches count only when pushed behind a
    /// [`GraphCommand::BeginBatch`] fence, exactly as the live drain counts
    /// them.
    pub fn graph_progress(&self) -> GraphProgressSnapshot {
        self.scheduler.graph_progress()
    }

    /// Apply every queued command now, before any block renders, so the
    /// compensation pass has aimed the whole batch and
    /// [`Self::master_summing_depth`] answers for it. The first block's own
    /// drain then finds the ring empty, so the render is the one an unsettled
    /// renderer would produce.
    pub fn settle_graph(&mut self) {
        self.scheduler.update_graph();
        while self.retired_rx.pop().is_ok() {}
    }

    /// How many frames late the master prints timeline frame zero, as the
    /// latest compensation pass aimed it. Read after [`Self::settle_graph`]
    /// for the depth of everything pushed so far.
    pub fn master_summing_depth(&self) -> usize {
        self.scheduler.timeline().master_summing_depth()
    }

    /// Where the transport stands, read directly for the same reason
    /// [`Self::graph_progress`] is: this thread is the render thread.
    pub fn transport_position(&self) -> TransportPositionSnapshot {
        self.scheduler.transport_position()
    }

    /// Render `frames` frames into planar stereo, in
    /// [`OFFLINE_BLOCK_FRAMES`]-sized steps.
    ///
    /// Each block drains the command ring first, exactly as the live callback
    /// does, then renders; retirements are reclaimed here between blocks —
    /// this thread is both the command side and the render side, so freeing is
    /// safe and keeps the retirement ring from stalling the graph.
    pub fn render(&mut self, frames: usize) -> (Vec<f32>, Vec<f32>) {
        let mut left = vec![0.0f32; frames];
        let mut right = vec![0.0f32; frames];
        self.render_blocks(&mut left, &mut right, OFFLINE_BLOCK_FRAMES, None);
        (left, right)
    }

    /// [`Self::render`] in steps of `block_frames`: the oracle for the other
    /// periods a device may hand the live callback.
    ///
    /// The live engine serves whatever period the device negotiates, up to
    /// [`MAX_CALLBACK_FRAMES`], so a graph's output must not depend on the
    /// block grain. This is the same loop `render` runs, with the grain chosen
    /// by the caller; a block the live callback could never be handed is
    /// refused rather than clamped by the scheduler into a silently different
    /// render.
    pub fn render_in_blocks(
        &mut self,
        frames: usize,
        block_frames: usize,
    ) -> Result<(Vec<f32>, Vec<f32>), OfflineBlockError> {
        if block_frames == 0 {
            return Err(OfflineBlockError::ZeroBlock);
        }
        if block_frames > MAX_CALLBACK_FRAMES {
            return Err(OfflineBlockError::BlockAboveCallbackCeiling {
                requested: block_frames,
            });
        }
        let mut left = vec![0.0f32; frames];
        let mut right = vec![0.0f32; frames];
        self.render_blocks(&mut left, &mut right, block_frames, None);
        Ok((left, right))
    }

    /// Render a single caller-supplied stereo block into `left` and `right`.
    ///
    /// Runs the same scheduler drain and process path as [`Self::render_in_blocks`];
    /// callers reusing buffers across blocks must clear them before each call
    /// because the timeline sums into the provided slices.
    pub fn render_block_into(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
    ) -> Result<(), OfflineBlockError> {
        assert_eq!(
            left.len(),
            right.len(),
            "an offline render needs the same frame count on both channels"
        );
        if left.is_empty() {
            return Err(OfflineBlockError::ZeroBlock);
        }
        if left.len() > MAX_CALLBACK_FRAMES {
            return Err(OfflineBlockError::BlockAboveCallbackCeiling {
                requested: left.len(),
            });
        }
        self.render_blocks(left, right, left.len(), None);
        Ok(())
    }

    /// [`Self::render`], stopping between blocks once `control` is cancelled.
    ///
    /// The cancel is read before every block, the first included, so a render
    /// cancelled before it starts renders nothing. It is never read inside a
    /// block: a block is the scheduler's unit of work, and the live callback
    /// cannot stop halfway through one either.
    pub fn render_controlled(
        &mut self,
        frames: usize,
        control: &OfflineRenderControl,
    ) -> Result<(Vec<f32>, Vec<f32>), OfflineRenderCancelled> {
        let mut left = vec![0.0f32; frames];
        let mut right = vec![0.0f32; frames];
        self.render_controlled_into(&mut left, &mut right, control)?;
        Ok((left, right))
    }

    /// [`Self::render_controlled`] into caller-owned planar buffers.
    ///
    /// A sectioned render keeps one fixed buffer pair for the whole programme
    /// and reuses it section by section, so the render never allocates a
    /// whole-programme span. The scheduler sums every strip into the caller's
    /// pair rather than overwriting it: the caller clears the slices it is
    /// about to render before calling, so a reused buffer never carries the
    /// previous section's audio. The two slices are the same length; the
    /// render advances by [`OFFLINE_BLOCK_FRAMES`], and a final slice shorter
    /// than a block is rendered as its own final partial block, exactly as a
    /// one-shot render of the same frames does.
    pub fn render_controlled_into(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        control: &OfflineRenderControl,
    ) -> Result<(), OfflineRenderCancelled> {
        assert_eq!(
            left.len(),
            right.len(),
            "an offline render needs the same frame count on both channels"
        );
        match self.render_blocks(left, right, OFFLINE_BLOCK_FRAMES, Some(control)) {
            Some(cancelled) => Err(cancelled),
            None => Ok(()),
        }
    }

    /// The one render loop. Answers the cancellation that stopped it, or
    /// `None` when every frame rendered.
    fn render_blocks(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        block_frames: usize,
        control: Option<&OfflineRenderControl>,
    ) -> Option<OfflineRenderCancelled> {
        // The same float mode the live callback renders under, so a subnormal
        // tail is flushed identically offline and live.
        let _flush_denormals = FlushDenormals::engage();
        let frames = left.len();
        let base = control.map_or(0, OfflineRenderControl::rendered_frames_base);

        let mut rendered = 0usize;
        while rendered < frames {
            if control.is_some_and(OfflineRenderControl::is_cancelled) {
                return Some(OfflineRenderCancelled {
                    rendered_frames: base + rendered,
                });
            }
            let block = (frames - rendered).min(block_frames);
            self.scheduler.update_graph();
            self.scheduler.process_block(
                &mut left[rendered..rendered + block],
                &mut right[rendered..rendered + block],
                block,
            );
            while self.retired_rx.pop().is_ok() {}
            rendered += block;
            if let Some(control) = control {
                control
                    .rendered_frames
                    .store(base + rendered, Ordering::Release);
            }
        }

        None
    }
}

#[cfg(test)]
mod tests;
