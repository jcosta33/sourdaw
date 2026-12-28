//! Crumbs command dispatch and parameter mapping.

use super::super::filter::normalized_resonance_from_q;
use super::super::types::{
    CrumbsCommand, CrumbsParam, FilterType, LoopMode, PlaybackMode, RecordState,
    LOOP_CROSSFADE_MAX, MAX_STACK_VOICES,
};
use super::CrumbsEngine;

impl CrumbsEngine {
    // ── Command Processing ─────────────────────────────────────────────

    /// Process a single command. Called from the audio thread after
    /// draining the command queue.
    pub fn handle_command(&mut self, command: CrumbsCommand) {
        match command {
            CrumbsCommand::NoteOn { note, velocity } => {
                self.note_on(note, velocity);
            }
            CrumbsCommand::NoteOff { note } => {
                self.note_off(note);
            }
            CrumbsCommand::PadAuditionOn {
                note,
                velocity,
                audition_id,
            } => {
                self.trigger_note(note, velocity, Some(audition_id));
            }
            CrumbsCommand::PadAuditionOff { audition_id } => {
                self.pad_audition_off(audition_id);
            }
            CrumbsCommand::SetMode(mode) => {
                self.mode = mode;
            }
            CrumbsCommand::SetParam { param, value } => {
                self.set_param(param, value);
            }
            CrumbsCommand::AddSample { id, data } => {
                self.set_sample(id, data);
            }
            CrumbsCommand::SetActiveSample(sample_id) => {
                self.select_sample(sample_id);
            }
            CrumbsCommand::AssignRecordedSample {
                pad_index,
                sample_id,
            } => {
                self.drum.set_pad_sample(pad_index as usize, sample_id);
                self.select_sample_preserving_drum_default(sample_id);
            }
            CrumbsCommand::AllNotesOff => {
                self.all_notes_off();
            }
            CrumbsCommand::AllSoundOff => {
                self.all_sound_off();
            }
            CrumbsCommand::ArmRecording {
                threshold,
                target_pad,
                max_duration_secs,
            } => {
                // Handoff mode: after a commit the take buffers are checked
                // out (capacity 0) until the command side returns them.
                // Never allocate replacements on the audio thread — refuse
                // to arm instead; the next arm succeeds once the emptied
                // pair has been recycled.
                if self.commit_handoff && self.record_buffer_left.capacity() == 0 {
                    return;
                }
                self.record_threshold = threshold.clamp(0.0, 1.0);
                self.record_target_pad = target_pad;
                let requested = if max_duration_secs > 0.0 {
                    (max_duration_secs * self.sample_rate) as usize
                } else {
                    (60.0 * self.sample_rate) as usize
                };
                // Clamp to pre-allocated capacity — never allocate on RT thread.
                self.record_max_samples = requested.min(self.record_buffer_left.capacity());
                // Reset length without freeing or reallocating.
                self.record_buffer_left.clear();
                self.record_buffer_right.clear();
                self.record_state = RecordState::Armed;
            }
            CrumbsCommand::StopRecording => {
                self.commit_recording();
            }
        }
    }

    // ── Parameter Setting ──────────────────────────────────────────────

    /// Apply an engine-wide parameter.
    ///
    /// The envelope, filter and loop settings are the *shared* voice settings:
    /// they belong to Quick and to Slice, which are the two modes where one set
    /// of values governs every note. Drum is absent on purpose — a pad carries
    /// its own envelope and filter, and having a global control silently
    /// overwrite 128 pads is not a sampler anyone would ship.
    pub(super) fn set_param(&mut self, param: CrumbsParam, value: f32) {
        match param {
            CrumbsParam::MasterGain => self.master_gain.set(value),
            CrumbsParam::Attack => {
                let attack = value.max(0.0);
                self.quick.attack = attack;
                self.slice.attack = attack;
            }
            CrumbsParam::Hold => {
                let hold = value.max(0.0);
                self.quick.hold = hold;
                self.slice.hold = hold;
            }
            CrumbsParam::Decay => {
                let decay = value.max(0.0);
                self.quick.decay = decay;
                self.slice.decay = decay;
            }
            CrumbsParam::Sustain => {
                let sustain = value.clamp(0.0, 1.0);
                self.quick.sustain = sustain;
                self.slice.sustain = sustain;
            }
            CrumbsParam::Release => {
                let release = value.max(0.0);
                self.quick.release = release;
                self.slice.release = release;
            }
            CrumbsParam::FilterCutoff => {
                let cutoff = value.clamp(20.0, 20000.0);
                self.quick.filter_cutoff = cutoff;
                self.slice.filter_cutoff = cutoff;
            }
            CrumbsParam::FilterResonance => {
                // Arrives in Q, the unit every surface that writes it carries —
                // the `Reso` knob (0.5–20, shipping at 1), `CrumbsDescriptor`'s
                // automation lane, and Toaster's identical pad field. The mode
                // structs hold the SVF's normalised 0–1 instead, so the two have
                // to be converted between; this used to `clamp(0.0, 1.0)` a Q
                // reading, which pinned every knob position from the default
                // upward — 19 of its 19.5 units — onto identical coefficients and
                // left the shipped default self-oscillating at Q 20.
                let resonance = normalized_resonance_from_q(value);
                self.quick.filter_resonance = resonance;
                self.slice.filter_resonance = resonance;
            }
            CrumbsParam::FilterType => {
                let filter_type = match value as u8 {
                    0 => FilterType::Lowpass,
                    1 => FilterType::Highpass,
                    2 => FilterType::Bandpass,
                    3 => FilterType::Notch,
                    _ => FilterType::Lowpass,
                };
                self.quick.filter_type = filter_type;
                self.slice.filter_type = filter_type;
            }
            CrumbsParam::LoopMode => {
                let loop_mode = match value as u8 {
                    0 => LoopMode::Off,
                    1 => LoopMode::Forward,
                    2 => LoopMode::PingPong,
                    3 => LoopMode::Reverse,
                    _ => LoopMode::Off,
                };
                self.quick.loop_mode = loop_mode;
                self.slice.loop_mode = loop_mode;
            }
            // Loop bounds are Quick-only: a slice's bounds come from its own
            // markers, and a global override would collapse every slice onto
            // the same region.
            CrumbsParam::LoopStart => self.quick.loop_start = value as u32,
            CrumbsParam::LoopEnd => self.quick.loop_end = value as u32,
            CrumbsParam::LoopCrossfade => {
                // Bounded: the seam fade doubles a voice's interpolation cost
                // inside its window, and the admission budget prices that as a
                // constant factor — an unbounded fade would also let a single
                // control value put a whole loop permanently inside its fade.
                let crossfade = (value.max(0.0) as u32).min(LOOP_CROSSFADE_MAX);
                self.quick.loop_crossfade = crossfade;
                self.slice.loop_crossfade = crossfade;
            }
            CrumbsParam::PlaybackMode => {
                let playback_mode = match value as u8 {
                    0 => PlaybackMode::OneShot,
                    1 => PlaybackMode::Sustain,
                    _ => PlaybackMode::Sustain,
                };
                self.quick.playback_mode = playback_mode;
                self.slice.playback_mode = playback_mode;
            }
            // Slice mode has no root note — a slice plays at the pitch it was
            // recorded at, whichever key it is mapped to.
            CrumbsParam::RootNote => self.quick.root_note = (value as u8).min(127),
            // The wire value is **semitones**, which is what the Crumbs knob
            // shows ("st", ±24) and the unit Toaster's `tune` already carries
            // through this same parameter pipeline. ±24 st is exactly the
            // ±2400 cents this arm has always bounded; only the conversion is
            // new. Stored in cents because that is what `CrumbsVoice::set_tune`
            // takes and what the field is named for.
            //
            // **This changes what an existing automation lane sounds like.**
            // `tune` has been `automatable: true` since the descriptor was
            // written, so a Tune lane could always be drawn, saved and
            // reloaded — and until this commit it was inaudible in every
            // configuration, because nothing read the field it fed. Any such
            // lane starts sounding now, which is the first time its author
            // hears what they drew. A lane authored against the old ±100
            // "cents" declaration is additionally re-bounded: points past ±24
            // flatten onto the two-octave limit instead of the ±100 the
            // descriptor used to permit. ADR 0016 ruling 3 governs — there are
            // no users, correctness wins outright, and no version-gated branch
            // preserves the silent reading — but the change is real and is
            // stated here rather than discovered.
            CrumbsParam::Tune => {
                if value.is_finite() {
                    self.tune_cents = value.clamp(-24.0, 24.0) * 100.0;
                }
            }
            CrumbsParam::Pan => {
                // The base pan for new voices; a stack spreads around it and
                // `set_pan` clamps the sum into -1..1. Sounding voices keep
                // their position until they end, matching how tune behaves.
                self.pan = value.clamp(-1.0, 1.0);
            }
            CrumbsParam::StackCount => {
                self.stack_count = (value as u8).clamp(1, MAX_STACK_VOICES);
            }
            CrumbsParam::DetuneSpread => {
                self.detune_spread = value.clamp(0.0, 100.0);
            }
            CrumbsParam::StackSpread => {
                self.stack_spread = value.clamp(0.0, 1.0);
            }
        }
    }
}
