//! Crumbs audio rendering and recording commit path.

use super::{CrumbsEngine, CrumbsMode, PendingRecordCommit, RecordState, MAX_VOICES};
use core::sync::atomic::Ordering;

impl CrumbsEngine {
    // ── Recording commit handoff ───────────────────────────────────────

    /// Enable the off-thread commit handoff. In handoff mode,
    /// commit_recording performs only O(1) pointer moves (no clone, no pool
    /// insertion) and the take is retrieved via take_pending_commit.
    pub fn enable_commit_handoff(&mut self) {
        self.commit_handoff = true;
    }

    /// Retrieve a committed take awaiting off-thread processing. The host
    /// slot drains this after every process call and forwards the buffers
    /// over its SPSC ring. O(1), allocation-free.
    pub fn take_pending_commit(&mut self) -> Option<PendingRecordCommit> {
        self.pending_commit.take()
    }

    /// Reinstall an emptied buffer pair returned by the command side after
    /// it cloned the take off-thread. Adopted only when the take buffers
    /// are currently checked out (capacity 0); a spare pair that arrives
    /// while buffers are installed is dropped (off-thread dealloc).
    /// O(1), allocation-free on the audio thread.
    pub fn return_record_buffers(&mut self, left: Vec<f32>, right: Vec<f32>) {
        if self.record_buffer_left.capacity() == 0 {
            self.record_buffer_left = left;
            self.record_buffer_right = right;
        }
    }

    // ── Recording ────────────────────────────────────────────────────

    /// Record input samples into the recording buffer.
    /// Called per-sample from process_block when in Record mode.
    fn record_sample(&mut self, left: f32, right: f32) {
        match self.record_state {
            RecordState::Armed => {
                // Check threshold to start recording.
                if left.abs() >= self.record_threshold || right.abs() >= self.record_threshold {
                    self.record_state = RecordState::Recording;
                    self.record_buffer_left.push(left);
                    self.record_buffer_right.push(right);
                }
            }
            RecordState::Recording => {
                if self.record_buffer_left.len() < self.record_max_samples {
                    self.record_buffer_left.push(left);
                    self.record_buffer_right.push(right);
                } else {
                    // Max length reached — auto-commit.
                    self.commit_recording();
                }
            }
            RecordState::Idle => {}
        }
    }

    /// Commit the recording buffer as a new sample in the pool.
    pub(super) fn commit_recording(&mut self) {
        if self.record_buffer_left.is_empty() {
            self.record_state = RecordState::Idle;
            return;
        }

        if self.commit_handoff {
            // Off-thread commit (ledger #568): move the filled buffers out in
            // O(1) — no clone, no pool insertion, no active-sample write on
            // the audio thread. The host slot forwards the pair over its
            // SPSC ring; the command side clones/builds the SampleData and
            // mirrors it back via AddSample/SetActiveSample, then recycles
            // the emptied buffers through return_record_buffers. Once-per-
            // take semantics and the "is_empty means nothing recorded since
            // the last commit" invariant are preserved: mem::take leaves the
            // buffers empty, exactly like the clear-after-clone below.
            let left = std::mem::take(&mut self.record_buffer_left);
            let right = std::mem::take(&mut self.record_buffer_right);
            self.pending_commit = Some(PendingRecordCommit {
                left,
                right,
                target_pad: self.record_target_pad,
            });
            self.record_state = RecordState::Idle;
            return;
        }

        // Clone, not take: the record buffers are pre-allocated once at
        // construction and must keep their capacity across takes — taking
        // them left capacity 0, so the next arm clamped record_max_samples
        // to 0 and auto-committed a 1-frame sample (audit F1).
        let left = self.record_buffer_left.clone();
        let right = self.record_buffer_right.clone();
        // Clear after cloning (keeps capacity): the is_empty() guard above
        // must mean "nothing recorded since the last commit". Without this,
        // a double StopRecording — or an auto-commit at capacity followed
        // by a user Stop — re-committed the same take as a duplicate pool
        // entry and re-hijacked active_sample_id.
        self.record_buffer_left.clear();
        self.record_buffer_right.clear();

        // RT-ALLOC (audit F4): this clone+insert path allocates and memcpies
        // len frames × 2 channels on the calling thread. It remains the
        // fallback for engines without a commit handoff (unit tests and
        // non-wired hosts); production crumbs instances run with
        // enable_commit_handoff, which never reaches this code.
        let sample_data =
            super::super::sample::SampleData::from_stereo(left, right, self.sample_rate as u32);

        let sample_id = self.sample_pool.add(std::sync::Arc::new(sample_data));
        self.drum
            .set_pad_sample(self.record_target_pad as usize, sample_id);
        self.select_sample_preserving_drum_default(sample_id);
        self.record_state = RecordState::Idle;
    }

    /// Get the current recording state.
    pub fn record_state(&self) -> RecordState {
        self.record_state
    }

    // ── Audio Processing ───────────────────────────────────────────────

    /// Process a block of audio. This is the main RT entry point.
    ///
    /// `left` and `right` are output buffers that will be filled with
    /// mixed audio from all active voices. Buffers are NOT zeroed first —
    /// the caller must zero them if needed, or this method will add to them.
    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32]) {
        let block_size = left.len().min(right.len());
        let mut peak_l: f32 = 0.0;
        let mut peak_r: f32 = 0.0;
        let mut voice_count: u16 = 0;

        for sample_idx in 0..block_size {
            let master = self.master_gain.tick();
            let mut mix_l: f32 = 0.0;
            let mut mix_r: f32 = 0.0;

            for voice_idx in 0..MAX_VOICES {
                if !self.voices[voice_idx].active {
                    continue;
                }

                // Get sample data for this voice
                let sample_id = self.voices[voice_idx].sample_id;
                if let Some(sample_data) = self.sample_pool.get(sample_id) {
                    let still_active =
                        self.voices[voice_idx].render_sample(sample_data, &mut mix_l, &mut mix_r);

                    if !still_active {
                        self.allocator.release(voice_idx);
                    }
                } else {
                    // Sample not found — kill voice.
                    self.voices[voice_idx].active = false;
                    self.allocator.release(voice_idx);
                }
            }

            // Stolen voices are no longer in the playable pool, so the loop
            // above cannot reach them. They are still sounding until their fade
            // runs out, and a fade that is not rendered is a jump-cut.
            self.render_steal_tails(&mut mix_l, &mut mix_r);

            let out_l = mix_l * master;
            let out_r = mix_r * master;

            peak_l = peak_l.max(out_l.abs());
            peak_r = peak_r.max(out_r.abs());

            left[sample_idx] += out_l;
            right[sample_idx] += out_r;
        }

        // Count active voices (after processing, some may have finished).
        for voice in &self.voices {
            if voice.active {
                voice_count = voice_count.saturating_add(1);
            }
        }
        // A stolen voice fading out in a tail slot is still audible output.
        // Counting only the playable pool would report silence to a caller that
        // gates on this while the fade is still running. The sum can exceed
        // `MAX_VOICES` — an `all_sound_off` moves the whole pool into fades and
        // the notes that follow refill it — so the atomic is a `u16` and the
        // full 0..=256 range is reported rather than clamped.
        for _ in &self.active_steal_tails {
            voice_count = voice_count.saturating_add(1);
        }

        // Track playback position from the youngest active voice.
        let mut youngest_age = u32::MAX;
        let mut youngest_pos: u64 = 0;
        for voice in &self.voices {
            if voice.active && voice.age() < youngest_age {
                youngest_age = voice.age();
                youngest_pos = voice.position_frames();
            }
        }
        self.metering
            .playback_position
            .store(youngest_pos, Ordering::Relaxed);

        // Write metering to atomics (Relaxed is fine for metering).
        self.metering
            .peak_left
            .store(peak_l.to_bits(), Ordering::Relaxed);
        self.metering
            .peak_right
            .store(peak_r.to_bits(), Ordering::Relaxed);
        self.metering
            .active_voice_count
            .store(voice_count, Ordering::Relaxed);
        self.metering
            .dropped_sample_writes
            .store(self.sample_pool.dropped_write_count(), Ordering::Relaxed);
    }

    /// Feed input audio for recording (called from audio thread).
    /// Only captures when in Record mode and armed/recording.
    pub fn process_record_input(&mut self, input_left: &[f32], input_right: &[f32]) {
        if self.mode != CrumbsMode::Record {
            return;
        }
        let len = input_left.len().min(input_right.len());
        for i in 0..len {
            self.record_sample(input_left[i], input_right[i]);
        }
    }

    /// Read the playback position of the most recently triggered voice (frames).
    pub fn read_playback_position(&self) -> u64 {
        self.metering.playback_position.load(Ordering::Relaxed)
    }
}
