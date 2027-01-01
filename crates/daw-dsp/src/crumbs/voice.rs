/// Crumbs voice — the per-voice playback unit.
///
/// Each voice handles:
///   - Fractional-position playback with 8-point Hann-windowed sinc
///     interpolation, widening to a Kaiser-windowed bandlimited kernel when
///     pitched up (`bandlimited_stereo_sample`)
///   - Per-voice AHDSR amplitude envelope
///   - Per-voice TPT SVF filter
///   - Loop handling (Forward, PingPong, Reverse) with linear seam crossfade
///   - One-pole parameter smoothing on gain and pan
///   - Linear fade-out on voice steal (1–5ms)
use super::allocator::StealPriority;
use super::envelope::{AhdsrEnvelope, EnvelopeState};
use super::filter::TptSvf;
use super::sample::SampleData;
use super::smooth::ParamSmoother;
use super::types::{
    FilterType, LoopMode, PlaybackMode, SampleId, FADE_STOLEN_SECS, LOOP_CROSSFADE_DEFAULT,
};

// ── Constants ──────────────────────────────────────────────────────────

const MIN_PLAYBACK_SPEED: f64 = 1.0 / 16.0;
const MAX_PLAYBACK_SPEED: f64 = 16.0;
const UNITY_RESAMPLING_WORK_UNITS: usize = 8;
/// Narrowest odd tap count, and the kernel every voice inside an octave up
/// runs. Also the unit `bandlimited_work_units` charges growth against.
const MIN_BANDLIMITED_TAPS: usize = 49;
/// Widest kernel radius, in source frames, the audio thread may run. Past this
/// the per-sample loop would break the work budget, which is also why the
/// supported pitch range caps at `MAX_PLAYBACK_SPEED`.
const MAX_BANDLIMITED_RADIUS: usize = 80;
/// Tap count of that widest kernel, and so the length of the per-voice window
/// table. Derived rather than written down: the render path indexes the table
/// by tap, so a table shorter than the kernel is an out-of-bounds read on the
/// audio thread. `bandlimited_tap_count` clamps to the same radius, and
/// `bandlimited_stereo_sample` takes the table as a fixed-size array, so the
/// two agree by construction rather than by two literals matching.
const MAX_BANDLIMITED_TAPS: usize = MAX_BANDLIMITED_RADIUS * 2 + 1;

// ── Crumbs Voice ──────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct CrumbsVoice {
    // Voice state
    pub active: bool,
    pub note: u8,
    /// MIDI channel of the note that triggered this voice; channel-scoped
    /// releases leave same-pitch voices on other channels sounding.
    pub channel: u8,
    /// Source-owned voice identity for releases that must survive same-channel
    /// overlaps between distinct sources.
    pub voice_id: Option<u32>,
    pub(super) pad_audition_id: Option<u32>,
    pub velocity: f32,
    pub age: u32,

    // Sample reference
    pub sample_id: SampleId,
    pub root_note: u8,
    pub tune_cents: f32,
    /// The loaded PCM's own decoded rate, taken from the trigger params the
    /// engine fills from the sample pool. Browser preparation decodes at a
    /// fixed 44.1 kHz and native loading preserves the file's rate, so this is
    /// routinely different from the engine's output rate — and a speed computed
    /// from pitch alone plays such a sample sharp and fast by the whole ratio
    /// (issue #3716).
    source_sample_rate: f32,

    // Playback position (f64 for sub-sample precision)
    position: f64,
    speed: f64,
    direction: f64,
    anti_alias_cutoff: f32,
    anti_alias_step_sin: f32,
    anti_alias_step_cos: f32,
    anti_alias_taps: usize,
    /// Kaiser window weights for the anti-alias kernel, one per tap. A fixed
    /// array rather than the recursive phase rotation it replaced: the window
    /// depends only on the tap index, so a rotation recomputed it per sample
    /// for no reason, and a table admits any window shape however expensive to
    /// evaluate. Refilled by `set_playback_speed`; `anti_alias_window_key` is
    /// the fill's key, so retriggering at an unchanged pitch skips the
    /// transcendental refill.
    anti_alias_window: [f32; MAX_BANDLIMITED_TAPS],
    anti_alias_window_key: (u16, u16),

    // Playback configuration
    playback_mode: PlaybackMode,
    loop_mode: LoopMode,
    region_start: u32,
    loop_start: u32,
    loop_end: u32,
    loop_crossfade: u32,
    has_looped: bool,

    // DSP components
    amp_envelope: AhdsrEnvelope,
    // Independent L/R filter instances — coefficients are kept in sync via
    // `set_params`, but state (ic1eq/ic2eq) must NOT be shared across channels
    // or stereo content cross-talks through the filter memory.
    filter_l: TptSvf,
    filter_r: TptSvf,
    filter_type: FilterType,
    filter_enabled: bool,

    // Parameter smoothers
    gain_smoother: ParamSmoother,
    pan_smoother: ParamSmoother,

    // Voice stealing fade
    steal_fade: f32,
    steal_fade_decrement: f32,
    stealing: bool,

    // Energy tracking for voice stealing priority
    energy: f32,
    energy_coeff: f32,

    // Choke group membership
    pub choke_group: u8,

    sample_rate: f32,
}

impl CrumbsVoice {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            active: false,
            note: 0,
            channel: 0,
            voice_id: None,
            pad_audition_id: None,
            velocity: 1.0,
            age: 0,
            sample_id: 0,
            root_note: 60,
            tune_cents: 0.0,
            source_sample_rate: 0.0,
            position: 0.0,
            speed: 1.0,
            direction: 1.0,
            anti_alias_cutoff: 1.0,
            anti_alias_step_sin: 0.0,
            anti_alias_step_cos: -1.0,
            anti_alias_taps: MIN_BANDLIMITED_TAPS,
            anti_alias_window: [0.0; MAX_BANDLIMITED_TAPS],
            anti_alias_window_key: (0, 0),
            playback_mode: PlaybackMode::Sustain,
            loop_mode: LoopMode::Off,
            region_start: 0,
            loop_start: 0,
            loop_end: 0,
            loop_crossfade: LOOP_CROSSFADE_DEFAULT,
            has_looped: false,
            amp_envelope: AhdsrEnvelope::new(sample_rate),
            filter_l: TptSvf::new(sample_rate),
            filter_r: TptSvf::new(sample_rate),
            filter_type: FilterType::Lowpass,
            filter_enabled: false,
            gain_smoother: ParamSmoother::with_value(sample_rate, 0.01, 1.0),
            pan_smoother: ParamSmoother::with_value(sample_rate, 0.01, 0.0),
            steal_fade: 1.0,
            steal_fade_decrement: 0.0,
            stealing: false,
            energy: 0.0,
            energy_coeff: (-1.0 / (sample_rate * 0.01)).exp(),
            choke_group: 0,
            sample_rate,
        }
    }

    // ── Trigger / Release ──────────────────────────────────────────────

    pub fn trigger(&mut self, params: &VoiceTriggerParams) {
        self.trigger_owned(params, None, 0, None);
    }

    pub(super) fn trigger_owned(
        &mut self,
        params: &VoiceTriggerParams,
        pad_audition_id: Option<u32>,
        channel: u8,
        voice_id: Option<u32>,
    ) {
        self.active = true;
        self.note = params.note;
        self.channel = channel;
        self.voice_id = voice_id;
        self.pad_audition_id = pad_audition_id;
        self.velocity = params.velocity as f32 / 127.0;
        self.age = 0;
        self.sample_id = params.sample_id;
        self.root_note = params.root_note;
        self.source_sample_rate = params.source_sample_rate;
        self.choke_group = params.choke_group;
        self.playback_mode = params.playback_mode;
        self.loop_mode = params.effective_loop_mode();
        self.region_start = params.start_frame;
        self.loop_start = params.loop_start;
        self.loop_end = params.loop_end;
        self.loop_crossfade = params.loop_crossfade;
        self.has_looped = self.loop_mode == LoopMode::Reverse;

        // Calculate playback speed from pitch difference
        let semitone_diff =
            (params.note as f32 - params.root_note as f32) + self.tune_cents / 100.0;
        self.set_playback_speed(semitone_diff);

        self.direction = if self.loop_mode == LoopMode::Reverse {
            -1.0
        } else {
            1.0
        };
        self.position = if self.direction < 0.0 {
            // Reverse: start at loop end (or end of sample region).
            if params.loop_end > 0 {
                (params.loop_end - 1) as f64
            } else {
                params.start_frame as f64
            }
        } else {
            params.start_frame as f64
        };

        // Reset DSP state
        self.amp_envelope.note_on();
        self.filter_l.reset();
        self.filter_r.reset();
        self.steal_fade = 1.0;
        self.stealing = false;
        self.energy = 0.0;

        // Apply filter settings
        self.filter_l
            .set_params(params.filter_cutoff, params.filter_resonance);
        self.filter_r
            .set_params(params.filter_cutoff, params.filter_resonance);
        self.filter_type = params.filter_type;
        self.filter_enabled = params.filter_cutoff < 19999.0 || params.filter_resonance > 0.01;

        // Set envelope
        self.amp_envelope.set_attack(params.attack);
        self.amp_envelope.set_hold(params.hold);
        self.amp_envelope.set_decay(params.decay);
        self.amp_envelope.set_sustain(params.sustain);
        self.amp_envelope.set_release(params.release);
    }

    pub fn release(&mut self) {
        if self.playback_mode == PlaybackMode::OneShot {
            // One-shots ignore note-off — they play to completion.
            return;
        }
        self.amp_envelope.note_off();
    }

    pub(super) fn release_pad_audition(&mut self) {
        if self.playback_mode == PlaybackMode::OneShot {
            self.begin_steal_fade();
        } else {
            self.release();
        }
    }

    /// Begin a linear fade-out for voice stealing.
    pub fn begin_steal_fade(&mut self) {
        self.stealing = true;
        let fade_samples = (FADE_STOLEN_SECS * self.sample_rate).max(1.0);
        self.steal_fade_decrement = 1.0 / fade_samples;
    }

    /// Remaining gain multiplier of the de-click fade: 1.0 before it starts and
    /// falling linearly to zero once `begin_steal_fade` has been called.
    pub fn steal_fade(&self) -> f32 {
        self.steal_fade
    }

    /// Silence the voice at once and reset its fade state.
    ///
    /// This is the one path that does cut a waveform, so it exists only where
    /// there is nothing left to fade into: a fade slot that has to be recycled
    /// because every one of them is still sounding.
    ///
    /// It is *not* what silences a stolen voice. The engine swaps the recycled
    /// struct back into the playable pool, and on the `note_on` path `trigger`
    /// would overwrite `active`, `stealing` and `steal_fade` anyway. What this
    /// call is load-bearing for is the path that does not retrigger:
    /// `all_sound_off` swaps every sounding voice out and then hands its slot
    /// back to the allocator, so a recycled tail that arrived still active
    /// would sit in a free slot, sounding, waiting for the next note to
    /// overwrite it mid-fade.
    pub fn kill(&mut self) {
        self.active = false;
        self.stealing = false;
        self.steal_fade = 1.0;
    }

    // ── Per-Sample Rendering ───────────────────────────────────────────

    /// Render one sample of audio into left/right output.
    /// Returns true if the voice is still active after this sample.
    pub fn render_sample(
        &mut self,
        sample_data: &SampleData,
        out_left: &mut f32,
        out_right: &mut f32,
    ) -> bool {
        if !self.active {
            return false;
        }

        self.age += 1;

        // Advance envelope
        let env_level = self.amp_envelope.tick();

        // Handle steal fade
        let steal_gain = if self.stealing {
            self.steal_fade -= self.steal_fade_decrement;
            if self.steal_fade <= 0.0 {
                self.steal_fade = 0.0;
                self.active = false;
                return false;
            }
            self.steal_fade
        } else {
            1.0
        };

        // Check if envelope finished
        if !self.amp_envelope.is_active() && !self.stealing {
            self.active = false;
            return false;
        }

        // Pitch-up needs a narrower interpolation kernel so source content
        // above the destination Nyquist limit cannot fold into the output.
        let frame = self.position as usize;
        let frac = (self.position - frame as f64) as f32;

        let (left, right) = self.interpolate_stereo(sample_data, frame, frac);
        let (left, right) = self.apply_loop_crossfade(sample_data, frame, frac, left, right);

        // Apply filter — independent state per channel so L/R don't cross-talk
        // through filter memory. Coefficients are identical (kept in sync by
        // `set_filter_params`), so this is ~2x filter cost but correct stereo.
        let (filtered_left, filtered_right) = if self.filter_enabled {
            let fl = self.filter_l.process_mono(left, self.filter_type);
            let fr = if sample_data.is_stereo() {
                self.filter_r.process_mono(right, self.filter_type)
            } else {
                fl
            };
            (fl, fr)
        } else {
            (left, right)
        };

        // Calculate gains
        let gain = self.gain_smoother.tick();
        let pan = self.pan_smoother.tick();
        // Equal-power panning: map pan ∈ [-1,1] to angle ∈ [0, π/2]
        let theta = (pan + 1.0) * 0.5 * std::f32::consts::FRAC_PI_2;
        let pan_left = theta.cos();
        let pan_right = theta.sin();

        let final_gain = self.velocity * env_level * steal_gain * gain;

        *out_left += filtered_left * final_gain * pan_left;
        *out_right += filtered_right * final_gain * pan_right;

        // Track energy (RMS approximation via one-pole)
        let sample_energy = filtered_left * filtered_left + filtered_right * filtered_right;
        self.energy = self.energy * self.energy_coeff + sample_energy * (1.0 - self.energy_coeff);

        // Advance position
        self.advance_position(sample_data.frame_count());

        self.active
    }

    // ── Interpolated Reads ─────────────────────────────────────────────

    /// Read one interpolated stereo frame at `frame + fraction`.
    ///
    /// Pitching up needs the wider bandlimited kernel so source content above
    /// the destination Nyquist limit cannot fold into the output; at or below
    /// unity the 8-point windowed sinc is enough. Both branches live here so a
    /// second read at a different position — the loop-seam crossfade's shadow
    /// read — goes through the identical filter as the primary one.
    fn interpolate_stereo(
        &self,
        sample_data: &SampleData,
        frame: usize,
        fraction: f32,
    ) -> (f32, f32) {
        if self.speed > 1.0 {
            return bandlimited_stereo_sample(
                sample_data,
                frame,
                fraction,
                BandlimitedKernel {
                    cutoff_scale: self.anti_alias_cutoff,
                    sinc_step_sin: self.anti_alias_step_sin,
                    sinc_step_cos: self.anti_alias_step_cos,
                    tap_count: self.anti_alias_taps,
                    window: &self.anti_alias_window,
                },
                PlaybackRegion {
                    region_start: self.region_start,
                    loop_start: self.loop_start,
                    loop_end: self.loop_end,
                    loop_mode: self.loop_mode,
                    has_looped: self.has_looped,
                },
            );
        }

        let left_samples = [
            sample_data.read_left(frame.wrapping_sub(3)),
            sample_data.read_left(frame.wrapping_sub(2)),
            sample_data.read_left(frame.wrapping_sub(1)),
            sample_data.read_left(frame),
            sample_data.read_left(frame + 1),
            sample_data.read_left(frame + 2),
            sample_data.read_left(frame + 3),
            sample_data.read_left(frame + 4),
        ];
        let left = windowed_sinc(fraction, &left_samples);
        let right = if sample_data.is_stereo() {
            let right_samples = [
                sample_data.read_right(frame.wrapping_sub(3)),
                sample_data.read_right(frame.wrapping_sub(2)),
                sample_data.read_right(frame.wrapping_sub(1)),
                sample_data.read_right(frame),
                sample_data.read_right(frame + 1),
                sample_data.read_right(frame + 2),
                sample_data.read_right(frame + 3),
                sample_data.read_right(frame + 4),
            ];
            windowed_sinc(fraction, &right_samples)
        } else {
            left
        };
        (left, right)
    }

    /// Linear crossfade across a Forward loop's seam.
    ///
    /// Inside the last `span` frames before `loop_end`, blend the loop's tail
    /// against the material one loop length behind the playhead — the frames
    /// leading into `loop_start`. The shadow ends exactly on `loop_start` as
    /// the playhead reaches the seam, so the blend converges on the sample the
    /// next iteration starts with and the wrap lands on already-matched
    /// audio. (Blending against `loop_start + offset` instead — the fade's
    /// mirror rather than the loop's — ends the fade on an arbitrary interior
    /// frame and clicks even on loops that were clean.) `loop_crossfade` was
    /// stored on every voice and read by nothing (audit F14).
    ///
    /// The fade consumes pre-roll: it needs `span` frames before `loop_start`,
    /// the same material a sample editor commits into the loop when it renders
    /// a crossfaded loop destructively. The span shrinks to the pre-roll
    /// available inside the region (and to the loop length), and a loop with
    /// no pre-roll — `loop_start` at the region start — plays unfaded rather
    /// than blending against unrelated or missing audio.
    ///
    /// The shadow read reuses `interpolate_stereo`, so a pitched-up voice
    /// crossfades bandlimited content against bandlimited content rather than
    /// mixing two different resamplers.
    ///
    /// Only Forward. PingPong reverses at the seam, so its two sides are the
    /// same samples in opposite order and already continuous; Reverse wraps at
    /// `loop_start`, which this fade does not describe.
    fn apply_loop_crossfade(
        &self,
        sample_data: &SampleData,
        frame: usize,
        fraction: f32,
        left: f32,
        right: f32,
    ) -> (f32, f32) {
        let Some((crossfade_start, span, loop_length)) =
            self.seam_crossfade_window(sample_data.frame_count())
        else {
            return (left, right);
        };
        if frame < crossfade_start as usize || frame >= (crossfade_start + span) as usize {
            return (left, right);
        }

        let offset = frame as u32 - crossfade_start;
        let progress = (offset as f32 / span as f32).clamp(0.0, 1.0);
        let shadow_frame = frame - loop_length as usize;
        let (shadow_left, shadow_right) =
            self.interpolate_stereo(sample_data, shadow_frame, fraction);

        // Linear, not equal-power: the two streams are the same sustained
        // material a loop length apart, so they are highly correlated, and an
        // equal-power fade of correlated signals bulges +3 dB mid-window on
        // every pass. Linear is exact — identical streams sum to the original.
        let gain_shadow = progress;
        let gain_tail = 1.0 - progress;
        (
            left * gain_tail + shadow_left * gain_shadow,
            right * gain_tail + shadow_right * gain_shadow,
        )
    }

    /// The seam fade's `(start_frame, span, loop_length)`, or `None` when this
    /// voice cannot fade: not a Forward loop, zero crossfade, degenerate loop
    /// bounds, or no pre-roll to fade against.
    fn seam_crossfade_window(&self, sample_frames: usize) -> Option<(u32, u32, u32)> {
        if self.loop_mode != LoopMode::Forward || self.loop_crossfade == 0 {
            return None;
        }

        // The seam is wherever `advance_position` wraps, which is the end of
        // the sample when no explicit loop end was authored.
        let loop_end = if self.loop_end > 0 {
            self.loop_end
        } else {
            sample_frames as u32
        };
        if loop_end <= self.loop_start {
            return None;
        }

        let loop_length = loop_end - self.loop_start;
        let preroll = self.loop_start.saturating_sub(self.region_start);
        let span = self.loop_crossfade.min(loop_length).min(preroll);
        if span == 0 {
            return None;
        }
        Some((loop_end - span, span, loop_length))
    }

    // ── Position Advancement & Looping ─────────────────────────────────

    fn advance_position(&mut self, total_frames: usize) {
        self.position += self.speed * self.direction;

        let end = if self.loop_end > 0 {
            self.loop_end as f64
        } else {
            total_frames as f64
        };
        let start = self.loop_start as f64;

        match self.loop_mode {
            LoopMode::Off => {
                if self.position >= end || self.position < 0.0 {
                    self.active = false;
                }
            }

            LoopMode::Forward => {
                if self.position >= end {
                    self.has_looped = true;
                    let length = end - start;
                    if length <= 0.0 {
                        self.active = false;
                        return;
                    }
                    self.position = start + (self.position - start).rem_euclid(length);
                }
            }

            LoopMode::PingPong => {
                if self.position >= end || self.position <= start {
                    self.has_looped = true;
                    let length = end - start;
                    if length <= 0.0 {
                        self.active = false;
                        return;
                    }
                    let travel = if self.direction > 0.0 {
                        self.position - start
                    } else {
                        end - self.position
                    };
                    let phase = travel.rem_euclid(length * 2.0);
                    if phase <= length {
                        if self.direction > 0.0 {
                            self.position = start + phase;
                            self.direction = 1.0;
                        } else {
                            self.position = end - phase;
                            self.direction = -1.0;
                        }
                    } else if self.direction > 0.0 {
                        self.position = end - (phase - length);
                        self.direction = -1.0;
                    } else {
                        self.position = start + (phase - length);
                        self.direction = 1.0;
                    }
                }
            }

            LoopMode::Reverse => {
                if self.position < start {
                    let length = end - start;
                    if length <= 0.0 {
                        self.active = false;
                        return;
                    }
                    self.position = start + (self.position - start).rem_euclid(length);
                }
            }
        }
    }

    // ── Parameter Updates ──────────────────────────────────────────────

    pub fn set_gain(&mut self, gain: f32) {
        self.gain_smoother.set(gain);
    }

    pub fn set_pan(&mut self, pan: f32) {
        self.pan_smoother.set(pan.clamp(-1.0, 1.0));
    }

    pub fn set_filter_params(&mut self, cutoff: f32, resonance: f32) {
        self.filter_l.set_params(cutoff, resonance);
        self.filter_r.set_params(cutoff, resonance);
        self.filter_enabled = cutoff < 19999.0 || resonance > 0.01;
    }

    pub fn set_filter_type(&mut self, filter_type: FilterType) {
        self.filter_type = filter_type;
    }

    pub fn set_tune(&mut self, cents: f32) {
        if !cents.is_finite() {
            return;
        }
        self.tune_cents = cents;
        let semitone_diff = (self.note as f32 - self.root_note as f32) + self.tune_cents / 100.0;
        self.set_playback_speed(semitone_diff);
    }

    fn set_playback_speed(&mut self, semitone_diff: f32) {
        let ratio = playback_rate_ratio(self.source_sample_rate, self.sample_rate);
        let Some(speed) = bounded_playback_speed(semitone_diff, ratio) else {
            return;
        };
        self.speed = speed;
        self.anti_alias_cutoff = (1.0 / self.speed).min(1.0) as f32;
        let step = core::f32::consts::PI * self.anti_alias_cutoff;
        (self.anti_alias_step_sin, self.anti_alias_step_cos) = step.sin_cos();
        self.anti_alias_taps = bandlimited_tap_count(self.speed);
        let beta = kaiser_beta(self.anti_alias_taps, self.anti_alias_cutoff);
        let key = (self.anti_alias_taps as u16, (beta * 10.0) as u16);
        if key != self.anti_alias_window_key {
            fill_kaiser_window(&mut self.anti_alias_window, self.anti_alias_taps, beta);
            self.anti_alias_window_key = key;
        }
    }

    // ── Steal Priority ─────────────────────────────────────────────────

    /// Compute this voice's steal priority for voice allocation decisions.
    pub fn steal_priority(&self, target_note: u8, target_choke: u8) -> StealPriority {
        if !self.active {
            return StealPriority::None;
        }
        // The fade check precedes note and choke matching on purpose: a fading
        // voice would otherwise still report `SameNote` or `ChokeGroup` — its
        // top tiers — and a just-choked voice would be handed straight back to
        // the note that choked it. Displacement preserves its fade, so it is
        // stealable, only ever at this bottom tier, below every live voice.
        if self.stealing {
            return StealPriority::Fading;
        }
        if self.note == target_note {
            return StealPriority::SameNote;
        }
        if target_choke > 0 && self.choke_group == target_choke {
            return StealPriority::ChokeGroup;
        }
        if self.amp_envelope.state() == EnvelopeState::Release {
            return StealPriority::Releasing;
        }
        // Everything else is the bottom tier, which no single voice can decide:
        // `find_steal_target` compares `audible_level` across the voices that
        // land here and takes the quietest.
        StealPriority::Oldest
    }

    /// Get the current energy level (for quietest-voice stealing).
    pub fn energy(&self) -> f32 {
        self.energy
    }

    /// How loud this voice is *right now*, as a linear amplitude.
    ///
    /// The three factors that scale every sample this voice writes:
    /// note velocity, the amp envelope's current level, and the smoothed voice
    /// gain. Deliberately not `energy`, which is a one-pole of the *rendered*
    /// signal: that is content-dependent, starts at zero, and takes ~10 ms to
    /// mean anything, so a voice triggered two blocks ago reads as the quietest
    /// in the pool no matter how loud it is about to be.
    ///
    /// No square root: this is only ever compared against other voices, and
    /// ordering is preserved without one.
    pub fn audible_level(&self) -> f32 {
        self.velocity * self.amp_envelope.level() * self.gain_smoother.value()
    }

    /// Whether this voice is already running its de-click fade, from a choke or
    /// an earlier steal.
    ///
    /// The flag drives two things. In `render_sample` it is what fades the
    /// voice out — and keeps it rendering past envelope completion, so the
    /// de-click always runs to silence. In steal selection it puts the voice
    /// at `StealPriority::Fading`, the bottom tier: the fade itself needs no
    /// protection from the scan, because displacement moves it into a tail
    /// unbroken (`move_voice_to_steal_tail` swaps the struct without resetting
    /// `steal_fade`); what the bottom tier protects is the *choice* — a live
    /// candidate is always spent first, so a just-choked voice is never handed
    /// straight back to the note that choked it while anything else is on
    /// offer.
    pub fn is_stealing(&self) -> bool {
        self.stealing
    }

    /// Get the voice age in samples (for oldest-voice stealing).
    pub fn age(&self) -> u32 {
        self.age
    }

    /// Get the current fractional playback position.
    pub fn position(&self) -> f64 {
        self.position
    }

    /// Get the current playback position as integer frames.
    pub fn position_frames(&self) -> u64 {
        self.position as u64
    }

    pub(crate) fn resampling_work_units(&self) -> usize {
        let base = if self.speed > 1.0 {
            bandlimited_work_units(self.anti_alias_taps)
        } else {
            UNITY_RESAMPLING_WORK_UNITS
        };
        // The seam crossfade runs a second interpolated read inside its
        // window, doubling the voice's interpolation cost there. Charge the
        // doubled rate for the whole life of a fading voice rather than
        // tracking the window — the budget's job is to keep the worst block
        // schedulable, and the worst block is the one where every fading
        // voice sits inside its window at once.
        if self.seam_crossfade_possible() {
            base * 2
        } else {
            base
        }
    }

    /// Whether this voice's configuration can ever run the seam crossfade.
    /// Mirrors `seam_crossfade_window` without needing the sample's frame
    /// count: with no explicit `loop_end` the pre-roll bound alone decides,
    /// since the span only shrinks further once real bounds resolve.
    fn seam_crossfade_possible(&self) -> bool {
        self.loop_mode == LoopMode::Forward
            && self.loop_crossfade > 0
            && self.loop_start > self.region_start
            && (self.loop_end == 0 || self.loop_end > self.loop_start)
    }
}

/// Source frames consumed per output frame: the loaded PCM's decoded rate over
/// the engine's output rate. A degenerate pair (an unloadable rate on either
/// side) falls back to the identity rather than inventing a ratio nothing
/// measured.
fn playback_rate_ratio(source_rate: f32, output_rate: f32) -> f64 {
    if source_rate > 0.0 && output_rate > 0.0 {
        f64::from(source_rate) / f64::from(output_rate)
    } else {
        1.0
    }
}

pub(crate) fn resampling_work_units_for_pitch(
    note: u8,
    root_note: u8,
    tune_cents: f32,
    rate_ratio: f64,
    seam_crossfade: bool,
) -> usize {
    let semitone_diff = (note as f32 - root_note as f32) + tune_cents / 100.0;
    let Some(speed) = bounded_playback_speed(semitone_diff, rate_ratio) else {
        return UNITY_RESAMPLING_WORK_UNITS;
    };
    let base = if speed > 1.0 {
        bandlimited_work_units(bandlimited_tap_count(speed))
    } else {
        UNITY_RESAMPLING_WORK_UNITS
    };
    if seam_crossfade {
        base * 2
    } else {
        base
    }
}

fn bounded_playback_speed(semitone_diff: f32, rate_ratio: f64) -> Option<f64> {
    if !semitone_diff.is_finite() {
        return None;
    }
    Some(
        (2.0_f64.powf(semitone_diff as f64 / 12.0) * rate_ratio)
            .clamp(MIN_PLAYBACK_SPEED, MAX_PLAYBACK_SPEED),
    )
}

/// Kernel radius in source frames for a playback speed, as an odd tap count.
///
/// The floor carries the baseline kernel through an octave up, so ordinary
/// transposition costs no extra work units; beyond that the radius grows with
/// the ratio, and caps at `MAX_BANDLIMITED_RADIUS`.
///
/// Growth is what buys passband flatness at the wide ratios: the accuracy
/// `crumbs_render_signal`'s `+24 st` reads are measured against needs more
/// kernel than the floor supplies, and that test is the one that reddens if
/// this rule shrinks. What growth does *not* reliably buy is stop-band
/// attenuation. The tap count sets the transition budget `kaiser_beta` reads,
/// and that budget picks a window from a step function, so a longer kernel can
/// land in a wider, less-attenuating tier than a shorter one at the same
/// ratio — and measured foldback across the ratio range is not monotonic in
/// kernel length even inside one tier, because a Kaiser window's sidelobe
/// heights are beta-fixed while their positions scale as 1/N. Treat this rule
/// and `kaiser_beta` as one surface: change either, and measure delivered
/// foldback across the reachable ratio range — the floor contract is stated
/// and pinned on `kaiser_beta`.
///
/// The tap count also feeds `bandlimited_work_units`, so growth is paid for a
/// second time in polyphony.
fn bandlimited_tap_count(speed: f64) -> usize {
    let grown = 24.0 + 4.0 * (speed - 2.0);
    let radius = grown.ceil().clamp(24.0, MAX_BANDLIMITED_RADIUS as f64) as usize;
    radius * 2 + 1
}

/// Kaiser beta for the anti-alias window, from the transition budget the
/// kernel leaves: `(tap_count / 2) · cutoff`, in source samples.
///
/// A wider budget carries a sharper window. Beta 9 needs the widest, and earns
/// it with a passband flat enough that a read landing on whole source frames
/// returns them essentially unchanged — the accuracy the chromatic-octave
/// tests measure against. Beta 7 holds both that passband and a deep stop-band
/// down to budget 6.5; below that its stop-band collapses faster than beta 5's
/// (the first window sidelobe region moves with 1/N, and the growth-rule
/// radii park beta 7's worst sidelobe just 50 dB down at ratios past 8x), so
/// the wide ratios run beta 5, whose stop-band there measures a flat ≈54 dB.
///
/// The measured contract these tiers buy: foldback-to-passband stays below
/// −53 dB at every reachable playback ratio (a half-semitone sweep of the
/// reachable range, worst point r ≈ 8.7 at −54.2 dB, worst phase held; the 8x
/// point itself at −54.9). Attenuation is *not* monotonic in kernel length
/// within one beta — a Kaiser window's sidelobe heights are fixed by beta
/// while their positions scale as 1/N, so a fixed probe frequency hops
/// between lobes and nulls as taps change;
/// `longer_kernels_do_not_deepen_the_stop_band_within_a_beta_tier`
/// pins that inversion. Judge tiers by measured rejection, never by tap count.
///
/// Two things about the shape, because both mislead. It is a step function, so
/// a small change in tap count or cutoff either does nothing or moves a whole
/// tier. And the budget itself steps, because `bandlimited_tap_count` ceils
/// its radius: inside one radius step the budget *falls* as speed rises, then
/// jumps back at the next step — so the tier is not monotonic in speed and a
/// boundary is a band rather than a point. Read the boundaries off the two
/// thresholds below rather than restating them here, and pin any ratio whose
/// tier is load-bearing with a measurement that fails when the tier moves.
/// `kaiser_beta_tiers_hold_on_both_sides_of_every_documented_boundary` pins
/// those bands in ratio terms.
fn kaiser_beta(tap_count: usize, cutoff: f32) -> f32 {
    let budget = (tap_count as f64 / 2.0) * f64::from(cutoff);
    if budget >= 10.0 {
        9.0
    } else if budget >= 6.5 {
        7.0
    } else {
        5.0
    }
}

/// Fill `window[..tap_count]` with a Kaiser window of the given beta.
///
/// Runs at note-on, not per sample, so the Bessel series costs nothing in the
/// render loop. Writes a fixed-length array in place — no allocation.
fn fill_kaiser_window(window: &mut [f32; MAX_BANDLIMITED_TAPS], tap_count: usize, beta: f32) {
    let beta = f64::from(beta);
    let radius = (tap_count - 1) as f64 / 2.0;
    let denominator = bessel_i0(beta);
    for (tap, weight) in window.iter_mut().enumerate().take(tap_count) {
        let offset = (tap as f64 - radius) / radius;
        let inside = (1.0 - offset * offset).max(0.0).sqrt();
        *weight = (bessel_i0(beta * inside) / denominator) as f32;
    }
}

/// Modified Bessel function of the first kind, order zero, by power series.
/// Converges within the loop for the beta range above; the early exit keeps
/// the cost bounded at note-on.
fn bessel_i0(x: f64) -> f64 {
    let half = x / 2.0;
    let mut sum = 1.0;
    let mut term = 1.0;
    for k in 1..40 {
        term *= (half / f64::from(k)) * (half / f64::from(k));
        sum += term;
        if term < 1.0e-18 * sum {
            break;
        }
    }
    sum
}

fn bandlimited_work_units(tap_count: usize) -> usize {
    // Longer sinc kernels also raise the surrounding per-voice loop cost, so
    // growth above the baseline kernel is weighted rather than charged tap for
    // tap — enough that a pool of widest-kernel voices cannot reach a
    // deadline-breaking count.
    //
    // What `MAX_RESAMPLING_WORK_UNITS` then admits follows from this weight,
    // and it is not a flat `MAX_VOICES` at every pitch-up. That budget is the
    // baseline kernel times the pool size, and `bandlimited_tap_count`'s
    // radius floor holds the baseline through an octave up — so the whole pool
    // fits only while every voice stays inside that octave. Above it the
    // weight rises and the pool that fits shrinks with it, and the loss reaches
    // the player as note-ons that never sound rather than as anything visible.
    // Raising the ceiling to restore the full pool at wider ratios is a
    // real-time tradeoff against worst-case render cost, not a constant to
    // nudge — and widening the tap rule spends that pool without saying so.
    tap_count.saturating_add(tap_count.saturating_sub(MIN_BANDLIMITED_TAPS) / 2)
}

// ── Voice Trigger Parameters ───────────────────────────────────────────

/// All parameters needed to trigger a new voice.
#[derive(Debug, Clone)]
pub struct VoiceTriggerParams {
    pub note: u8,
    pub velocity: u8,
    pub sample_id: SampleId,
    pub root_note: u8,
    /// The decoded rate of the sample this note maps to, filled in by the
    /// engine from the sample pool. 0 (or any non-positive value) means
    /// "unknown" and plays at a 1:1 ratio rather than guessing.
    pub source_sample_rate: f32,
    pub choke_group: u8,
    pub playback_mode: PlaybackMode,
    pub loop_mode: LoopMode,
    pub loop_start: u32,
    pub loop_end: u32,
    pub loop_crossfade: u32,
    pub start_frame: u32,
    pub attack: f32,
    pub hold: f32,
    pub decay: f32,
    pub sustain: f32,
    pub release: f32,
    pub filter_cutoff: f32,
    pub filter_resonance: f32,
    pub filter_type: FilterType,
}

impl VoiceTriggerParams {
    /// Effective loop mode for playback and work-budget accounting.
    ///
    /// OneShot voices ignore note-off, so any looping mode would loop forever.
    pub(crate) fn effective_loop_mode(&self) -> LoopMode {
        match self.playback_mode {
            PlaybackMode::OneShot => LoopMode::Off,
            PlaybackMode::Sustain => self.loop_mode,
        }
    }

    /// Whether triggering with these parameters can run the Forward loop seam crossfade.
    pub(crate) fn seam_crossfade_possible(&self) -> bool {
        self.effective_loop_mode() == LoopMode::Forward
            && self.loop_crossfade > 0
            && self.loop_start > self.start_frame
            && (self.loop_end == 0 || self.loop_end > self.loop_start)
    }
}

impl Default for VoiceTriggerParams {
    fn default() -> Self {
        Self {
            note: 60,
            velocity: 127,
            sample_id: 0,
            root_note: 60,
            source_sample_rate: 0.0,
            choke_group: 0,
            playback_mode: PlaybackMode::Sustain,
            loop_mode: LoopMode::Off,
            loop_start: 0,
            loop_end: 0,
            loop_crossfade: LOOP_CROSSFADE_DEFAULT,
            start_frame: 0,
            attack: 0.001,
            hold: 0.0,
            decay: 0.0,
            sustain: 1.0,
            release: 0.01,
            filter_cutoff: 20000.0,
            filter_resonance: 0.0,
            filter_type: FilterType::Lowpass,
        }
    }
}

// ── Windowed Sinc Interpolation ────────────────────────────────────────

/// 8-point Hann-windowed Sinc interpolation for bandlimited fractional resampling.
///
/// Given eight consecutive samples (y[-3] to y[4]) and a fractional
/// position `t` between y[0] and y[1] (0.0–1.0), returns the interpolated value.
fn windowed_sinc(t: f32, samples: &[f32; 8]) -> f32 {
    let mut sum = 0.0;

    // For n from -3 to 4
    for (i, &sample) in samples.iter().enumerate() {
        let n = i as f32 - 3.0;
        let x = t - n;

        if x == 0.0 {
            sum += sample;
        } else {
            let pi_x = std::f32::consts::PI * x;
            let sinc = pi_x.sin() / pi_x;

            // Hann window over [-4, 4]
            let window = 0.5 * (1.0 + (std::f32::consts::PI * x / 4.0).cos());

            sum += sample * sinc * window;
        }
    }

    sum
}

/// Where a kernel tap reads when its index falls outside the playable region.
///
/// Taps that land in-range wrap for looping voices exactly as the playhead
/// does. A tap past the region's edge reads the odd mirror of an in-region
/// frame about that edge — `2 * x[edge] - x[mirror]` — because a half kernel
/// against dropped taps is not a smaller low-pass: renormalizing its one-sided
/// weight turns the sinc ring's alternating lobes into a forward bias, and a
/// read at the region's first frame lands a fifth of a sample past it. The odd
/// mirror is the extension that preserves the local slope, keeps the ring's
/// cancellation intact, and makes a read centred on the edge exact. When even
/// the mirror falls outside — a region shorter than the kernel — the tap
/// degenerates to the edge frame itself, which holds the DC gain at unity for
/// any region length.
enum MappedTap {
    /// An in-region frame.
    Frame(usize),
    /// Below the region: mirror `2 * region_start - index` about `region_start`.
    MirrorBelow { mirror: i64, edge: usize },
    /// Above a no-loop region: mirror about its last frame, as the tail of
    /// every one-shot read past the region does — pinned through the voice
    /// path by `one_shot_tail_resolves_past_the_region_through_the_upper_mirror`.
    MirrorAbove { mirror: i64, edge: usize },
    /// A degenerate region; the tap contributes nothing.
    Nothing,
}

/// The anti-alias kernel one bandlimited read applies: the sinc's cutoff, the
/// rotation step that advances its sine and cosine tap to tap, and the
/// precomputed window over the taps in use.
#[derive(Clone, Copy)]
struct BandlimitedKernel<'a> {
    cutoff_scale: f32,
    sinc_step_sin: f32,
    sinc_step_cos: f32,
    tap_count: usize,
    window: &'a [f32; MAX_BANDLIMITED_TAPS],
}

/// The playable region and loop a bandlimited read maps its out-of-range taps
/// against.
#[derive(Clone, Copy)]
struct PlaybackRegion {
    region_start: u32,
    loop_start: u32,
    loop_end: u32,
    loop_mode: LoopMode,
    has_looped: bool,
}

fn bandlimited_stereo_sample(
    sample: &SampleData,
    frame: usize,
    fraction: f32,
    kernel: BandlimitedKernel,
    region: PlaybackRegion,
) -> (f32, f32) {
    let BandlimitedKernel {
        cutoff_scale,
        sinc_step_sin,
        sinc_step_cos,
        tap_count,
        window,
    } = kernel;
    let PlaybackRegion {
        region_start,
        loop_start,
        loop_end,
        loop_mode,
        has_looped,
    } = region;
    let mut output_left = 0.0;
    let mut output_right = 0.0;
    let mut weight_sum = 0.0;
    let radius = (tap_count / 2) as f32;
    let stereo = sample.is_stereo();
    let mut distance = fraction + radius;
    let sinc_angle = core::f32::consts::PI * distance * cutoff_scale;
    let (mut sinc_sin, mut sinc_cos) = sinc_angle.sin_cos();
    let region_start = region_start as usize;
    let loop_start = loop_start as usize;
    let region_end = if loop_end > 0 {
        (loop_end as usize).min(sample.frame_count())
    } else {
        sample.frame_count()
    };

    for (tap, &tap_window) in window.iter().enumerate().take(tap_count) {
        let lowpass = if distance.abs() < 1.0e-3 {
            let x = core::f32::consts::PI * distance * cutoff_scale;
            let x2 = x * x;
            cutoff_scale * (1.0 - x2 * (1.0 / 6.0 - x2 * (1.0 / 120.0)))
        } else {
            sinc_sin / (core::f32::consts::PI * distance)
        };
        let weight = lowpass * tap_window;
        let raw_index = frame as i64 + tap as i64 - tap_count as i64 / 2;
        let mut tap_left = 0.0;
        let mut tap_right = 0.0;
        let contributes = match map_bandlimited_frame(
            raw_index,
            region_start,
            loop_start,
            region_end,
            loop_mode,
            has_looped,
        ) {
            MappedTap::Frame(index) => {
                tap_left = sample.read_left(index);
                tap_right = if stereo {
                    sample.read_right(index)
                } else {
                    tap_left
                };
                true
            }
            MappedTap::MirrorBelow { mirror, edge } | MappedTap::MirrorAbove { mirror, edge } => {
                let in_region = (region_start as i64..region_end as i64).contains(&mirror);
                tap_left = if in_region {
                    2.0 * sample.read_left(edge) - sample.read_left(mirror as usize)
                } else {
                    sample.read_left(edge)
                };
                tap_right = if stereo {
                    if in_region {
                        2.0 * sample.read_right(edge) - sample.read_right(mirror as usize)
                    } else {
                        sample.read_right(edge)
                    }
                } else {
                    tap_left
                };
                true
            }
            MappedTap::Nothing => false,
        };
        if contributes {
            output_left += tap_left * weight;
            if stereo {
                output_right += tap_right * weight;
            }
            weight_sum += weight;
        }

        let next_sinc_sin = sinc_sin * sinc_step_cos - sinc_cos * sinc_step_sin;
        sinc_cos = sinc_cos * sinc_step_cos + sinc_sin * sinc_step_sin;
        sinc_sin = next_sinc_sin;
        distance -= 1.0;
    }

    let normalization = if weight_sum.abs() > 1.0e-12 {
        1.0 / weight_sum
    } else {
        0.0
    };
    let left = output_left * normalization;
    let right = if stereo {
        output_right * normalization
    } else {
        left
    };
    (left, right)
}

fn map_bandlimited_frame(
    index: i64,
    region_start: usize,
    loop_start: usize,
    region_end: usize,
    loop_mode: LoopMode,
    has_looped: bool,
) -> MappedTap {
    if region_end <= region_start {
        return MappedTap::Nothing;
    }
    let low_edge = region_start as i64;
    let high_edge = region_end as i64 - 1;

    if loop_mode == LoopMode::Off {
        if (low_edge..=high_edge).contains(&index) {
            return MappedTap::Frame(index as usize);
        }
        if index < low_edge {
            return MappedTap::MirrorBelow {
                mirror: 2 * low_edge - index,
                edge: region_start,
            };
        }
        return MappedTap::MirrorAbove {
            mirror: 2 * high_edge - index,
            edge: high_edge as usize,
        };
    }

    if loop_start >= region_end {
        return MappedTap::Nothing;
    }

    if !has_looped && index < low_edge {
        return MappedTap::MirrorBelow {
            mirror: 2 * low_edge - index,
            edge: region_start,
        };
    }
    if !has_looped && index < region_end as i64 {
        return MappedTap::Frame(index as usize);
    }

    let start = loop_start as i64;
    let length = region_end as i64 - start;
    let relative = (index - start).rem_euclid(length);
    if loop_mode != LoopMode::PingPong {
        return MappedTap::Frame((start + relative) as usize);
    }

    let reflected = (index - start).rem_euclid(length * 2);
    if reflected < length {
        MappedTap::Frame((start + reflected) as usize)
    } else {
        MappedTap::Frame((start + length * 2 - reflected - 1) as usize)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primitives::alias_probe::bin_magnitude;

    const SAMPLE_RATE: f32 = 48_000.0;
    const OUTPUT_SAMPLES: usize = 8_192;
    const SETTLE_SAMPLES: usize = 2_048;

    fn render_pitched_tone(source_frequency: f32, use_tune_control: bool) -> Vec<f32> {
        let source_frames = (OUTPUT_SAMPLES + SETTLE_SAMPLES) * 2 + 128;
        let source = (0..source_frames)
            .map(|frame| {
                let phase =
                    2.0 * core::f32::consts::PI * source_frequency * frame as f32 / SAMPLE_RATE;
                phase.sin()
            })
            .collect();
        let sample = SampleData::from_mono(source, SAMPLE_RATE as u32);
        let mut voice = CrumbsVoice::new(SAMPLE_RATE);
        voice.trigger(&VoiceTriggerParams {
            note: if use_tune_control { 60 } else { 72 },
            root_note: 60,
            playback_mode: PlaybackMode::OneShot,
            ..VoiceTriggerParams::default()
        });
        if use_tune_control {
            voice.set_tune(1_200.0);
        }

        let mut output = Vec::with_capacity(OUTPUT_SAMPLES);
        for frame in 0..(OUTPUT_SAMPLES + SETTLE_SAMPLES) {
            let mut left = 0.0;
            let mut right = 0.0;
            voice.render_sample(&sample, &mut left, &mut right);
            if frame >= SETTLE_SAMPLES {
                output.push(left);
            }
        }
        output
    }

    fn render_unfiltered_pitched_tone(source_frequency: f32) -> Vec<f32> {
        (SETTLE_SAMPLES..(OUTPUT_SAMPLES + SETTLE_SAMPLES))
            .map(|frame| {
                let source_frame = frame * 2;
                let phase = 2.0 * core::f32::consts::PI * source_frequency * source_frame as f32
                    / SAMPLE_RATE;
                phase.sin()
            })
            .collect()
    }

    fn render_region_boundary(loop_mode: LoopMode, outside_value: f32) -> (f32, f32) {
        let mut left = vec![outside_value; 256];
        let mut right = vec![-outside_value; 256];
        left[64..128].fill(0.25);
        right[64..128].fill(-0.5);
        let sample = SampleData::from_stereo(left, right, SAMPLE_RATE as u32);
        let mut voice = CrumbsVoice::new(SAMPLE_RATE);
        voice.trigger(&VoiceTriggerParams {
            note: 72,
            root_note: 60,
            playback_mode: PlaybackMode::Sustain,
            loop_mode,
            loop_start: 64,
            loop_end: 128,
            start_frame: 64,
            ..VoiceTriggerParams::default()
        });

        let mut output_left = 0.0;
        let mut output_right = 0.0;
        voice.render_sample(&sample, &mut output_left, &mut output_right);
        (output_left, output_right)
    }

    #[test]
    fn pitched_up_reader_does_not_cross_voice_region_boundaries() {
        for loop_mode in [
            LoopMode::Off,
            LoopMode::Forward,
            LoopMode::PingPong,
            LoopMode::Reverse,
        ] {
            let clean = render_region_boundary(loop_mode, 0.0);
            let poisoned = render_region_boundary(loop_mode, 8.0);

            assert!(
                clean.0 > 0.0 && clean.1 < 0.0,
                "{loop_mode:?} must preserve stereo"
            );
            assert!(
                (clean.0 - poisoned.0).abs() < 1.0e-6 && (clean.1 - poisoned.1).abs() < 1.0e-6,
                "{loop_mode:?} mixed adjacent-region audio: clean {clean:?}, poisoned {poisoned:?}"
            );
        }
    }

    /// The upper-edge mirror, pinned through the one-shot path. A read
    /// centred on a region's last frame runs half the kernel past it, and
    /// under `LoopMode::Off` those taps resolve through `MirrorAbove`'s odd
    /// mirror about the last frame — `2 * x[last] - x[mirror]` — not clamped
    /// to the edge frame and not dropped. The kernel the voice actually runs
    /// comes from the impulse probe, so the expected tail is the shipped
    /// weights applied to the hand-written mirror extension; the clamped
    /// reading is asserted far away, so a kernel too short to reach past the
    /// region cannot pass vacuously.
    #[test]
    fn one_shot_tail_resolves_past_the_region_through_the_upper_mirror() {
        let frames = 256;
        let left: Vec<f32> = (0..frames)
            .map(|i| (((i * 7) % 23) as f32 - 11.0) * 0.125)
            .collect();
        let right: Vec<f32> = (0..frames)
            .map(|i| (((i * 5) % 19) as f32 - 9.0) * 0.125)
            .collect();
        let sample = SampleData::from_stereo(left.clone(), right.clone(), SAMPLE_RATE as u32);

        // Exactly 2x: the 49-tap beta-9 kernel. The one-shot's final sample
        // sits at frame 254, four frames short of the region's end, with 23
        // of the kernel's taps reading past it. The probe extracts that
        // kernel pure — every tap in range.
        let weights = bandlimited_kernel_weights(24, 9.0, 0.5, 0.0);

        // The region is the whole sample: taps below frame 0 mirror about
        // it, taps above frame 255 mirror about it.
        let mapped = |values: &[f32], raw: i64, mirror: bool| -> f32 {
            let last = values.len() as i64 - 1;
            if raw > last {
                if mirror {
                    2.0 * values[last as usize] - values[(2 * last - raw) as usize]
                } else {
                    values[last as usize]
                }
            } else if raw < 0 {
                if mirror {
                    2.0 * values[0] - values[(-raw) as usize]
                } else {
                    values[0]
                }
            } else {
                values[raw as usize]
            }
        };
        let expected = |values: &[f32], frame: usize, mirror: bool| -> f32 {
            let mut sum = 0.0_f64;
            let mut weight_sum = 0.0_f64;
            for (tap, &weight) in weights.iter().enumerate() {
                let raw = frame as i64 + tap as i64 - 24;
                sum += f64::from(mapped(values, raw, mirror)) * f64::from(weight);
                weight_sum += f64::from(weight);
            }
            (sum / weight_sum) as f32
        };

        let mut voice = CrumbsVoice::new(SAMPLE_RATE);
        voice.trigger(&VoiceTriggerParams {
            note: 72,
            root_note: 60,
            playback_mode: PlaybackMode::OneShot,
            loop_mode: LoopMode::Off,
            // Flat envelope and gain from the first sample: one constant
            // scalar over the whole one-shot, so an in-range render measures
            // it and the tail is compared kernel-to-kernel.
            attack: 0.0,
            ..VoiceTriggerParams::default()
        });

        // Output n reads frame 2n. Output 64 (frame 128) sits wholly inside
        // the region; output 127 is the tail, at frame 254.
        let mut rendered = Vec::new();
        for _ in 0..128 {
            let mut out_left = 0.0;
            let mut out_right = 0.0;
            voice.render_sample(&sample, &mut out_left, &mut out_right);
            rendered.push((out_left, out_right));
        }
        assert!(
            !voice.active,
            "the one-shot must spend its whole tail inside the one pass"
        );

        let (ref_left, ref_right) = rendered[64];
        let scale_left = ref_left / expected(&left, 128, true);
        let scale_right = ref_right / expected(&right, 128, true);
        assert!(scale_left > 0.05 && scale_right > 0.05);

        let (tail_left, tail_right) = rendered[127];
        let mirror_left = scale_left * expected(&left, 254, true);
        let mirror_right = scale_right * expected(&right, 254, true);
        assert!(
            (tail_left - mirror_left).abs() < 1.0e-4 && (tail_right - mirror_right).abs() < 1.0e-4,
            "the one-shot tail must read the odd mirror about the last frame: got \
             ({tail_left}, {tail_right}), expected ({mirror_left}, {mirror_right})"
        );

        // The mirror is what the tail reads, not anything shape-compatible:
        // clamped to the edge frame, the same kernel produces a materially
        // different sample.
        let clamp_left = scale_left * expected(&left, 254, false);
        let clamp_right = scale_right * expected(&right, 254, false);
        assert!(
            (tail_left - clamp_left).abs() > 0.05 && (tail_right - clamp_right).abs() > 0.05,
            "probe collapsed: mirror and clamp expectations agree, so this \
             observes nothing"
        );
    }

    #[test]
    fn pitched_up_playback_suppresses_foldback_by_at_least_42_db() {
        let unfiltered_signal = bin_magnitude(
            &render_unfiltered_pitched_tone(5_000.0),
            10_000.0,
            SAMPLE_RATE,
        );
        let unfiltered_foldback = bin_magnitude(
            &render_unfiltered_pitched_tone(15_000.0),
            18_000.0,
            SAMPLE_RATE,
        );
        let unfiltered_db = 20.0 * (unfiltered_foldback / unfiltered_signal.max(1.0e-12)).log10();
        assert!(
            unfiltered_db > -3.0,
            "unfiltered pitch-up must genuinely alias, got {unfiltered_db:.1} dB"
        );

        for use_tune_control in [false, true] {
            let passband = render_pitched_tone(5_000.0, use_tune_control);
            let aliased = render_pitched_tone(15_000.0, use_tune_control);
            let signal = bin_magnitude(&passband, 10_000.0, SAMPLE_RATE);
            let foldback = bin_magnitude(&aliased, 18_000.0, SAMPLE_RATE);
            let alias_to_signal_db = 20.0 * (foldback / signal.max(1.0e-12)).log10();

            assert!(
                signal > 0.1,
                "passband reference must remain audible, got {signal}"
            );
            assert!(
                alias_to_signal_db <= -42.0,
                "pitched playback must suppress foldback by at least 42 dB, got \
                 {alias_to_signal_db:.1} dB (tune control: {use_tune_control})"
            );
        }
    }

    /// One voice rendered at an exact semitone offset above the root —
    /// fractional semitones included, because the reachable ratio range is a
    /// continuum and the foldback floor has to be measurable at ratios no
    /// integer note reaches.
    fn render_at_semitones(source_frequency: f32, semitones: f32) -> Vec<f32> {
        let speed = 2.0_f64.powf(f64::from(semitones) / 12.0);
        let source_frames =
            ((OUTPUT_SAMPLES + SETTLE_SAMPLES) as f64 * speed).ceil() as usize + 512;
        let source = (0..source_frames)
            .map(|frame| {
                let phase =
                    2.0 * core::f32::consts::PI * source_frequency * frame as f32 / SAMPLE_RATE;
                phase.sin()
            })
            .collect();
        let sample = SampleData::from_mono(source, SAMPLE_RATE as u32);
        let mut voice = CrumbsVoice::new(SAMPLE_RATE);
        voice.trigger(&VoiceTriggerParams {
            note: 60,
            root_note: 60,
            playback_mode: PlaybackMode::OneShot,
            ..VoiceTriggerParams::default()
        });
        voice.set_tune(semitones * 100.0);

        let mut output = Vec::with_capacity(OUTPUT_SAMPLES);
        for frame in 0..(OUTPUT_SAMPLES + SETTLE_SAMPLES) {
            let mut left = 0.0;
            let mut right = 0.0;
            voice.render_sample(&sample, &mut left, &mut right);
            if frame >= SETTLE_SAMPLES {
                output.push(left);
            }
        }
        output
    }

    /// One voice rendered at `ratio`x, reached by `note` plus `tune_cents`.
    fn render_at_ratio(source_frequency: f32, note: u8, tune_cents: f32) -> Vec<f32> {
        let semitones = (note as f32 - 60.0) + tune_cents / 100.0;
        render_at_semitones(source_frequency, semitones)
    }

    /// Foldback-to-passband ratio in dB at `ratio`x, and the passband reference
    /// it is stated against so a caller can reject an inaudible measurement.
    ///
    /// Both tones are chosen in the source so that playback puts one squarely
    /// in the passband and folds the other back to 16 kHz. The returned number
    /// is therefore the stop-band attenuation the kernel actually delivers at
    /// this ratio, not a proxy for it.
    fn foldback_margin_db(ratio: usize, note: u8, tune_cents: f32) -> (f32, f32) {
        let passband = bin_magnitude(
            &render_at_ratio(8_000.0 / ratio as f32, note, tune_cents),
            8_000.0,
            SAMPLE_RATE,
        );
        let foldback = bin_magnitude(
            &render_at_ratio(32_000.0 / ratio as f32, note, tune_cents),
            16_000.0,
            SAMPLE_RATE,
        );
        (20.0 * (foldback / passband.max(1.0e-12)).log10(), passband)
    }

    /// [`foldback_margin_db`] at a fractional semitone offset.
    fn foldback_margin_db_at_semitones(semitones: f32) -> (f32, f32) {
        let speed = 2.0_f32.powf(semitones / 12.0);
        let passband = bin_magnitude(
            &render_at_semitones(8_000.0 / speed, semitones),
            8_000.0,
            SAMPLE_RATE,
        );
        let foldback = bin_magnitude(
            &render_at_semitones(32_000.0 / speed, semitones),
            16_000.0,
            SAMPLE_RATE,
        );
        (20.0 * (foldback / passband.max(1.0e-12)).log10(), passband)
    }

    #[test]
    fn high_ratio_playback_suppresses_foldback_by_at_least_42_db() {
        for (ratio, note, tune_cents) in [(4, 84, 0.0), (8, 96, 0.0), (16, 84, 2_400.0)] {
            let (alias_to_signal_db, passband) = foldback_margin_db(ratio, note, tune_cents);

            assert!(passband > 0.1, "{ratio}x passband reference was inaudible");
            assert!(
                alias_to_signal_db <= -42.0,
                "{ratio}x playback must suppress foldback by at least 42 dB, got \
                 {alias_to_signal_db:.1} dB"
            );
        }
    }

    #[test]
    fn pitched_up_reader_preserves_short_region_dc_gain() {
        let sample = SampleData::from_mono(vec![1.0], SAMPLE_RATE as u32);
        let step = core::f32::consts::PI * 0.5;
        let (step_sin, step_cos) = step.sin_cos();
        let mut window = [0.0_f32; MAX_BANDLIMITED_TAPS];
        fill_kaiser_window(&mut window, MIN_BANDLIMITED_TAPS, 9.0);

        let (left, right) = bandlimited_stereo_sample(
            &sample,
            0,
            0.0,
            BandlimitedKernel {
                cutoff_scale: 0.5,
                sinc_step_sin: step_sin,
                sinc_step_cos: step_cos,
                tap_count: MIN_BANDLIMITED_TAPS,
                window: &window,
            },
            PlaybackRegion {
                region_start: 0,
                loop_start: 0,
                loop_end: 1,
                loop_mode: LoopMode::Off,
                has_looped: false,
            },
        );

        assert!((left - 1.0).abs() < 1.0e-6, "left DC gain was {left}");
        assert!((right - 1.0).abs() < 1.0e-6, "right DC gain was {right}");
    }

    #[test]
    fn non_finite_tune_preserves_the_last_finite_playback_state() {
        let mut voice = CrumbsVoice::new(SAMPLE_RATE);
        voice.trigger(&VoiceTriggerParams::default());
        voice.set_tune(1_200.0);

        voice.set_tune(f32::NAN);
        voice.set_tune(f32::INFINITY);

        assert_eq!(voice.tune_cents, 1_200.0);
        assert_eq!(voice.speed, 2.0);
        assert!(voice.position.is_finite());
    }

    #[test]
    fn high_speed_loop_overshoot_stays_inside_the_active_region() {
        let sample = SampleData::from_mono(vec![0.25; 64], SAMPLE_RATE as u32);

        for loop_mode in [LoopMode::Forward, LoopMode::PingPong, LoopMode::Reverse] {
            let mut voice = CrumbsVoice::new(SAMPLE_RATE);
            voice.trigger(&VoiceTriggerParams {
                note: 84,
                root_note: 60,
                playback_mode: PlaybackMode::Sustain,
                loop_mode,
                loop_start: 16,
                loop_end: 20,
                start_frame: 16,
                ..VoiceTriggerParams::default()
            });
            voice.set_tune(2_400.0);

            for _ in 0..8 {
                let mut left = 0.0;
                let mut right = 0.0;
                assert!(voice.render_sample(&sample, &mut left, &mut right));
                assert!(left.is_finite() && right.is_finite());
                assert!(
                    (16.0..20.0).contains(&voice.position),
                    "{loop_mode:?} left the loop at position {}",
                    voice.position
                );
            }
        }
    }

    /// The seam crossfade runs a second interpolated read inside its window,
    /// so a crossfade-capable voice must cost double at admission and in live
    /// accounting — otherwise a full pool of fading voices schedules twice the
    /// budgeted interpolation work.
    #[test]
    fn a_crossfade_capable_voice_charges_double_work_units() {
        let trigger = |loop_crossfade| {
            let mut voice = CrumbsVoice::new(SAMPLE_RATE);
            voice.trigger(&VoiceTriggerParams {
                note: 60,
                root_note: 60,
                playback_mode: PlaybackMode::Sustain,
                loop_mode: LoopMode::Forward,
                start_frame: 0,
                loop_start: 512,
                loop_end: 4_096,
                loop_crossfade,
                ..VoiceTriggerParams::default()
            });
            voice
        };

        let plain = trigger(0).resampling_work_units();
        let fading = trigger(256).resampling_work_units();
        assert_eq!(
            fading,
            plain * 2,
            "a Forward loop with a crossfade and pre-roll must cost double"
        );

        // No pre-roll: the fade can never run, so it must not be charged.
        let mut no_preroll_voice = CrumbsVoice::new(SAMPLE_RATE);
        no_preroll_voice.trigger(&VoiceTriggerParams {
            note: 60,
            root_note: 60,
            playback_mode: PlaybackMode::Sustain,
            loop_mode: LoopMode::Forward,
            start_frame: 0,
            loop_start: 0,
            loop_end: 4_096,
            loop_crossfade: 256,
            ..VoiceTriggerParams::default()
        });
        assert_eq!(
            no_preroll_voice.resampling_work_units(),
            plain,
            "a loop without pre-roll never fades and must cost the plain rate"
        );

        // The admission-time estimate must agree with the live accounting.
        assert_eq!(
            resampling_work_units_for_pitch(60, 60, 0.0, 1.0, true),
            resampling_work_units_for_pitch(60, 60, 0.0, 1.0, false) * 2,
            "admission must charge the same doubling the live accounting does"
        );
    }

    /// The 8x tier's own bound, restored. The growth rule moved 8x from an
    /// 81-tap kernel to 97 taps and delivered foldback fell from about -75 dB
    /// to -50 dB; the 42 dB contract absorbed that silently. This holds 8x to
    /// the floor the re-derived beta tiers deliver (measured -54.9 dB).
    #[test]
    fn eight_fold_playback_suppresses_foldback_by_at_least_53_db() {
        let (alias_to_signal_db, passband) = foldback_margin_db(8, 96, 0.0);

        assert!(passband > 0.1, "8x passband reference was inaudible");
        assert!(
            alias_to_signal_db <= -53.0,
            "8x playback must suppress foldback by at least 53 dB, got \
             {alias_to_signal_db:.1} dB"
        );
    }

    /// Each tier pinned at a ratio a note actually reaches it. Measured:
    /// 2x (beta 9) -96.4 dB, 4x (beta 7) -87.8 dB, 16x (beta 5, at the speed
    /// cap) -75.6 dB, and the floor's own worst reachable ratio — 37.5
    /// semitones, r ~= 8.72, which no integer note reaches — -54.3 dB. The
    /// bounds sit a few dB under the measurements so ordinary drift passes and
    /// a tier move reddens them.
    #[test]
    fn each_tier_holds_its_measured_foldback_rejection() {
        for (ratio, note, tune_cents, bound_db) in [
            (2, 72, 0.0, -90.0),
            (4, 84, 0.0, -80.0),
            (16, 84, 2_400.0, -65.0),
        ] {
            let (alias_to_signal_db, passband) = foldback_margin_db(ratio, note, tune_cents);

            assert!(passband > 0.1, "{ratio}x passband reference was inaudible");
            assert!(
                alias_to_signal_db <= bound_db,
                "{ratio}x playback must suppress foldback by at least {} dB, got \
                 {alias_to_signal_db:.1} dB",
                -bound_db
            );
        }

        let (alias_to_signal_db, passband) = foldback_margin_db_at_semitones(37.5);
        assert!(
            passband > 0.1,
            "worst-ratio passband reference was inaudible"
        );
        assert!(
            alias_to_signal_db <= -53.0,
            "the floor's worst reachable ratio (~8.72x) must still hold 53 dB, got \
             {alias_to_signal_db:.1} dB"
        );
    }

    /// The kernel a voice actually runs, extracted through
    /// `bandlimited_stereo_sample` itself: an impulse read frame by frame
    /// returns the tap weights one per frame, so the frequency response
    /// measured on that sequence is the shipped construction's, not a
    /// re-derivation.
    fn bandlimited_kernel_weights(
        radius: usize,
        beta: f32,
        cutoff: f32,
        fraction: f32,
    ) -> Vec<f32> {
        let taps = radius * 2 + 1;
        let mut window = [0.0_f32; MAX_BANDLIMITED_TAPS];
        fill_kaiser_window(&mut window, taps, beta);
        let step = core::f32::consts::PI * cutoff;
        let (step_sin, step_cos) = step.sin_cos();
        let impulse = radius as i32 + 8;
        let frames = taps + 16;
        let mut source = vec![0.0_f32; frames];
        source[impulse as usize] = 1.0;
        let sample = SampleData::from_mono(source, SAMPLE_RATE as u32);

        (0..taps)
            .map(|tap| {
                let frame = impulse - tap as i32 + radius as i32;
                let (left, _) = bandlimited_stereo_sample(
                    &sample,
                    frame as usize,
                    fraction,
                    BandlimitedKernel {
                        cutoff_scale: cutoff,
                        sinc_step_sin: step_sin,
                        sinc_step_cos: step_cos,
                        tap_count: taps,
                        window: &window,
                    },
                    PlaybackRegion {
                        region_start: 0,
                        loop_start: 0,
                        loop_end: frames as u32,
                        loop_mode: LoopMode::Off,
                        has_looped: false,
                    },
                );
                left
            })
            .collect()
    }

    /// The kernel's foldback-to-passband ratio in dB at `speed`x, worst over
    /// the polyphase fractions a moving playhead samples, using the same probe
    /// geometry as `foldback_margin_db`.
    fn kernel_foldback_db(radius: usize, beta: f32, cutoff: f32, fractions: &[f32]) -> f32 {
        let mut worst_db = f32::MIN;
        for &fraction in fractions {
            let weights = bandlimited_kernel_weights(radius, beta, cutoff, fraction);
            let magnitude = |omega: f32| {
                let mut re = 0.0_f32;
                let mut im = 0.0_f32;
                for (tap, &weight) in weights.iter().enumerate() {
                    let offset = tap as i32 - radius as i32;
                    let angle = omega * offset as f32;
                    re += weight * angle.cos();
                    im -= weight * angle.sin();
                }
                (re * re + im * im).sqrt()
            };
            let passband_omega = core::f32::consts::PI * cutoff / 3.0;
            let foldback_omega = core::f32::consts::PI * cutoff * 4.0 / 3.0;
            let db =
                20.0 * (magnitude(foldback_omega) / magnitude(passband_omega).max(1.0e-12)).log10();
            worst_db = worst_db.max(db);
        }
        worst_db
    }

    /// The length-attenuation inversion, pinned. Within one beta tier the
    /// stop-band attenuation at a fixed probe is NOT monotonic in tap count:
    /// a Kaiser window's sidelobe heights are fixed by beta while their
    /// positions scale as 1/N, so the probe hops between lobes and nulls as
    /// the kernel lengthens. At the 8x cutoff, beta 5 measures -75.4 dB at 81
    /// taps and -54.9 dB at 97 — the 16-tap growth that the growth rule buys
    /// for passband flatness lands the probe on a sidelobe. Any change here is
    /// a deliberate retune: re-measure the tier floor, do not assume longer
    /// buys deeper.
    #[test]
    fn longer_kernels_do_not_deepen_the_stop_band_within_a_beta_tier() {
        let short = kernel_foldback_db(40, 5.0, 0.125, &[0.0]);
        let long = kernel_foldback_db(48, 5.0, 0.125, &[0.0]);

        assert!(
            short <= -70.0,
            "81-tap beta 5 at the 8x cutoff should sit in a stop-band null, got {short:.1} dB"
        );
        assert!(
            long - short >= 15.0,
            "the 97-tap kernel must measure at least 15 dB shallower than the 81-tap \
             kernel (got {long:.1} vs {short:.1} dB) — if it does not, the inversion \
             mechanism changed and the tier floor must be re-measured"
        );
    }

    /// The stated floor, held across the reachable ratio continuum. Every
    /// playback ratio from 4/3x (below that the foldback probe source exceeds
    /// source Nyquist, so the probe is unrealizable; audible folds there come
    /// from near-Nyquist source content and measure at least 86 dB down with
    /// the beta-9 baseline kernel) to the 16x cap, at half-semitone
    /// resolution, running the exact taps and beta the shipped rules choose.
    /// Measured worst: -54.2 dB at r ~= 8.7; the bound holds 53.
    #[test]
    fn kernel_tier_floor_holds_across_every_reachable_ratio() {
        let fractions = [0.0_f32, 0.25, 0.5, 0.75];
        let mut worst_db = f32::MIN;
        let mut worst_semitones = 0.0_f32;
        let mut tiers_seen = [false; 3];

        for half_step in 10..=96 {
            let semitones = half_step as f32 / 2.0;
            let speed = 2.0_f64.powf(f64::from(semitones) / 12.0);
            let taps = bandlimited_tap_count(speed);
            let cutoff = (1.0 / speed) as f32;
            let beta = kaiser_beta(taps, cutoff);
            tiers_seen[(beta as usize - 5) / 2] = true;
            let db = kernel_foldback_db(taps / 2, beta, cutoff, &fractions);
            if db > worst_db {
                worst_db = db;
                worst_semitones = semitones;
            }
        }

        assert!(
            tiers_seen == [true, true, true],
            "the sweep must exercise all three beta tiers, saw {tiers_seen:?}"
        );
        assert!(
            worst_db <= -53.0,
            "foldback floor broke at {worst_semitones:.1} semitones: {worst_db:.1} dB, \
             the tier contract is 53 dB across every reachable ratio"
        );
    }

    /// The tier bands in the terms the kernel rules are tuned in — playback
    /// ratio — produced by assertions at the shipped arithmetic: each row
    /// feeds `kaiser_beta` the same `(taps, cutoff)` pair
    /// `set_playback_speed` derives at that ratio. Edges are pinned on both
    /// sides rather than at the exact crossing, because a boundary is a
    /// band, not a point: inside one radius step the budget falls with
    /// speed, then jumps at the next — which is the 5→7 re-entry near
    /// 6.75–6.85x after beta 7 first loses at ~6.69x. The figures a retired
    /// 6.0 budget once documented are gone from this range: at exactly 8.5x
    /// the growth rule yields radius 50 (101 taps, budget 5.94), beta 5.
    #[test]
    fn kaiser_beta_tiers_hold_on_both_sides_of_every_documented_boundary() {
        let tier_at = |speed: f64| {
            let taps = bandlimited_tap_count(speed);
            let cutoff = (1.0 / speed).min(1.0) as f32;
            kaiser_beta(taps, cutoff)
        };

        for (speed, beta) in [
            (1.5, 9.0),
            (2.0, 9.0),
            (2.8, 9.0), // beta 9 holds to the ~2.85x edge
            (2.9, 7.0),
            (4.0, 7.0),
            (6.6, 7.0),
            (6.7, 5.0),  // beta 7's first loss, ~6.69x
            (6.76, 7.0), // the radius step hands the tier back
            (6.85, 5.0), // beta 5 holds from here to the speed cap
            (8.4167, 5.0),
            (8.5, 5.0),
            (8.58, 5.0),
            (16.0, 5.0),
        ] {
            assert_eq!(tier_at(speed), beta, "tier at {speed}x");
        }

        // The same tiers through a real trigger, at the integer notes that
        // reach them: the window key records (taps, beta·10).
        for (note, taps, beta_key) in [(72u8, 49usize, 90u16), (84, 65, 70), (96, 97, 50)] {
            let mut voice = CrumbsVoice::new(SAMPLE_RATE);
            voice.trigger(&VoiceTriggerParams {
                note,
                root_note: 60,
                playback_mode: PlaybackMode::OneShot,
                ..VoiceTriggerParams::default()
            });
            assert_eq!(
                voice.anti_alias_window_key,
                (taps as u16, beta_key),
                "kernel at note {note}"
            );
        }
    }

    #[test]
    fn centre_tap_sinc_weight_holds_accuracy_across_phase_sweep_at_max_radius() {
        let sample = SampleData::from_mono(vec![1.0; 512], SAMPLE_RATE as u32);
        let window = [1.0f32; MAX_BANDLIMITED_TAPS];
        let tap_count = MAX_BANDLIMITED_TAPS; // 161 taps, radius 80
        let cutoff_scale = 0.25f32;
        let step = core::f32::consts::PI * cutoff_scale;
        let (sinc_step_sin, sinc_step_cos) = step.sin_cos();

        // Sweep fractional phases, especially near 0.0 where distance at centre tap is tiny.
        for i in 0..10_000 {
            let fraction = i as f32 / 10_000.0;
            let (out_l, _) = bandlimited_stereo_sample(
                &sample,
                256,
                fraction,
                BandlimitedKernel {
                    cutoff_scale,
                    sinc_step_sin,
                    sinc_step_cos,
                    tap_count,
                    window: &window,
                },
                PlaybackRegion {
                    region_start: 0,
                    loop_start: 0,
                    loop_end: 512,
                    loop_mode: LoopMode::Forward,
                    has_looped: false,
                },
            );
            assert!(
                out_l.is_finite() && !out_l.is_nan(),
                "output at fraction {fraction} must be finite"
            );
            assert!(
                (out_l - 1.0).abs() < 0.05,
                "constant DC signal through normalized bandlimited filter must reconstruct unity: got {out_l} at fraction {fraction}"
            );
        }
    }

    // ── Source rate vs output rate (issue #3716) ──────────────────────────

    /// Rising crossings per output second — the pitch a listener measures,
    /// floored so interpolation ripple cannot count.
    fn crossing_hz(samples: &[f32], output_rate: f32) -> f32 {
        let peak = samples.iter().fold(0.0_f32, |acc, s| acc.max(s.abs()));
        assert!(
            peak > 1e-3,
            "render was silent (peak {peak}); nothing to measure"
        );
        let floor = peak * 0.25;
        let mut crossings = 0;
        let mut armed = false;
        for sample in samples {
            if *sample < -floor {
                armed = true;
            } else if *sample > floor && armed {
                crossings += 1;
                armed = false;
            }
        }
        crossings as f32 * output_rate / samples.len() as f32
    }

    /// Render a one-shot to completion: half a second of `source_hz` decoded at
    /// `source_rate`, played by a voice at `output_rate`. Returns the output
    /// and the voice's own speed.
    fn render_one_shot_at_rates(
        source_hz: f32,
        source_rate: f32,
        output_rate: f32,
        note: u8,
        root_note: u8,
    ) -> (Vec<f32>, f64) {
        let source_frames = (0.5 * source_rate) as usize;
        let source = (0..source_frames)
            .map(|frame| {
                (2.0 * core::f32::consts::PI * source_hz * frame as f32 / source_rate).sin()
            })
            .collect();
        let sample = SampleData::from_mono(source, source_rate as u32);
        let mut voice = CrumbsVoice::new(output_rate);
        voice.trigger(&VoiceTriggerParams {
            note,
            root_note,
            source_sample_rate: source_rate,
            playback_mode: PlaybackMode::OneShot,
            ..VoiceTriggerParams::default()
        });

        let mut output = Vec::with_capacity(source_frames * 2);
        let mut left = 0.0;
        let mut right = 0.0;
        while voice.render_sample(&sample, &mut left, &mut right) {
            output.push(left);
            left = 0.0;
            right = 0.0;
        }
        (output, voice.speed)
    }

    /// The issue's own probe: a half-second 440 Hz recording decoded at
    /// 44.1 kHz, played at its root. `position()` must reach 22,050 — after
    /// 22,050 output frames at a 44.1 kHz engine, 24,000 at 48 kHz and 48,000
    /// at 96 kHz — with the render measuring 440 Hz at all three. The pre-fix
    /// voice advanced one source frame per output frame, ending after 22,050
    /// frames at every rate and measuring ~480/958 Hz.
    #[test]
    fn a_44k1_source_spends_its_authored_span_at_every_engine_rate() {
        for (output_rate, expected_frames) in [
            (44_100.0_f32, 22_050_usize),
            (48_000.0, 24_000),
            (96_000.0, 48_000),
        ] {
            let (output, _) = render_one_shot_at_rates(440.0, 44_100.0, output_rate, 69, 69);
            // One frame of slack for where the final step crosses the end;
            // the pre-fix bug misses by 1,950 or 26,000 frames.
            assert!(
                (output.len() as i64 - expected_frames as i64).abs() <= 1,
                "at {output_rate} Hz output the 22,050-frame source must spend ~{expected_frames} output frames, spent {}",
                output.len()
            );
            let hz = crossing_hz(&output, output_rate);
            assert!(
                (hz - 440.0).abs() < 440.0 * 0.05,
                "at {output_rate} Hz output the root-key render measured {hz:.1} Hz, not 440"
            );
        }
    }

    /// Transposition and the Tune control compose with the ratio instead of
    /// being replaced by it.
    #[test]
    fn transposition_and_tune_compose_with_the_rate_ratio() {
        let output_rate = 48_000.0_f32;
        let source_rate = 44_100.0_f32;
        let ratio = playback_rate_ratio(source_rate, output_rate);

        // +12 semitones: an octave times the ratio.
        let (output, speed) = render_one_shot_at_rates(440.0, source_rate, output_rate, 72, 60);
        assert!(
            (speed - 2.0 * ratio).abs() < 1e-9,
            "speed {speed} must be the octave times the ratio {}",
            2.0 * ratio
        );
        let hz = crossing_hz(&output, output_rate);
        assert!(
            (hz - 880.0).abs() < 880.0 * 0.05,
            "the +12 render measured {hz:.1} Hz, not 880"
        );

        // A Tune update after the trigger must re-derive with the ratio too.
        let mut voice = CrumbsVoice::new(output_rate);
        voice.trigger(&VoiceTriggerParams {
            note: 72,
            root_note: 60,
            source_sample_rate: source_rate,
            playback_mode: PlaybackMode::OneShot,
            ..VoiceTriggerParams::default()
        });
        voice.set_tune(-1_200.0);
        assert!(
            (voice.speed - ratio).abs() < 1e-9,
            "after tuning down an octave the speed must be exactly the ratio, got {}",
            voice.speed
        );
    }

    /// Correcting the speed must not leave the admission budget pricing an
    /// obsolete ratio: the live work units and the admission estimate agree
    /// through the same combined speed, and a rate-ratio'd voice that plays
    /// below unity pays the unity rate, not the bandlimited one.
    #[test]
    fn the_work_budget_prices_the_combined_ratio() {
        let output_rate = 48_000.0_f32;
        let source_rate = 44_100.0_f32;
        let ratio = playback_rate_ratio(source_rate, output_rate);

        // +24 semitones: 4x times the ratio — still above unity, so the
        // bandlimited kernel runs, and admission must charge for it.
        let mut voice = CrumbsVoice::new(output_rate);
        voice.trigger(&VoiceTriggerParams {
            note: 84,
            root_note: 60,
            source_sample_rate: source_rate,
            playback_mode: PlaybackMode::OneShot,
            ..VoiceTriggerParams::default()
        });
        let live = voice.resampling_work_units();
        let admitted = resampling_work_units_for_pitch(84, 60, 0.0, ratio, false);
        assert!(
            live > UNITY_RESAMPLING_WORK_UNITS,
            "4x times the ratio must still run the wide kernel"
        );
        assert_eq!(
            live, admitted,
            "admission must price the ratio the voice runs"
        );

        // -12 semitones: 0.5x times the ratio lands below unity — no wide
        // kernel, whatever the note interval alone would have said (0.5 < 1
        // anyway here; 44.1 kHz source on a 96 kHz engine at +12 is the case
        // that flips: 2 · 0.459 < 1).
        let mut downsampling = CrumbsVoice::new(96_000.0);
        downsampling.trigger(&VoiceTriggerParams {
            note: 72,
            root_note: 60,
            source_sample_rate: source_rate,
            playback_mode: PlaybackMode::OneShot,
            ..VoiceTriggerParams::default()
        });
        assert!(
            downsampling.speed < 1.0,
            "an octave up against a 44.1→96 ratio must still land below unity, got {}",
            downsampling.speed
        );
        assert_eq!(
            downsampling.resampling_work_units(),
            UNITY_RESAMPLING_WORK_UNITS,
            "below-unity playback must pay the unity rate"
        );
    }

    /// A forward loop's wrap lands one source loop length per output pass
    /// divided by the combined speed: 12,000 output frames at 48 kHz against a
    /// 44.1 kHz source consume exactly 11,025 source frames.
    #[test]
    fn loop_position_advances_by_the_combined_ratio() {
        let source_rate = 44_100.0_f32;
        let output_rate = 48_000.0_f32;
        let source = vec![0.5_f32; 22_050];
        let sample = SampleData::from_mono(source, source_rate as u32);
        let mut voice = CrumbsVoice::new(output_rate);
        voice.trigger(&VoiceTriggerParams {
            note: 69,
            root_note: 69,
            source_sample_rate: source_rate,
            playback_mode: PlaybackMode::Sustain,
            loop_mode: LoopMode::Forward,
            loop_start: 0,
            loop_end: 22_050,
            ..VoiceTriggerParams::default()
        });

        for _ in 0..12_000 {
            let mut left = 0.0;
            let mut right = 0.0;
            voice.render_sample(&sample, &mut left, &mut right);
        }
        assert!(
            (voice.position() - 11_025.0).abs() < 0.01,
            "after 12,000 output frames the playhead must sit at source frame 11,025, got {}",
            voice.position()
        );
        for _ in 0..12_000 {
            let mut left = 0.0;
            let mut right = 0.0;
            voice.render_sample(&sample, &mut left, &mut right);
        }
        assert!(
            voice.position() < 1.0,
            "after 24,000 output frames the loop must have wrapped, playhead at {}",
            voice.position()
        );
    }

    #[test]
    fn oneshot_trigger_params_disable_seam_crossfade_even_with_preroll() {
        let mut params = VoiceTriggerParams {
            playback_mode: PlaybackMode::OneShot,
            loop_mode: LoopMode::Forward,
            loop_crossfade: 64,
            start_frame: 0,
            loop_start: 128,
            loop_end: 512,
            ..VoiceTriggerParams::default()
        };
        assert!(!params.seam_crossfade_possible());

        params.playback_mode = PlaybackMode::Sustain;
        assert!(params.seam_crossfade_possible());
    }
}
