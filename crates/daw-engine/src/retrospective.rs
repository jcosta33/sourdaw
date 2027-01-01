//! Retrospective audio retention: about sixty seconds, one explicit target,
//! gated on arming.
//!
//! This is not the device-input FIFO. That ring is latency slack between the
//! input callback and the render callback. This module keeps a separate
//! rolling buffer of recent input so a performance played before record can be
//! recovered. Storage is allocated on the control thread when armed; the
//! capture callback only copies into it.

use rtrb::{Consumer, Producer, PushError, RingBuffer};
use std::ops::RangeInclusive;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

/// Seconds of interleaved audio retained while the ring is armed.
pub const RETROSPECTIVE_SECONDS: u32 = 60;

/// Channel counts a retrospective ring may be armed with.
///
/// The ring is stereo by convention: punch arms two channels, and a device
/// delivering more is narrowed to the armed width on the capture callback
/// ([`RetrospectiveWriter::write_block`]). The upper bound also bounds the
/// allocation an arm makes, so a caller-supplied count can never size sixty
/// seconds of storage past what the host can hold.
pub const RETROSPECTIVE_CHANNEL_RANGE: RangeInclusive<usize> = 1..=2;

/// Command slots between the control thread and the capture callback.
///
/// Arm and disarm are rare; a small SPSC is enough that a burst of replaces
/// still lands before the next input block drains them.
const COMMAND_CAPACITY: usize = 8;

/// Retired buffers waiting for the control thread to free them.
///
/// The capture callback must not free; it pushes the previous allocation here
/// and the control side drops it on the next arm, disarm, or drop.
const RETIRE_CAPACITY: usize = 8;

/// Frames of capacity for one armed retrospective window at `sample_rate`.
pub fn retrospective_capacity_frames(sample_rate: f32) -> usize {
    if !sample_rate.is_finite() || sample_rate <= 0.0 {
        return 0;
    }
    (sample_rate as u64).saturating_mul(u64::from(RETROSPECTIVE_SECONDS)) as usize
}

enum RetrospectiveCommand {
    Arm {
        track_id: usize,
        channels: usize,
        buffer: Box<[f32]>,
    },
    Disarm,
}

struct ActiveRing {
    track_id: usize,
    channels: usize,
    buffer: Box<[f32]>,
    /// Next interleaved sample index to write (wraps at `buffer.len()`).
    write_head: usize,
    /// How many interleaved samples currently hold retained audio.
    filled: usize,
}

impl ActiveRing {
    fn write_block(&mut self, block: &[f32]) {
        let capacity = self.buffer.len();
        if capacity == 0 || block.is_empty() {
            return;
        }

        // Copy in chunks that do not wrap mid-write.
        let mut src = 0;
        while src < block.len() {
            let space_to_end = capacity - self.write_head;
            let n = (block.len() - src).min(space_to_end);
            self.buffer[self.write_head..self.write_head + n].copy_from_slice(&block[src..src + n]);
            self.write_head = (self.write_head + n) % capacity;
            src += n;
        }

        self.filled = (self.filled + block.len()).min(capacity);
    }

    /// Copy the first `self.channels` samples of every `in_channels`-wide
    /// frame, dropping the rest. Writes only inside `buffer` (wrapping at
    /// capacity), so a wider device never grows the armed allocation.
    fn write_leading_channels(&mut self, block: &[f32], in_channels: usize) {
        let out_channels = self.channels;
        if out_channels == 0 || in_channels < out_channels {
            return;
        }

        for frame in block.chunks_exact(in_channels) {
            self.write_block(&frame[..out_channels]);
        }
    }

    /// Copy a mono block into this wider ring by repeating each sample across
    /// every armed channel. Writes only inside `buffer` (wrapping at capacity).
    fn write_mono_upmix(&mut self, mono: &[f32]) {
        let capacity = self.buffer.len();
        let out_channels = self.channels;
        if capacity == 0 || mono.is_empty() || out_channels == 0 {
            return;
        }

        for &sample in mono {
            for _ in 0..out_channels {
                self.buffer[self.write_head] = sample;
                self.write_head = (self.write_head + 1) % capacity;
                self.filled = (self.filled + 1).min(capacity);
            }
        }
    }

    /// Oldest-first copy of the retained region into `out`.
    fn copy_retained(&self, out: &mut [f32]) -> usize {
        let n = self.filled.min(out.len());
        if n == 0 {
            return 0;
        }

        let capacity = self.buffer.len();
        let start = if self.filled == capacity {
            self.write_head
        } else {
            0
        };

        let first = (capacity - start).min(n);
        out[..first].copy_from_slice(&self.buffer[start..start + first]);
        if first < n {
            out[first..n].copy_from_slice(&self.buffer[..n - first]);
        }
        n
    }
}

/// Control-thread half: arms exactly one target and allocates storage.
pub struct RetrospectiveControl {
    commands: Producer<RetrospectiveCommand>,
    retired: Consumer<Box<[f32]>>,
    /// Last target handed to [`Self::arm`], or `None` after disarm.
    ///
    /// Mirrored here so a control thread can name the target without reading
    /// the capture callback's private state. The capture side is authoritative
    /// once it has drained the matching command.
    target_track_id: Option<usize>,
    /// Shared with the writer so [`Self::retained_samples`] can read what the
    /// last drained write left behind without locking.
    retained_samples: Arc<AtomicUsize>,
}

/// Capture-callback half: copies input when armed, retains nothing when not.
pub struct RetrospectiveWriter {
    commands: Consumer<RetrospectiveCommand>,
    retired: Producer<Box<[f32]>>,
    active: Option<ActiveRing>,
    /// Shared with the control half so [`RetrospectiveControl::retained_samples`]
    /// can read what the last drained write left behind without locking.
    retained_samples: Arc<AtomicUsize>,
}

/// Build the control and capture halves of a retrospective ring.
///
/// Both start disarmed. Arming on the control half allocates; the capture
/// half installs that storage the next time it writes (or when it drains
/// pending commands).
pub fn retrospective_capture() -> (RetrospectiveControl, RetrospectiveWriter) {
    let (commands_tx, commands_rx) = RingBuffer::new(COMMAND_CAPACITY);
    let (retired_tx, retired_rx) = RingBuffer::new(RETIRE_CAPACITY);
    let retained_samples = Arc::new(AtomicUsize::new(0));

    let control = RetrospectiveControl {
        commands: commands_tx,
        retired: retired_rx,
        target_track_id: None,
        retained_samples: Arc::clone(&retained_samples),
    };
    let writer = RetrospectiveWriter {
        commands: commands_rx,
        retired: retired_tx,
        active: None,
        retained_samples,
    };
    (control, writer)
}

impl RetrospectiveControl {
    /// Arm retention for exactly one track.
    ///
    /// Allocates sixty seconds at `sample_rate` × `channels` on this thread.
    /// A later arm replaces the previous target; it does not fan out.
    ///
    /// A `channels` outside [`RETROSPECTIVE_CHANNEL_RANGE`], or a window whose
    /// sample count does not fit `usize`, disarms rather than declining: the
    /// caller asked to stop retaining under whatever it armed before, and a
    /// previous target left in place would keep recording for a request that
    /// was refused.
    pub fn arm(&mut self, track_id: usize, sample_rate: f32, channels: usize) {
        self.drain_retired();

        if !RETROSPECTIVE_CHANNEL_RANGE.contains(&channels) {
            self.disarm();
            return;
        }

        let frames = retrospective_capacity_frames(sample_rate);
        let Some(samples) = frames.checked_mul(channels).filter(|&samples| samples > 0) else {
            self.disarm();
            return;
        };

        // Keep one command slot free so [`Self::disarm`] can always deliver.
        // Filling the ring with Arms would refuse Disarm, leaving this side
        // still aimed at the last target and the writer armed.
        if self.commands.slots() < 2 {
            return;
        }

        let buffer = vec![0.0f32; samples].into_boxed_slice();
        match self.commands.push(RetrospectiveCommand::Arm {
            track_id,
            channels,
            buffer,
        }) {
            Ok(()) => self.target_track_id = Some(track_id),
            // Capture side has not drained; drop the allocation rather than
            // blocking the control thread. Leave any prior target in place —
            // those Arms are still queued.
            Err(PushError::Full(_)) => {}
        }
    }

    /// Stop retention. Later writes keep nothing.
    ///
    /// Clears [`Self::target_track_id`] only when Disarm is queued. A full
    /// command ring must not claim stopped while the writer may still retain.
    pub fn disarm(&mut self) {
        self.drain_retired();
        if self.commands.push(RetrospectiveCommand::Disarm).is_ok() {
            self.target_track_id = None;
        }
    }

    /// Push a disarm without draining the retire ring — test-only, so a full
    /// retire ring can be observed on the capture callback without the control
    /// side emptying it first.
    #[cfg(test)]
    fn push_disarm_leaving_retired(&mut self) {
        if self.commands.push(RetrospectiveCommand::Disarm).is_ok() {
            self.target_track_id = None;
        }
    }

    /// Push an Arm without the disarm-slot reserve or retire drain — test-only,
    /// so a writer drain can fill the retire ring exactly.
    #[cfg(test)]
    fn push_arm_leaving_retired(&mut self, track_id: usize, channels: usize, samples: usize) {
        let buffer = vec![0.0f32; samples.max(1)].into_boxed_slice();
        if self
            .commands
            .push(RetrospectiveCommand::Arm {
                track_id,
                channels,
                buffer,
            })
            .is_ok()
        {
            self.target_track_id = Some(track_id);
        }
    }

    /// The track id last passed to [`Self::arm`], if still armed from this side.
    pub fn target_track_id(&self) -> Option<usize> {
        self.target_track_id
    }

    /// Interleaved samples the writer currently retains, published after each
    /// drained write. Zero while disarmed.
    pub fn retained_samples(&self) -> usize {
        self.retained_samples.load(Ordering::Relaxed)
    }

    fn drain_retired(&mut self) {
        while let Ok(buffer) = self.retired.pop() {
            drop(buffer);
        }
    }
}

impl Drop for RetrospectiveControl {
    fn drop(&mut self) {
        let _ = self.commands.push(RetrospectiveCommand::Disarm);
        self.drain_retired();
    }
}

impl RetrospectiveWriter {
    /// A writer nothing can arm — for seams that only exercise the device FIFO.
    pub fn inert() -> Self {
        retrospective_capture().1
    }

    /// Install pending arm/disarm commands, then copy `block` when armed.
    ///
    /// No heap allocation and no lock. A disarmed writer returns immediately.
    /// Matching channel counts copy as-is. A block wider than the armed ring
    /// (a four- or eight-input interface into the stereo punch ring) keeps the
    /// first armed-width channels of each frame, in place. A mono block into a
    /// wider armed ring is retained by repeating each sample across the armed
    /// channels. A block whose length is not a whole number of frames, and any
    /// other channel mismatch, is refused rather than written past capacity.
    #[inline]
    pub fn write_block(&mut self, block: &[f32], channels: usize) {
        self.drain_commands();

        let Some(active) = self.active.as_mut() else {
            return;
        };

        if channels == 0 || !block.len().is_multiple_of(channels) {
            return;
        }

        if channels == active.channels {
            active.write_block(block);
            self.retained_samples
                .store(active.filled, Ordering::Relaxed);
            return;
        }

        if channels > active.channels {
            active.write_leading_channels(block, channels);
            self.retained_samples
                .store(active.filled, Ordering::Relaxed);
            return;
        }

        // Punch arms stereo by convention while the device may deliver mono.
        // Upmix in-place; never grow the armed allocation.
        if channels == 1 && active.channels > 1 {
            active.write_mono_upmix(block);
            self.retained_samples
                .store(active.filled, Ordering::Relaxed);
        }
    }

    /// Whether the writer currently holds an armed ring.
    pub fn is_armed(&self) -> bool {
        self.active.is_some()
    }

    /// Track id of the armed ring, if any.
    pub fn target_track_id(&self) -> Option<usize> {
        self.active.as_ref().map(|ring| ring.track_id)
    }

    /// Interleaved samples currently retained.
    pub fn retained_samples(&self) -> usize {
        self.active.as_ref().map(|ring| ring.filled).unwrap_or(0)
    }

    /// Capacity in interleaved samples, or zero when disarmed.
    pub fn capacity_samples(&self) -> usize {
        self.active
            .as_ref()
            .map(|ring| ring.buffer.len())
            .unwrap_or(0)
    }

    /// Oldest-first copy of retained audio into `out`. Returns samples written.
    pub fn copy_retained(&self, out: &mut [f32]) -> usize {
        self.active
            .as_ref()
            .map(|ring| ring.copy_retained(out))
            .unwrap_or(0)
    }

    #[inline]
    fn drain_commands(&mut self) {
        while let Ok(command) = self.commands.pop() {
            match command {
                RetrospectiveCommand::Arm {
                    track_id,
                    channels,
                    buffer,
                } => {
                    if let Some(previous) = self.active.take() {
                        self.retire(previous.buffer);
                    }
                    self.active = Some(ActiveRing {
                        track_id,
                        channels,
                        buffer,
                        write_head: 0,
                        filled: 0,
                    });
                    self.retained_samples.store(0, Ordering::Relaxed);
                }
                RetrospectiveCommand::Disarm => {
                    if let Some(previous) = self.active.take() {
                        self.retire(previous.buffer);
                    }
                    self.retained_samples.store(0, Ordering::Relaxed);
                }
            }
        }
    }

    #[inline]
    fn retire(&mut self, buffer: Box<[f32]>) {
        if let Err(PushError::Full(buffer)) = self.retired.push(buffer) {
            // Retire ring full: the control thread is not draining. Freeing
            // here would run the allocator on the capture callback. Forget
            // instead — a leak under a full ring is the degradation the
            // capacity is sized to make unreachable in ordinary use.
            std::mem::forget(buffer);
        }
    }
}

impl Drop for RetrospectiveWriter {
    fn drop(&mut self) {
        self.drain_commands();
        if let Some(active) = self.active.take() {
            drop(active.buffer);
        }
        while let Ok(command) = self.commands.pop() {
            match command {
                RetrospectiveCommand::Arm { buffer, .. } => drop(buffer),
                RetrospectiveCommand::Disarm => {}
            }
        }
    }
}

#[cfg(test)]
mod tests;
