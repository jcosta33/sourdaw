use super::super::mic::MAX_MIC_POSITIONS;
use super::super::zone::SamplePool;
use super::LevainVoice;
use super::VibratoProjection;
use super::VibratoSettings;

fn advance_vibrato_phase(phase: f32, rate: f32, frames: usize, sample_rate: f32) -> f32 {
    let mut phase = phase + rate * (frames as f32) / sample_rate;
    if phase >= 1.0 {
        phase -= phase.floor();
    }
    phase
}

impl LevainVoice {
    pub fn update_vibrato_block(
        &mut self,
        depth_cents: f32,
        base_rate_hz: f32,
        onset_delay_secs: f32,
        sample_rate: f32,
        block_size: usize,
    ) {
        self.project_vibrato(
            VibratoSettings {
                depth_cents,
                rate_hz: base_rate_hz,
                onset_delay: onset_delay_secs,
            },
            block_size,
            sample_rate,
        );
    }

    /// Project the LFO to the end of the quantum and hold that modulation.
    pub(in crate::levain) fn project_vibrato(
        &mut self,
        settings: VibratoSettings,
        frames: usize,
        sample_rate: f32,
    ) {
        if !self.active {
            return;
        }

        let start_phase = self.vibrato_phase;
        let mut projection = VibratoProjection {
            start_phase,
            frames,
            ..VibratoProjection::default()
        };
        if settings.depth_cents >= 0.1 && settings.rate_hz > 0.0 {
            projection.rate = (settings.rate_hz * self.vibrato_rate_scale).max(0.1);
            self.vibrato_phase =
                advance_vibrato_phase(start_phase, projection.rate, frames, sample_rate);
            let time_since_on = self.samples_since_on as f32 / sample_rate;
            let onset_gain = if settings.onset_delay > 0.0 {
                (time_since_on / settings.onset_delay).clamp(0.0, 1.0)
            } else {
                1.0
            };
            let lfo = (self.vibrato_phase * std::f32::consts::TAU).sin();
            let effective_depth = settings.depth_cents * self.vibrato_depth_scale;
            projection.semitones = (effective_depth / 100.0) * onset_gain * lfo;
        }
        self.vibrato_projection = projection;
        self.apply_render_pitch();
    }

    pub(in crate::levain) fn reproject_vibrato(
        &mut self,
        settings: VibratoSettings,
        remaining: usize,
    ) {
        if !self.active {
            return;
        }

        // A vibrato-settings change — a CC2 or vibrato_depth move, or a range
        // edit whose re-derived depth/rate differs — replaces only the
        // unrendered part of the last projection. Splits with unchanged
        // settings never get here.
        let previous = &self.vibrato_projection;
        self.vibrato_phase = advance_vibrato_phase(
            previous.start_phase,
            previous.rate,
            previous.frames.saturating_sub(remaining),
            self.sample_rate,
        );
        self.project_vibrato(settings, remaining, self.sample_rate);
    }

    pub(in crate::levain) fn apply_render_pitch(&mut self) {
        // Pitch bend, humanization and vibrato share one modulation slot.
        let humanized_bend = self.expr_bend_semitones + self.humanize_tune_semitones;
        let vibrato_enabled = self.vibrato_projection.rate > 0.0;
        let semitones = if vibrato_enabled {
            self.vibrato_projection.semitones + humanized_bend
        } else {
            humanized_bend
        };
        let mics = self.mic_count;

        for playback in &mut self.playback[..mics] {
            playback.apply_pitch_mod(semitones);
        }
        if !vibrato_enabled || self.crossfading {
            for outgoing in &mut self.crossfade_playback[..mics] {
                outgoing.apply_pitch_mod(semitones);
            }
        }
        // Each attached dynamic layer keeps its own base speed, but follows
        // the same relative pitch as its primary stream (#4843).
        for (layer, attached) in self.layer_secondary[..mics]
            .iter_mut()
            .zip(&self.layer_attached[..mics])
        {
            if *attached {
                layer.apply_pitch_mod(semitones);
            }
        }
        if self.crossfading && !self.steal_crossfading {
            for layer in &mut self.layer_crossfade_playback[..mics] {
                layer.apply_pitch_mod(semitones);
            }
        }
    }

    /// Process one sample, returning one stereo `(left, right)` output per mic
    /// position (only the first `mic_count` carry signal). Every position's
    /// streams advance whether or not the mixer is sounding that position, so
    /// switching a position on mid-note brings in the held note phase-aligned.
    #[inline]
    pub fn tick(&mut self, pool: &SamplePool) -> [(f32, f32); MAX_MIC_POSITIONS] {
        let mut output = [(0.0_f32, 0.0_f32); MAX_MIC_POSITIONS];
        if !self.active {
            return output;
        }

        self.age = self.age.saturating_add(1);
        self.samples_since_on = self.samples_since_on.saturating_add(1);

        // The incoming clock drains even while a stolen predecessor fades.
        // A legato crossfade continues an existing line and keeps its clock.
        if self.pending_samples > 0 && (!self.crossfading || self.steal_crossfading) {
            self.pending_samples -= 1;
            return self.tick_pending_onset(pool);
        }

        let env = self.amp_env.tick();
        if !self.amp_env.is_active() && !self.steal_crossfading {
            self.active = false;
            return output;
        }

        let mics = self.mic_count;
        let mut incoming_primary = [(0.0_f32, 0.0_f32); MAX_MIC_POSITIONS];
        for (mic_sample, playback) in incoming_primary[..mics]
            .iter_mut()
            .zip(self.playback.iter_mut())
        {
            *mic_sample = playback.read_sample(pool);
        }
        let mut sample = [(0.0_f32, 0.0_f32); MAX_MIC_POSITIONS];
        let mut steal_fade_sample = [(0.0_f32, 0.0_f32); MAX_MIC_POSITIONS];
        let mut outgoing_primary = [(0.0_f32, 0.0_f32); MAX_MIC_POSITIONS];
        let mut outgoing_layer = [(0.0_f32, 0.0_f32); MAX_MIC_POSITIONS];
        let mut gain_new = 1.0_f32;
        let mut gain_old = 0.0_f32;
        let mut legato_crossfade = false;
        let mut crossfade_ended = false;
        let mut recorded_transition_crossfade = false;
        let mut recorded_transition_gains = [(1.0_f32, 0.0_f32); MAX_MIC_POSITIONS];

        if self.crossfading {
            legato_crossfade = !self.steal_crossfading;
            recorded_transition_crossfade = self.legato_transition_crossfading;
            for (mic_secondary, outgoing) in outgoing_primary[..mics]
                .iter_mut()
                .zip(self.crossfade_playback.iter_mut())
            {
                *mic_secondary = outgoing.read_sample(pool);
            }
            if legato_crossfade {
                for (mic_layer, outgoing) in outgoing_layer[..mics]
                    .iter_mut()
                    .zip(self.layer_crossfade_playback.iter_mut())
                {
                    *mic_layer = outgoing.read_sample(pool);
                }
            }
            if recorded_transition_crossfade {
                let mut any_active = false;
                let mut farthest = 0.0_f32;
                for mic in 0..mics {
                    if self.legato_transition_active[mic] {
                        self.legato_transition_amount[mic] = (self.legato_transition_amount[mic]
                            + self.legato_transition_rate[mic])
                            .min(1.0);
                        let outgoing_finished = !self.crossfade_playback[mic].active;
                        if self.legato_transition_amount[mic] >= 1.0 || outgoing_finished {
                            self.legato_transition_amount[mic] = 1.0;
                            self.legato_transition_active[mic] = false;
                            self.crossfade_playback[mic].active = false;
                        } else {
                            any_active = true;
                        }
                    }
                    farthest = farthest.max(self.legato_transition_amount[mic]);
                }
                self.crossfade_amount = farthest;
                if !any_active {
                    self.crossfading = false;
                    self.steal_crossfading = false;
                    self.legato_transition_crossfading = false;
                    crossfade_ended = true;
                    for outgoing in self.crossfade_playback[..mics].iter_mut() {
                        outgoing.active = false;
                    }
                    for layer in self.layer_crossfade_playback[..mics].iter_mut() {
                        layer.active = false;
                    }
                }
                for (mic, gains) in recorded_transition_gains[..mics].iter_mut().enumerate() {
                    *gains = if self.legato_transition_active[mic] {
                        let angle =
                            self.legato_transition_amount[mic] * std::f32::consts::FRAC_PI_2;
                        let (new_gain, old_gain) = angle.sin_cos();
                        (new_gain, old_gain)
                    } else {
                        (1.0, 0.0)
                    };
                }
            } else {
                self.crossfade_amount += self.crossfade_rate;

                let outgoing_finished = self.crossfade_playback[..mics]
                    .iter()
                    .all(|outgoing| !outgoing.active)
                    && (!legato_crossfade
                        || self.layer_crossfade_playback[..mics]
                            .iter()
                            .all(|layer| !layer.active));
                if self.crossfade_amount >= 1.0 || outgoing_finished {
                    self.crossfade_amount = 1.0;
                    self.crossfading = false;
                    self.steal_crossfading = false;
                    crossfade_ended = true;
                    for outgoing in self.crossfade_playback[..mics].iter_mut() {
                        outgoing.active = false;
                    }
                    for layer in self.layer_crossfade_playback[..mics].iter_mut() {
                        layer.active = false;
                    }
                }

                // Equal-power crossfade. Use sin_cos() for single call.
                let angle = self.crossfade_amount * std::f32::consts::FRAC_PI_2;
                let gains = angle.sin_cos();
                gain_new = gains.0;
                gain_old = gains.1;
            }
        }

        if legato_crossfade {
            for mic in 0..mics {
                let (primary_gain, secondary_gain) = if self.layer_attached[mic] {
                    (self.layer_gain_primary[mic], self.layer_gain_secondary[mic])
                } else {
                    (1.0, 0.0)
                };
                let incoming_layer = if self.layer_attached[mic] {
                    self.layer_secondary[mic].read_sample(pool)
                } else {
                    (0.0, 0.0)
                };
                let old_p_gain = self.layer_crossfade_gain_primary[mic];
                let old_s_gain = self.layer_crossfade_gain_secondary[mic];
                let old_output = (
                    outgoing_primary[mic].0 * old_p_gain + outgoing_layer[mic].0 * old_s_gain,
                    outgoing_primary[mic].1 * old_p_gain + outgoing_layer[mic].1 * old_s_gain,
                );
                let new_output = (
                    incoming_primary[mic].0 * primary_gain + incoming_layer.0 * secondary_gain,
                    incoming_primary[mic].1 * primary_gain + incoming_layer.1 * secondary_gain,
                );
                let (mic_gain_new, mic_gain_old) = if recorded_transition_crossfade {
                    recorded_transition_gains[mic]
                } else {
                    (gain_new, gain_old)
                };
                sample[mic] = (
                    mic_gain_old * old_output.0 + mic_gain_new * new_output.0,
                    mic_gain_old * old_output.1 + mic_gain_new * new_output.1,
                );
            }
        } else {
            sample[..mics].copy_from_slice(&incoming_primary[..mics]);
            if self.crossfading {
                // Voice-steal de-click: the incoming attack fades in while the
                // outgoing voice fades out separately (steal_fade_sample).
                for mic in 0..mics {
                    steal_fade_sample[mic] = (
                        outgoing_primary[mic].0 * gain_old,
                        outgoing_primary[mic].1 * gain_old,
                    );
                    sample[mic].0 *= gain_new;
                    sample[mic].1 *= gain_new;
                }
            }

            // CC1 mod-wheel dynamic-layer crossfade (audit F6): blend in the
            // velocity-adjacent zone attached by
            // `set_dynamic_layer_following_primary`, weighted by this block's
            // equal-power layer gains.
            if self.layer_active {
                for (mic, mic_sample) in sample.iter_mut().enumerate().take(mics) {
                    if self.layer_attached[mic] {
                        let layer_sample = self.layer_secondary[mic].read_sample(pool);
                        let p_gain = self.layer_gain_primary[mic];
                        let s_gain = self.layer_gain_secondary[mic];
                        mic_sample.0 = mic_sample.0 * p_gain + layer_sample.0 * s_gain;
                        mic_sample.1 = mic_sample.1 * p_gain + layer_sample.1 * s_gain;
                    }
                }
            }
        }
        if crossfade_ended {
            self.clear_layer_crossfade();
        }

        // Check if sample playback is finished.
        if !self.any_primary_active() && !self.crossfading {
            self.amp_env.release();
            // ...and once no stream has anything left to read, free the slot
            // rather than sit out the rest of the release envelope. Every
            // `read_sample` above returns `(0.0, 0.0)` from this point, so the
            // voice can only emit zeros and nothing audible is lost — but the
            // envelope does not reach the `1e-5` that idles it until 11.5 time
            // constants have passed, which on a struck one-shot with a long
            // modelled release is tens of seconds of pool held by silence.
            let layer_still_sounding =
                (0..mics).any(|mic| self.layer_attached[mic] && self.layer_secondary[mic].active);
            if !layer_still_sounding {
                self.active = false;
            }
        }

        // MPE timbre / CC74 (audit MD-2). A one-pole split gives the low band;
        // the residual is the high band, and adding a signed fraction of it
        // back tilts the voice bright (slide > 0) or dark (slide < 0). Neutral
        // slide skips the filter entirely, so the sample is untouched.
        let tilted = self.expr_slide.abs() > 0.001;
        let env_gain = env * self.gain.tick();
        let mut energy_input = 0.0_f32;
        for mic in 0..mics {
            let shaped = if tilted {
                let s = sample[mic];
                self.tilt_lp[mic].0 += self.tilt_coeff * (s.0 - self.tilt_lp[mic].0);
                self.tilt_lp[mic].1 += self.tilt_coeff * (s.1 - self.tilt_lp[mic].1);
                let high_l = s.0 - self.tilt_lp[mic].0;
                let high_r = s.1 - self.tilt_lp[mic].1;
                (
                    s.0 + self.expr_slide * high_l,
                    s.1 + self.expr_slide * high_r,
                )
            } else {
                sample[mic]
            };
            let out = (
                shaped.0 * env_gain + steal_fade_sample[mic].0,
                shaped.1 * env_gain + steal_fade_sample[mic].1,
            );
            output[mic] = out;
            energy_input += 0.5 * (out.0.abs() + out.1.abs());
        }

        // Track energy for voice monitoring (simple exponential RMS).
        self.energy = self.energy * self.energy_decay + energy_input * (1.0 - self.energy_decay);

        output
    }

    /// Only the stolen predecessor advances while the incoming attack waits.
    fn tick_pending_onset(&mut self, pool: &SamplePool) -> [(f32, f32); MAX_MIC_POSITIONS] {
        let mut output = [(0.0, 0.0); MAX_MIC_POSITIONS];
        if !self.steal_crossfading {
            return output;
        }
        self.crossfade_amount = (self.crossfade_amount + self.crossfade_rate).min(1.0);
        let gain_old = if self.crossfade_amount < 1.0 {
            (self.crossfade_amount * std::f32::consts::FRAC_PI_2).cos()
        } else {
            0.0
        };
        let mut energy_input = 0.0;
        for (sample, outgoing) in output[..self.mic_count]
            .iter_mut()
            .zip(self.crossfade_playback.iter_mut())
        {
            let raw = outgoing.read_sample(pool);
            let out = (raw.0 * gain_old, raw.1 * gain_old);
            *sample = out;
            energy_input += 0.5 * (out.0.abs() + out.1.abs());
        }
        let outgoing_finished = self.crossfade_playback[..self.mic_count]
            .iter()
            .all(|outgoing| !outgoing.active);
        if self.crossfade_amount >= 1.0 || outgoing_finished {
            self.crossfading = false;
            self.steal_crossfading = false;
            for outgoing in self.crossfade_playback.iter_mut() {
                outgoing.active = false;
            }
        }
        self.energy = self.energy * self.energy_decay + energy_input * (1.0 - self.energy_decay);
        output
    }

    /// Whether any loaded mic position's primary stream still has material.
    #[inline]
    pub(super) fn any_primary_active(&self) -> bool {
        self.playback[..self.mic_count]
            .iter()
            .any(|playback| playback.active)
    }

    /// How loud this voice is right now, as a linear amplitude.
    ///
    /// The three factors that scale every sample this voice writes:
    /// note velocity, the amp envelope's current level, and the smoothed voice
    /// gain. Deliberately not `energy`, which is a one-pole of the *rendered*
    /// signal: that starts at zero and takes time to build, so a freshly
    /// struck note reads as silent and stealable if energy is used.
    #[inline]
    pub fn audible_level(&self) -> f32 {
        (self.velocity as f32 / 127.0) * self.amp_env.current_level() * self.gain.current
    }

    /// Compare whether `self` is a better voice-stealing victim than `other`.
    ///
    /// Priority order:
    /// 1. Inactive voices are chosen before any active voice.
    /// 2. Releasing voices (`amp_env.is_releasing()`) are chosen before active held voices.
    /// 3. Within the same class (releasing or active held), the voice with the lowest
    ///    `audible_level()` is chosen.
    /// 4. Tie-break: the older voice (`age`) is chosen (no saturation cap).
    pub fn is_better_steal_victim(&self, other: &Self) -> bool {
        if !self.active {
            return other.active;
        }
        if !other.active {
            return false;
        }

        let self_releasing = self.amp_env.is_releasing();
        let other_releasing = other.amp_env.is_releasing();

        if self_releasing != other_releasing {
            return self_releasing;
        }

        let self_level = self.audible_level();
        let other_level = other.audible_level();

        if (self_level - other_level).abs() > 1e-6 {
            return self_level < other_level;
        }

        self.age > other.age
    }
}
