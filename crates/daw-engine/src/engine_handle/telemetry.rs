use crate::engine_events::{self, EngineEvent, StreamErrorKind, StreamSide};
use crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot;
use crate::scheduler::GraphProgressSnapshot;
use crate::scheduler::MeterSnapshot;
use crate::scheduler::TransportPositionSnapshot;
use crate::timeline::TimelineRtDiagnosticsSnapshot;
use crate::EngineHandle;
use std::sync::atomic::Ordering;
use std::sync::Arc;

impl EngineHandle {
    /// Read the latest fixed numeric MIDI diagnostics outside the audio
    /// callback.
    ///
    /// Reading is also the effect-table ledger's reconciliation point: each
    /// observation returns to [`Self::effect_registrations`] the slots whose
    /// registrations the callback refused since the last one. See
    /// [`Self::return_refused_effect_slots`] for why the diagnostics read is
    /// the seam.
    pub fn midi_rt_diagnostics_snapshot(&mut self) -> ActiveMidiRtDiagnosticsSnapshot {
        let snapshot = self.midi_rt_diagnostics.snapshot();
        self.return_refused_effect_slots(
            snapshot
                .effect_id_collisions
                .saturating_add(snapshot.unsupported_effect_additions),
        );
        snapshot
    }

    /// Read the latest fixed numeric timeline diagnostics outside the audio
    /// callback. Every counter is a timeline command the graph refused, and a
    /// refusal is the alternative to allocating inside the audio deadline.
    pub fn timeline_rt_diagnostics_snapshot(&mut self) -> TimelineRtDiagnosticsSnapshot {
        self.timeline_rt_diagnostics.snapshot()
    }

    /// Read the audio thread's latest progress echo outside the callback.
    ///
    /// This is the control-side queue ledger's release evidence: see
    /// [`GraphProgressSnapshot`] for the happens-before it guarantees and the
    /// lag it may carry. A consumer subtracts only what the snapshot proves
    /// landed, so a lagging echo over-refuses and never under-refuses.
    pub fn graph_progress_snapshot(&mut self) -> GraphProgressSnapshot {
        self.graph_progress.snapshot()
    }

    /// Read where the transport stands, outside the callback.
    ///
    /// Deliberately its own channel rather than a second reading of
    /// [`Self::graph_progress_snapshot`]: that one is the queue ledger's
    /// release evidence and its meaning is a happens-before, not a position a
    /// cursor may draw. Reading it at UI rate would tie the ledger's contract
    /// to the cursor's refresh rate.
    ///
    /// The snapshot may lag by up to one callback, which is what a cursor
    /// wants: it is the last position the engine actually rendered, never a
    /// position it predicts.
    pub fn transport_position_snapshot(&mut self) -> TransportPositionSnapshot {
        self.transport_position.snapshot()
    }

    /// Read what the engine's master output, and every timeline track's own
    /// strip, measured, outside the callback.
    ///
    /// Its own channel rather than a field on the transport snapshot, for the
    /// reason [`MeterSnapshot`] gives: a level makes none of the
    /// happens-before claims the position's fields make, and pairing it with
    /// them would say it did.
    ///
    /// Every peak is already held at the engine, so a poll at UI rate reads
    /// the loudest thing each was handed inside the hold window rather than
    /// whichever callback the poll happened to land after.
    pub fn meter_snapshot(&mut self) -> MeterSnapshot {
        self.meter.snapshot()
    }

    /// Pop up to the shorter of `left` and `right` (and the fewer frames both
    /// master PCM rings hold) non-shadowed master samples into planar buffers,
    /// returning the number of frames written to each.
    ///
    /// Consuming, not peeking, and bounded by both rings' `slots()` before
    /// either is popped so the two channels never lose frame alignment even if
    /// a caller's buffers are smaller than the backlog. Runs on the control
    /// side, never in the audio callback.
    pub fn read_master_pcm(&mut self, left: &mut [f32], right: &mut [f32]) -> usize {
        let frames = left
            .len()
            .min(right.len())
            .min(self.master_pcm_left_rx.slots())
            .min(self.master_pcm_right_rx.slots());
        if frames == 0 {
            return 0;
        }
        if self
            .master_pcm_left_rx
            .pop_entire_slice(&mut left[..frames])
            .is_err()
            || self
                .master_pcm_right_rx
                .pop_entire_slice(&mut right[..frames])
                .is_err()
        {
            return 0;
        }
        frames
    }

    /// Discard queued master PCM frames from both analysis rings with EQUAL
    /// cumulative pops on L and R, so global frame alignment never skews when
    /// the callback is preempted between its left and right half-pushes.
    /// A momentary one-channel remainder is left in place for its partner half
    /// to arrive; the bounded iteration cap keeps a stalled producer from
    /// spinning the control caller forever. Never called from the audio callback.
    pub fn clear_master_pcm(&mut self) {
        const MASTER_PCM_CLEAR_CHUNK_FRAMES: usize = 4_096;
        const MASTER_PCM_CLEAR_MAX_ITERS: usize = 64;
        let mut scratch = vec![0.0f32; MASTER_PCM_CLEAR_CHUNK_FRAMES];
        // Paired loop: cumulative L and R popped counts advance by equal frames
        // on every iteration, so stereo global frame IDs can never skew.
        for _ in 0..MASTER_PCM_CLEAR_MAX_ITERS {
            let left_slots = self.master_pcm_left_rx.slots();
            let right_slots = self.master_pcm_right_rx.slots();
            let frames = left_slots
                .min(right_slots)
                .min(MASTER_PCM_CLEAR_CHUNK_FRAMES);
            if frames > 0 {
                if self
                    .master_pcm_left_rx
                    .pop_entire_slice(&mut scratch[..frames])
                    .is_err()
                {
                    break;
                }
                if self
                    .master_pcm_right_rx
                    .pop_entire_slice(&mut scratch[..frames])
                    .is_err()
                {
                    break;
                }
                continue;
            }
            if left_slots == 0 && right_slots == 0 {
                break;
            }
        }
    }

    /// Take every engine event published since the last drain, output-side
    /// ring events, then input-side ring events, then a capture refusal if
    /// one is waiting.
    ///
    /// Consuming, not peeking: an event reported once is reported once. This
    /// runs on the control side, never in the audio callback, so allocating the
    /// `Vec` here — and draining two rings into it — is safe. Two rings
    /// because the output and input backends run their error callbacks on
    /// different threads and `EngineEvent`'s ring is SPSC (see
    /// `audio_thread::PendingCapture`).
    ///
    /// A capture refusal is not on either ring: it is read from
    /// `capture_refusal`, the slot `audio_thread::capture_side` stores into
    /// because a refusal can be discovered after the ring's own producer is
    /// already gone. The swap both clears the slot and reads it atomically,
    /// so a refusal is turned into exactly one trailing `StreamError` on the
    /// first drain after it is stored, and every later drain sees zero.
    pub fn drain_engine_events(&mut self) -> Vec<EngineEvent> {
        let mut events = engine_events::drain_engine_events(&mut self.engine_events);
        events.extend(engine_events::drain_engine_events(&mut self.capture_events));

        let refusal = self.capture_refusal.swap(0, Ordering::Relaxed);
        if let Some(kind) = StreamErrorKind::from_slot(refusal) {
            events.push(EngineEvent::StreamError {
                side: StreamSide::Input,
                kind,
            });
        }

        self.retired_capture_events.retain_mut(|(ring, refusal)| {
            // Observe completion before draining: the owner may still be
            // publishing a refusal after the backend dropped its event sink.
            let complete = ring.is_abandoned() && Arc::strong_count(refusal) == 1;
            events.extend(engine_events::drain_engine_events(ring));
            if let Some(kind) = StreamErrorKind::from_slot(refusal.swap(0, Ordering::Relaxed)) {
                events.push(EngineEvent::StreamError {
                    side: StreamSide::Input,
                    kind,
                });
            }
            !complete
        });
        events
    }
}
