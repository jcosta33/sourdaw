//! Crumbs voice triggering, stealing, and resampling budget.

use super::super::allocator::StealPriority;
use super::super::types::{CrumbsMode, LoopMode, MAX_STACK_VOICES};
use super::super::voice::{resampling_work_units_for_pitch, CrumbsVoice, VoiceTriggerParams};
use super::{CrumbsEngine, MAX_RESAMPLING_WORK_UNITS};

impl CrumbsEngine {
    // ── Note On / Off ──────────────────────────────────────────────────

    /// Build the trigger parameters this note maps to under the active mode.
    ///
    /// `None` means the note maps to nothing in this mode — an unassigned or
    /// out-of-range pad, or a note with no slice marker behind it — and the
    /// caller must not fall back to a default voice. Playing the active sample
    /// chromatically in that case is what made Drum and Slice aliases of Quick.
    fn mode_trigger_params(&self, note: u8, velocity: u8) -> Option<VoiceTriggerParams> {
        match self.mode {
            CrumbsMode::Drum => self.drum.trigger_params(note, velocity),
            CrumbsMode::Slice => self.slice.trigger_params(note, velocity),
            // Warp and Record have no mapping of their own: Warp's stretching
            // happens downstream of the note, and Record's notes audition the
            // take. Both play the selected sample chromatically, which is
            // exactly Quick.
            CrumbsMode::Quick | CrumbsMode::Warp | CrumbsMode::Record => {
                // Nothing selected means there is no sample for Quick to map
                // the keyboard onto. `select_sample` holds `quick.sample_id`
                // equal to this id, so this only gates.
                self.active_sample_id?;
                Some(self.quick.trigger_params(note, velocity))
            }
        }
    }

    /// MPC choke: a pad that names a choke group silences everything already
    /// sounding in that group. Group 0 means "no group" and cuts nothing.
    ///
    /// Only the de-click fade is started — the allocator slot is freed by
    /// `process_block` once the voice goes inactive. Releasing it here would
    /// let `allocate` hand the same slot straight back and overwrite a voice
    /// mid-fade, which is an audible click rather than a choke.
    fn choke_voices_in_group(&mut self, choke_group: u8) {
        if choke_group == 0 {
            return;
        }
        for voice in &mut self.voices {
            if voice.active && voice.choke_group == choke_group {
                voice.begin_steal_fade();
            }
        }
    }

    pub(super) fn note_on(&mut self, note: u8, velocity: u8) {
        self.trigger_note(note, velocity, None, 0, None);
    }

    pub(super) fn note_on_channel(&mut self, note: u8, velocity: u8, channel: u8) {
        self.trigger_note(note, velocity, None, channel, None);
    }

    pub(super) fn note_on_voice(&mut self, note: u8, velocity: u8, channel: u8, voice_id: u32) {
        self.trigger_note(note, velocity, None, channel, Some(voice_id));
    }

    pub(super) fn trigger_note(
        &mut self,
        note: u8,
        velocity: u8,
        pad_audition_id: Option<u32>,
        channel: u8,
        voice_id: Option<u32>,
    ) {
        let mut params = match self.mode_trigger_params(note, velocity) {
            Some(params) => params,
            None => return,
        };

        // Check the sample this note actually maps to exists. In Drum mode
        // that is the pad's sample, not the engine's selection.
        let source_sample_rate = self
            .sample_pool
            .get(params.sample_id)
            .map(|sample| sample.meta.sample_rate as f32)
            .unwrap_or(0.0);
        if source_sample_rate <= 0.0 {
            return;
        }
        // The voice needs the PCM's decoded rate to play it at its authored
        // pitch; the admission estimate needs the same ratio so the work
        // budget prices the kernel the voice will actually run.
        params.source_sample_rate = source_sample_rate;
        let rate_ratio = f64::from(source_sample_rate) / f64::from(self.sample_rate);

        let count = self.stack_count.max(1);
        let mut requested_work = 0_usize;
        for stack_idx in 0..count {
            let detune_cents = if count > 1 {
                let t = stack_idx as f32 / (count - 1) as f32;
                self.detune_spread * (t - 0.5)
            } else {
                0.0
            };
            requested_work = requested_work.saturating_add(resampling_work_units_for_pitch(
                params.note,
                params.root_note,
                self.tune_cents + detune_cents,
                rate_ratio,
                params.effective_loop_mode() == LoopMode::Forward
                    && params.loop_crossfade > 0
                    && params.loop_start > params.start_frame
                    && (params.loop_end == 0 || params.loop_end > params.loop_start),
            ));
        }
        if self.resampling_work_units().saturating_add(requested_work) > MAX_RESAMPLING_WORK_UNITS {
            return;
        }

        // Reserve the whole stack before choking or triggering anything. Free
        // slots are claimed in the allocator; steal targets remain live but
        // are excluded from later reservations. If the complete stack cannot
        // land, release only the newly claimed free slots and leave every
        // sounding voice untouched.
        let mut claimed = [0_usize; MAX_STACK_VOICES as usize];
        let mut reserved_steals = [false; MAX_STACK_VOICES as usize];
        let mut claimed_len = 0_usize;
        while claimed_len < count as usize {
            let reservation = match self.allocator.allocate() {
                Some(index) => Some((index, false)),
                None => self
                    .find_steal_target(note, params.choke_group, &claimed[..claimed_len])
                    .map(|index| (index, true)),
            };
            let Some((voice_index, will_steal)) = reservation else {
                for reserved_index in 0..claimed_len {
                    if !reserved_steals[reserved_index] {
                        self.allocator.release(claimed[reserved_index]);
                    }
                }
                return;
            };
            claimed[claimed_len] = voice_index;
            reserved_steals[claimed_len] = will_steal;
            claimed_len += 1;
        }

        // Choke once per note after both the work and slot preflights. A
        // rejected note must not silence an existing choke group.
        self.choke_voices_in_group(params.choke_group);

        for stack_idx in 0..count {
            let (detune_cents, stack_pan) = if count > 1 {
                let t = stack_idx as f32 / (count - 1) as f32;
                let detune = self.detune_spread * (t - 0.5);
                let pan = self.stack_spread * (t * 2.0 - 1.0);
                (detune, pan)
            } else {
                (0.0, 0.0)
            };
            let reservation_index = stack_idx as usize;
            let voice_index = claimed[reservation_index];
            if reserved_steals[reservation_index] {
                self.move_voice_to_steal_tail(voice_index);
            }

            self.voices[voice_index].trigger_owned(&params, pad_audition_id, channel, voice_id);

            // Pitch lives on the voice, not on the engine: `trigger` derives
            // `speed` from the voice's *own* `tune_cents`, and this loop is the
            // only thing that ever writes that field. So the global Tune has to
            // be pushed down here — and unconditionally.
            //
            // Under the old `if count > 1` guard it never was: `set_param`
            // stored `CrumbsParam::Tune` in `self.tune_cents` and nothing read
            // it back, so at the shipped stack count of 1 the Tune knob was
            // inert at every setting. The same guard left a second hole —
            // `trigger` does not reset the voice's `tune_cents`, so a voice last
            // used by a stacked note carried that note's detune into its next
            // trigger at stack count 1. One unconditional write closes both.
            self.voices[voice_index].set_tune(self.tune_cents + detune_cents);

            // Pan is the engine-wide base plus the stack spread around it.
            // Unconditional, for the same reason as tune above: `trigger` does
            // not reset `pan_smoother`, so a conditional write would let a
            // voice carry the last note's position into its next trigger.
            self.voices[voice_index].set_pan(self.pan + stack_pan);
        }
    }

    pub(super) fn resampling_work_units(&self) -> usize {
        let playable = self
            .voices
            .iter()
            .filter(|voice| voice.active)
            .map(CrumbsVoice::resampling_work_units)
            .sum::<usize>();
        let tails = self
            .active_steal_tails
            .iter()
            .map(|&index| self.steal_tails[index].resampling_work_units())
            .sum::<usize>();
        playable.saturating_add(tails)
    }

    pub(super) fn note_off(&mut self, note: u8) {
        self.release_note_voices(note, None, None);
    }

    pub(super) fn note_off_channel(&mut self, note: u8, channel: u8) {
        self.release_note_voices(note, Some(channel), None);
    }

    pub(super) fn note_off_voice(&mut self, note: u8, voice_id: u32) {
        self.release_note_voices(note, None, Some(voice_id));
    }

    fn release_note_voices(&mut self, note: u8, channel: Option<u8>, voice_id: Option<u32>) {
        for (idx, voice) in self.voices.iter_mut().enumerate() {
            if voice.active
                && voice.note == note
                && voice.pad_audition_id.is_none()
                && channel.is_none_or(|target| voice.channel == target)
                && voice_id.is_none_or(|target| voice.voice_id == Some(target))
            {
                voice.release();
                // If the voice becomes inactive after release (e.g., zero release time),
                // free the slot.
                if !voice.active {
                    self.allocator.release(idx);
                }
            }
        }
    }

    pub(super) fn pad_audition_off(&mut self, audition_id: u32) {
        for voice in &mut self.voices {
            if voice.active && voice.pad_audition_id == Some(audition_id) {
                voice.release_pad_audition();
            }
        }
    }

    pub(super) fn all_notes_off(&mut self) {
        for voice in &mut self.voices {
            if voice.active {
                voice.release();
            }
        }
    }

    /// Silence everything, on the de-click fade rather than as a jump-cut.
    ///
    /// Every sounding voice moves aside into a fade slot first. Starting the
    /// fade in place and then releasing the allocator was the same
    /// release-then-reallocate defect the steal path carries a fix for: the
    /// next `allocate` handed back a slot whose voice was still fading, and
    /// `trigger` overwrote it in the same sample. One `crumbs_all_sound_off`
    /// followed by a note-on inside the 3 ms fade — an ordinary panic-then-play
    /// — cut a voice at over half its amplitude.
    pub(super) fn all_sound_off(&mut self) {
        for index in 0..self.voices.len() {
            if self.voices[index].active {
                self.move_voice_to_steal_tail(index);
            }
        }
        self.allocator.release_all();
    }

    // ── Voice Stealing ─────────────────────────────────────────────────

    /// Move the voice at `index` into a fade slot and start its de-click fade,
    /// leaving `self.voices[index]` **silent** and free for the incoming note
    /// on the same sample.
    ///
    /// Silent is part of the contract, not a side effect of the callers: only
    /// `note_on` follows this with a `trigger`, and `all_sound_off` does not
    /// follow it with anything. What comes back into `self.voices[index]` is
    /// whatever occupied the fade slot, so an occupied slot has to be silenced
    /// before the swap or `all_sound_off` would leave a half-faded voice
    /// sounding in a pool slot it has just handed back to the allocator.
    ///
    /// The tails are a pool, not a per-voice pairing: pairing tail `i` with
    /// voice `i` would truncate an unrelated fade whenever the same slot is
    /// stolen twice in quick succession while other tails sit idle.
    fn move_voice_to_steal_tail(&mut self, index: usize) {
        let (tail_index, tail_was_idle) = self.select_steal_tail_slot();
        if !tail_was_idle {
            // Reached when all 128 fades are in flight at once — the whole pool
            // displaced inside one 3 ms fade, or an `all_sound_off` on top of a
            // pool that was already fading. Cutting the quietest of them is the
            // least audible bounded loss available, and it is also what leaves
            // the struct about to be swapped back into the pool silent.
            self.steal_tails[tail_index].kill();
        }
        core::mem::swap(&mut self.voices[index], &mut self.steal_tails[tail_index]);
        self.steal_tails[tail_index].begin_steal_fade();
        if tail_was_idle {
            self.active_steal_tails.push(tail_index);
        }
    }

    /// Pick a fade slot: an idle one if there is one, otherwise the fade that
    /// has decayed furthest. The scan is bounded by the tail pool and allocates
    /// nothing.
    fn select_steal_tail_slot(&self) -> (usize, bool) {
        let mut quietest_index = 0;
        let mut quietest_fade = f32::INFINITY;
        for (index, tail) in self.steal_tails.iter().enumerate() {
            if !tail.active {
                return (index, true);
            }
            if tail.steal_fade() < quietest_fade {
                quietest_fade = tail.steal_fade();
                quietest_index = index;
            }
        }
        (quietest_index, false)
    }

    /// Render one sample of every fade still running and retire the ones that
    /// have reached silence.
    pub(super) fn render_steal_tails(&mut self, mix_l: &mut f32, mix_r: &mut f32) {
        let mut position = 0;
        while position < self.active_steal_tails.len() {
            let tail_index = self.active_steal_tails[position];
            let sample_id = self.steal_tails[tail_index].sample_id;
            let still_active = match self.sample_pool.get(sample_id) {
                Some(sample_data) => {
                    self.steal_tails[tail_index].render_sample(sample_data, mix_l, mix_r)
                }
                None => {
                    // Sample gone from under a dying note — nothing left to
                    // fade into, so drop it rather than render silence forever.
                    self.steal_tails[tail_index].active = false;
                    false
                }
            };

            if still_active {
                position += 1;
            } else {
                self.active_steal_tails.swap_remove(position);
            }
        }
    }

    /// How many fade slots are still sounding.
    ///
    /// Crumbs has no `ProcessLifecycle`; the metered voice count is the only
    /// thing it publishes about whether it is still making sound, and
    /// `process_block` adds this to the playable count so a caller gating on it
    /// cannot conclude the device fell silent while a steal fade is still
    /// audible.
    pub fn fading_steal_tail_count(&self) -> usize {
        self.active_steal_tails.len()
    }

    /// Find the best voice to steal. Zero-allocation — scans voices inline.
    ///
    /// `target_choke` is the incoming note's choke group. Passing 0 here
    /// unconditionally made `StealPriority::ChokeGroup` unreachable, so a
    /// saturated pool stole by age instead of taking the group that was about
    /// to be cut anyway.
    ///
    /// A *live* voice in that group stays on offer, and the tier takes it ahead
    /// of any unrelated note. `note_on` reserves before it chokes, and
    /// `choke_voices_in_group` then fades every active voice in the group — the
    /// one this scan just looked at included — so that voice is spent either
    /// way. Stealing it is not a second loss: `move_voice_to_steal_tail` starts
    /// the same `FADE_STOLEN_SECS` de-click one call earlier and hands the slot
    /// to the incoming note on the same sample. Refusing it does not spare it,
    /// because the scan then falls through to `Oldest` and cuts an unrelated
    /// sustaining note the choke was never going to touch — two voices gone
    /// where one was free, which is not what a drum sampler does with a hi-hat
    /// pair.
    ///
    /// `claimed` are the slots the current `note_on` has already handed to this
    /// note's stack. They are live but not yet fading, and they play exactly
    /// `target_note`, so without excluding them a stacked note-on steals itself.
    /// At most `MAX_STACK_VOICES` entries — a borrowed stack array, not storage
    /// this function owns.
    pub(super) fn find_steal_target(
        &self,
        target_note: u8,
        target_choke: u8,
        claimed: &[usize],
    ) -> Option<usize> {
        let mut best_idx: Option<usize> = None;
        let mut best_priority = StealPriority::None;
        let mut quietest_idx: Option<usize> = None;
        let mut quietest_level = f32::INFINITY;
        let mut quietest_age = 0u32;
        let mut fading_idx: Option<usize> = None;
        let mut fading_remaining = f32::INFINITY;

        for (idx, voice) in self.voices.iter().enumerate() {
            if !voice.active {
                continue;
            }
            // Skip slots this same `note_on` already gave to the stack: they
            // are sounding, and taking one back would silence a note the
            // caller asked for.
            if claimed.contains(&idx) {
                continue;
            }

            let priority = voice.steal_priority(target_note, target_choke);

            // Fading voices are on offer at the bottom tier. Displacement
            // preserves the fade — `move_voice_to_steal_tail` swaps the struct
            // whole and `begin_steal_fade` sets only the flag and the
            // decrement, never `steal_fade` — and `render_steal_tails` renders
            // the tail to silence sample by sample, so taking a fading victim
            // continues its de-click in a tail slot instead of overwriting it.
            // That is why the old blanket skip here was too broad: a dense
            // choke-group roll fades the whole group at once, and a hit inside
            // those 3 ms on a full pool found no candidate at all and dropped
            // the note. The skip's click protection survives one tier up —
            // `steal_priority` reports a fading voice as `Fading` below its
            // own note and choke tiers, so a live candidate always wins.
            //
            // Like the Oldest tier this one is decided across voices: take the
            // most-decayed fade, the closest to silence, whose tail retires
            // soonest.
            if priority == StealPriority::Fading {
                let remaining = voice.steal_fade();
                if fading_idx.is_none() || remaining < fading_remaining {
                    fading_remaining = remaining;
                    fading_idx = Some(idx);
                }
                continue;
            }

            // The bottom live tier is decided across voices, not per voice:
            // every ordinary sustaining note comes back `Oldest`, so the
            // choice among them is made here. Take the quietest, which is what
            // a sampler is expected to do once no retrigger, choke group or
            // releasing note is available — the least audible cut in the pool.
            // Age breaks a tie so a pool of identically-loud voices still
            // gives up its longest-held one rather than the lowest slot index.
            if priority == StealPriority::Oldest {
                let level = voice.audible_level();
                let age = voice.age();
                let quieter = quietest_idx.is_none()
                    || level < quietest_level
                    || (level == quietest_level && age > quietest_age);
                if quieter {
                    quietest_level = level;
                    quietest_age = age;
                    quietest_idx = Some(idx);
                }
                continue;
            }

            // Track the highest-priority (lowest enum value) candidate among the
            // tiers that identify a single voice on their own.
            if priority < best_priority {
                best_priority = priority;
                best_idx = Some(idx);
            }
        }

        best_idx.or(quietest_idx).or(fading_idx)
    }
}
