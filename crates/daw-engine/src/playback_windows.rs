//! The control-to-callback boundary for bounded native clip PCM.
//!
//! Each clip has three stereo buffers. A buffer is owned by exactly one of
//! the callback's slots, the reader (including either ring), or the existing
//! graph reclaimer. Holding a read therefore spends a buffer out of the
//! same budget as cached PCM. Neither a late response nor a full queue can
//! cause the callback to allocate or free a buffer.

use std::sync::atomic::{AtomicU64, Ordering};

use rtrb::{Consumer, Producer, PushError, RingBuffer};
use triple_buffer::{Input, Output};

use crate::audio_thread::MAX_CALLBACK_FRAMES;

/// A read covers at most two maximum render spans of interleaved stereo.
pub const PLAYBACK_WINDOW_FRAMES: usize = 2 * MAX_CALLBACK_FRAMES;
/// Total windows per clip, including cached, queued and in-flight PCM.
pub const PLAYBACK_WINDOW_SLOTS: usize = 3;

static NEXT_READER_ID: AtomicU64 = AtomicU64::new(0);

/// An exact request for native-rate PCM from an immutable source revision.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PlaybackWindowRequest {
    reader_id: u64,
    slot: usize,
    serial: u64,
    /// The scheduler's position generation at the request boundary.
    pub playback_epoch: u64,
    pub source_revision: u64,
    pub start_frame: u64,
    pub frames: usize,
}

impl PlaybackWindowRequest {
    fn contains(self, frame: u64) -> bool {
        frame >= self.start_frame && frame - self.start_frame < self.frames as u64
    }
}

/// A backing read can fail independently of the audio deadline.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PlaybackReadError {
    MissingSource,
    Failed,
}

/// The control endpoint could not accept the completion.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PlaybackCompletionError {
    Closed,
    NotPending,
    Full,
}

/// Counts for one windowed clip, published from the render path.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct PlaybackWindowDiagnostics {
    /// One entry per contiguous run of required samples with no available PCM.
    pub underruns: u64,
    /// Completions from a previous playback epoch or a different revision.
    pub stale_replies: u64,
    /// A current reply with a wrong frame count or non-finite samples.
    pub malformed_replies: u64,
    pub failed_reads: u64,
    pub missing_sources: u64,
    /// Buffers in the request ring, at the reader, or in the reply ring.
    pub outstanding_reads: usize,
    pub retained_windows: usize,
}

type StereoBuffer = Box<[[f32; 2]]>;

struct ReadLease {
    request: PlaybackWindowRequest,
    pcm: StereoBuffer,
}

#[derive(Clone, Copy)]
enum ReadOutcome {
    Ready,
    StaleRevision,
    Malformed,
    Error(PlaybackReadError),
}

struct ReadReply {
    lease: ReadLease,
    outcome: ReadOutcome,
}

/// The off-callback endpoint belonging to one windowed clip. The caller
/// schedules the reads it takes, and completes them on this endpoint in
/// whatever order they finish.
pub struct PlaybackWindowReader {
    requests: Consumer<ReadLease>,
    replies: Producer<ReadReply>,
    pending: [Option<ReadLease>; PLAYBACK_WINDOW_SLOTS],
    diagnostics: Output<PlaybackWindowDiagnostics>,
}

impl PlaybackWindowReader {
    /// The retired clip's callback endpoint has been reclaimed.
    pub fn is_closed(&self) -> bool {
        self.requests.is_abandoned()
    }

    pub fn next_request(&mut self) -> Option<PlaybackWindowRequest> {
        if self.is_closed() {
            return None;
        }
        let lease = self.requests.pop().ok()?;
        let request = lease.request;
        self.pending[request.slot] = Some(lease);
        Some(request)
    }

    /// Complete a still-pending request. The producer writes into reserved
    /// stereo PCM on the control side and reports the actual frame count.
    /// The authoritative source length was declared with the clip, so a
    /// short read inside that source is a malformed reply.
    pub fn complete(
        &mut self,
        request: PlaybackWindowRequest,
        source_revision: u64,
        fill: impl FnOnce(&mut [[f32; 2]]) -> Result<usize, PlaybackReadError>,
    ) -> Result<(), PlaybackCompletionError> {
        if self.is_closed() {
            return Err(PlaybackCompletionError::Closed);
        }
        let pending = &mut self.pending[request.slot];
        let Some(mut lease) = pending.take_if(|lease| lease.request == request) else {
            return Err(PlaybackCompletionError::NotPending);
        };

        let outcome = if source_revision != request.source_revision {
            ReadOutcome::StaleRevision
        } else {
            let pcm = &mut lease.pcm[..request.frames];
            // A reused slot must not supply unwritten samples in a reply
            // whose producer reports the full frame count.
            pcm.fill([f32::NAN; 2]);
            match fill(pcm) {
                Ok(frames)
                    if frames == request.frames && pcm.iter().flatten().all(|x| x.is_finite()) =>
                {
                    ReadOutcome::Ready
                }
                Ok(_) => ReadOutcome::Malformed,
                Err(error) => ReadOutcome::Error(error),
            }
        };

        if let Err(PushError::Full(reply)) = self.replies.push(ReadReply { lease, outcome }) {
            // The three leases also bound both queues, so their total cannot
            // fill this queue while the reader is still holding another lease.
            // Keep ownership if that invariant is ever changed.
            *pending = Some(reply.lease);
            return Err(PlaybackCompletionError::Full);
        }
        Ok(())
    }

    pub fn diagnostics(&mut self) -> PlaybackWindowDiagnostics {
        *self.diagnostics.read()
    }
}

struct WindowSlot {
    pcm: Option<StereoBuffer>,
    request: Option<PlaybackWindowRequest>,
}

pub(crate) struct PlaybackWindowSource {
    reader_id: u64,
    revision: u64,
    length: u64,
    requests: Producer<ReadLease>,
    replies: Consumer<ReadReply>,
    slots: [WindowSlot; PLAYBACK_WINDOW_SLOTS],
    serial: u64,
    in_gap: bool,
    diagnostics: PlaybackWindowDiagnostics,
    publisher: Input<PlaybackWindowDiagnostics>,
}

impl PlaybackWindowSource {
    pub(crate) fn new(revision: u64, length: u64) -> (Box<Self>, PlaybackWindowReader) {
        let (request_tx, request_rx) = RingBuffer::new(PLAYBACK_WINDOW_SLOTS);
        let (reply_tx, reply_rx) = RingBuffer::new(PLAYBACK_WINDOW_SLOTS);
        let diagnostics = PlaybackWindowDiagnostics::default();
        let (publisher, output) = triple_buffer::triple_buffer(&diagnostics);
        let source = Box::new(Self {
            reader_id: NEXT_READER_ID.fetch_add(1, Ordering::Relaxed),
            revision,
            length,
            requests: request_tx,
            replies: reply_rx,
            slots: std::array::from_fn(|_| WindowSlot {
                pcm: Some(vec![[0.0; 2]; PLAYBACK_WINDOW_FRAMES].into_boxed_slice()),
                request: None,
            }),
            serial: 0,
            in_gap: false,
            diagnostics,
            publisher,
        });
        let reader = PlaybackWindowReader {
            requests: request_rx,
            replies: reply_tx,
            pending: std::array::from_fn(|_| None),
            diagnostics: output,
        };
        (source, reader)
    }

    pub(crate) const fn length(&self) -> u64 {
        self.length
    }

    fn receive(&mut self, playback_epoch: u64) {
        for _ in 0..PLAYBACK_WINDOW_SLOTS {
            let Ok(ReadReply { lease, outcome }) = self.replies.pop() else {
                break;
            };
            let ReadLease { request, pcm } = lease;
            let slot = &mut self.slots[request.slot];
            // The slot lent this exact buffer. The reader can return it once,
            // and another request cannot reuse the slot until it comes back.
            slot.pcm = Some(pcm);
            slot.request = None;
            if request.playback_epoch != playback_epoch {
                self.diagnostics.stale_replies = self.diagnostics.stale_replies.saturating_add(1);
                continue;
            }
            match outcome {
                ReadOutcome::Ready => slot.request = Some(request),
                ReadOutcome::StaleRevision => {
                    self.diagnostics.stale_replies =
                        self.diagnostics.stale_replies.saturating_add(1)
                }
                ReadOutcome::Malformed => {
                    self.diagnostics.malformed_replies =
                        self.diagnostics.malformed_replies.saturating_add(1)
                }
                ReadOutcome::Error(PlaybackReadError::Failed) => {
                    self.diagnostics.failed_reads = self.diagnostics.failed_reads.saturating_add(1)
                }
                ReadOutcome::Error(PlaybackReadError::MissingSource) => {
                    self.diagnostics.missing_sources =
                        self.diagnostics.missing_sources.saturating_add(1);
                }
            }
        }
    }

    /// Read at most two neighboring windows per span. The third slot lets
    /// a new position request data while an older read is still being held.
    /// A cache hit can survive discontinuities: its data already passed
    /// admission and belongs to this immutable source. Pending work cannot.
    pub(crate) fn prepare(&mut self, playback_epoch: u64, demand: Option<(u64, u64)>) {
        self.receive(playback_epoch);

        let Some((first, last)) = demand else {
            return;
        };
        let window_size = PLAYBACK_WINDOW_FRAMES as u64;
        let first_window = first / window_size * window_size;
        let next_window = first_window
            .checked_add(window_size)
            .filter(|&start| start <= last);
        for slot in &mut self.slots {
            if slot.pcm.is_some()
                && slot.request.is_some_and(|request| {
                    request.start_frame != first_window && Some(request.start_frame) != next_window
                })
            {
                slot.request = None;
            }
        }

        if self.requests.is_abandoned() {
            return;
        }
        self.request_window(playback_epoch, first_window);
        if let Some(next) = next_window {
            self.request_window(playback_epoch, next);
        }
    }

    fn request_window(&mut self, playback_epoch: u64, start_frame: u64) {
        if self.slots.iter().any(|slot| {
            slot.request.is_some_and(|request| {
                request.start_frame == start_frame
                    && (slot.pcm.is_some() || request.playback_epoch == playback_epoch)
            })
        }) {
            return;
        }
        let Some((index, slot)) = self
            .slots
            .iter_mut()
            .enumerate()
            .find(|(_, slot)| slot.request.is_none())
        else {
            return;
        };
        let Some(pcm) = slot.pcm.take() else {
            return;
        };

        let request = PlaybackWindowRequest {
            reader_id: self.reader_id,
            slot: index,
            serial: self.serial,
            playback_epoch,
            source_revision: self.revision,
            start_frame,
            frames: (self.length - start_frame).min(PLAYBACK_WINDOW_FRAMES as u64) as usize,
        };
        let lease = ReadLease { request, pcm };
        if let Err(PushError::Full(lease)) = self.requests.push(lease) {
            slot.pcm = Some(lease.pcm);
            return;
        }
        self.serial = self.serial.wrapping_add(1);
        slot.request = Some(request);
    }

    pub(crate) fn sample(&self, frame: u64) -> Option<[f32; 2]> {
        self.slots.iter().find_map(|slot| {
            let pcm = slot.pcm.as_ref()?;
            let request = slot.request?;
            request
                .contains(frame)
                .then(|| pcm[(frame - request.start_frame) as usize])
        })
    }

    pub(crate) fn count_gap(&mut self, missing: bool) {
        if missing && !self.in_gap {
            self.diagnostics.underruns = self.diagnostics.underruns.saturating_add(1);
        }
        self.in_gap = missing;
    }

    pub(crate) fn publish(&mut self) {
        self.diagnostics.outstanding_reads =
            self.slots.iter().filter(|slot| slot.pcm.is_none()).count();
        self.diagnostics.retained_windows = self
            .slots
            .iter()
            .filter(|slot| slot.pcm.is_some() && slot.request.is_some())
            .count();
        self.publisher.write(self.diagnostics);
    }
}
