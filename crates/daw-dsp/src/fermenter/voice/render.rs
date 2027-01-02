//! The per-sample Voice render path.

use super::super::filter::fast_tanh;
use super::super::lfo::LfoShape;
use super::super::modulation::ModSourceValues;
use super::{note_frequency, Voice, VoiceParams};

impl Voice {
    /// Render a block of samples into the output buffers.
    pub fn render(&mut self, left: &mut [f32], right: &mut [f32], p: &VoiceParams) {
        if !self.is_active() {
            return;
        }

        let block_size = left.len();

        // ── Per-block setup (control rate) ──────────────────────────────

        self.filter_l
            .set_block_params(p.filter_drive, p.filter_mode);
        self.filter_r
            .set_block_params(p.filter_drive, p.filter_mode);

        self.lfo.set_shape(match p.lfo_shape {
            1 => LfoShape::Triangle,
            2 => LfoShape::Saw,
            3 => LfoShape::Square,
            _ => LfoShape::Sine,
        });

        // Pre-compute pitch offset ratio (only when non-zero — powf is expensive)
        let pitch_offset = p.osc_coarse + p.osc_fine / 100.0;
        let pitch_offset_ratio = if pitch_offset.abs() > 0.001 {
            2.0f32.powf(pitch_offset / 12.0)
        } else {
            1.0
        };

        // Key tracking ratio (once per block, not per sample)
        let keytrack_ratio = if p.filter_keytrack > 0.001 {
            2.0f32.powf((self.note as f32 - 60.0) / 12.0 * p.filter_keytrack)
        } else {
            1.0
        };

        let has_noise = self.noise_level > 0.001;
        let has_unison = self.unison_voices > 1;
        let has_lfo_filter = p.lfo_filter_amount.abs() > 0.001;
        let has_mseg_filter = p.mseg_to_filter.abs() > 0.001;
        let has_seq_pitch = p.seq_to_pitch.abs() > 0.001;

        // MPE per-note expression, resolved once per block (audit MD-2):
        //  • bend  → octaves added to the per-sample pitch modulation
        //  • slide → filter cutoff ratio, ±2 octaves around the patch cutoff
        //  • pressure → linear gain on top of velocity, up to +6 dB
        // A voice with neutral expression yields 0.0 / 1.0 / 1.0 and the inner
        // loop behaves exactly as before.
        let expr_bend_octaves = self.expr_bend_semitones / 12.0;
        let expr_cutoff_ratio = if self.expr_slide.abs() > 0.001 {
            2.0f32.powf(self.expr_slide * 2.0)
        } else {
            1.0
        };
        let expr_gain = 1.0 + self.expr_pressure;

        let base_cutoff_kt = p.base_cutoff * keytrack_ratio * expr_cutoff_ratio;

        // Time-domain warp setup (per-block)
        self.spectral_warp.set_mode(p.warp_mode);
        self.spectral_warp.set_amount(p.warp_amount);
        let has_warp = p.warp_mode > 0 && p.warp_amount > 0.001;
        let has_audio_mod = p.audio_mod_depth > 0.001 && p.audio_mod_target > 0;
        let has_chaos = p.chaos_amount > 0.001;
        if has_chaos {
            self.lorenz.set_speed(p.chaos_speed);
            self.perlin.set_speed(p.chaos_speed);
        }

        // Cache drift ratio for the block — drift_value smoothing coefficient (0.001)
        // changes negligibly within a 128-sample block, so one powf per block instead
        // of per sample is perceptually identical and avoids a hot powf in the inner loop.
        let drift_ratio = if self.drift_amount > 0.001 {
            let drift_cents = self.drift_amount * 5.0 * self.drift_value;
            2.0f32.powf(drift_cents / 1200.0)
        } else {
            1.0
        };

        // Sampler pitch reference, once per block: the note's trigger ratio and
        // the frequency that ratio answers to. The per-sample rate is then
        // `note_ratio * freq / note_freq` — exactly the trigger ratio when the
        // modulated pitch equals the note's base frequency, scaled by every
        // pitch control and modulation on top of it.
        let sampler_note_ratio = 2.0f32.powf((self.note as f32 - 60.0) / 12.0);
        let sampler_note_freq = note_frequency(self.note);

        // ── Per-sample inner loop ───────────────────────────────────────

        for i in 0..block_size {
            // Portamento
            self.current_freq += self.glide_coeff * (self.target_freq - self.current_freq);

            // Envelopes
            let amp = self.amp_env.tick();
            let filt_env = self.filter_env.tick();
            let lfo_val = self.lfo.tick(p.lfo_rate, p.sample_rate);
            let mseg_val = self.mseg.tick();
            let seq_val = self.step_seq.tick(p.seq_rate, p.sample_rate);

            // Modulation (control-rate is fine at 128-sample blocks = ~344 Hz)
            let mods = p.mod_matrix.evaluate(ModSourceValues {
                amp_env: amp,
                filter_env: filt_env,
                lfo1: lfo_val,
                lfo2: 0.0,
                velocity: self.velocity,
                mseg: mseg_val,
                step_seq: seq_val,
            });

            // Step seq pitch modulation
            let seq_pitch_mod = if has_seq_pitch {
                seq_val * p.seq_to_pitch
            } else {
                0.0
            };

            // Audio-rate modulation: tick the audio LFO every sample
            let audio_mod = if has_audio_mod {
                self.audio_lfo.tick(p.audio_mod_rate, p.sample_rate) * p.audio_mod_depth
            } else {
                0.0
            };

            // Audio-rate FM: add to pitch modulation if target == 1
            let audio_fm_mod = if has_audio_mod && p.audio_mod_target == 1 {
                audio_mod
            } else {
                0.0
            };

            // Chaos modulators: Lorenz X → pitch drift, Lorenz Y → filter cutoff, Perlin → amplitude tremolo
            let (chaos_pitch, chaos_filter, chaos_amp) = if has_chaos {
                let (lorenz_x, lorenz_y) = self.lorenz.tick(p.sample_rate);
                let perlin = self.perlin.tick(p.sample_rate);
                (
                    lorenz_x * p.chaos_amount * 0.1, // up to ~1.2 semitones of pitch drift
                    lorenz_y * p.chaos_amount * 0.5, // filter cutoff variation
                    perlin * p.chaos_amount * 0.3,   // amplitude tremolo
                )
            } else {
                (0.0, 0.0, 0.0)
            };

            // Pitch with modulation — avoid powf when no mod
            let total_pitch_mod =
                mods.pitch + seq_pitch_mod + audio_fm_mod + chaos_pitch + expr_bend_octaves;
            let freq_before_drift = if total_pitch_mod.abs() > 0.0001 {
                self.current_freq * pitch_offset_ratio * 2.0f32.powf(total_pitch_mod)
            } else {
                self.current_freq * pitch_offset_ratio
            };

            // Analog drift simulation (very slow random LFO, ~0.3Hz)
            // drift_ratio is pre-computed per block above — drift_value barely moves per sample.
            let freq = if self.drift_amount > 0.001 {
                self.drift_phase += 0.3 / p.sample_rate;
                if self.drift_phase >= 1.0 {
                    self.drift_phase -= 1.0;
                }
                let drift_lfo = (self.drift_phase * core::f32::consts::TAU * 1.7).sin() * 0.7
                    + (self.drift_phase * core::f32::consts::TAU * 0.6).sin() * 0.3;
                self.drift_value += 0.001 * (drift_lfo - self.drift_value); // very slow smoothing
                freq_before_drift * drift_ratio
            } else {
                freq_before_drift
            };

            // Engines from FM upward have no single oscillator whose phase
            // could drive the time-domain warp (FM sums four operators;
            // String, Granular, Additive and Sampler synthesize without one).
            // Their Sync and Formant therefore follow the played fundamental
            // here. It advances even while those engines are silent so that
            // enabling warp mid-note does not restart the phase.
            self.warp_phase += freq / p.sample_rate;
            if self.warp_phase >= 1.0 {
                self.warp_phase -= 1.0;
            }

            // Oscillator.
            //
            // The third element is the branch's own statement of whether it
            // produced a *stereo pair* — two channels carrying stereo content —
            // or two copies of one signal. That flag selects true dual-channel
            // stereo filtering (`filter_l` + `filter_r`) vs the single-filter
            // mono fast path (`filter_l` only).
            //
            // It is the branch's word rather than a comparison of the two
            // values because a comparison is wrong twice over. Two of these
            // engines emit `(s, s)` and would never trip it however stereo they
            // became; and `SpectralWarp::process` is stateful — its `Quantize`
            // mode holds a sample-and-hold counter — and is called once per
            // channel below, so on a *mono* engine with warp engaged the two
            // channels diverge without either of them meaning a stereo
            // position. Treating that divergence as stereo would run two
            // filter states on a mono bit-crusher.
            let (mut osc_l, mut osc_r, osc_is_stereo) = if self.engine == 3 {
                // Karplus-Strong: one string, one signal. The string follows
                // the fully modulated `freq`, which is `current_freq` — the
                // glide ramp, unchanged — multiplied by the coarse/fine
                // offsets and the pitch modulation; consuming it here is how
                // those controls reach the string at all.
                let s = self
                    .ks_engine
                    .as_mut()
                    .map(|ks| ks.tick(freq, p.sample_rate))
                    .unwrap_or(0.0);
                (s, s, false)
            } else if self.engine == 4 {
                // Granular: `GranularEngine::tick` pans every grain across the
                // pair by `grain_pan_spread`. This is the pan that used to be
                // computed and then discarded here.
                let (gl, gr) = self
                    .granular_engine
                    .as_mut()
                    .map(|gr| gr.tick(freq, p.sample_rate, p.tables))
                    .unwrap_or((0.0, 0.0));
                (gl, gr, true)
            } else if self.engine == 5 {
                // Additive: `AdditiveEngine::tick` returns one f32.
                let s = self
                    .additive
                    .as_mut()
                    .map(|ad| ad.tick(freq, p.sample_rate))
                    .unwrap_or(0.0);
                (s, s, false)
            } else if self.engine == 6 {
                // Sampler: one signal, played at a rate that follows the fully
                // modulated pitch. The note-on trigger only seeds position and
                // rate; coarse/fine, MPE bend, glide and the rest of the pitch
                // modulation arrive here, per sample, so a held note bends
                // like every other engine.
                let s = self
                    .sampler
                    .as_mut()
                    .map(|sp| {
                        sp.set_rate(sampler_note_ratio * freq / sampler_note_freq);
                        sp.tick(p.sample_rate)
                    })
                    .unwrap_or(0.0);
                (s, s, false)
            } else if has_unison && self.engine != 2 {
                // Unison bank: `unison_spread` pans the detuned copies. The
                // original — and until now the only — stereo source here.
                //
                // The bank owns WavetableOsc voices, so it can only ever
                // render the wavetable engine. FM (2) must fall through to its
                // own branch even when unisonVoices is still above one: the
                // panel hides the unison controls on FM but nothing resets the
                // stored voice count, so an unchecked `has_unison` here let a
                // retained count capture the engine switch and render the
                // wavetable bank under FM's operator controls (#3713).
                let mut ul = 0.0f32;
                let mut ur = 0.0f32;
                self.unison_osc.process_sample_stereo(
                    freq,
                    p.sample_rate,
                    p.tables,
                    &mut ul,
                    &mut ur,
                );
                (ul, ur, true)
            } else {
                // Wavetable / analog / FM, single oscillator.
                let s = match self.engine {
                    1 => self.polyblep_osc.tick(freq, p.sample_rate),
                    2 => self.fm_engine.tick(freq, p.sample_rate),
                    _ => self.osc.tick(freq, p.sample_rate, p.tables),
                };
                (s, s, false)
            };

            // Time-domain warp — apply to oscillator output using current phase.
            // Sync and Formant must read the phase of the oscillator the branch
            // above actually rendered: Wavetable and Analog read that
            // oscillator's live phase (the unison bank when it is playing),
            // while engines from FM upward read the per-voice fundamental.
            if has_warp {
                let phase = if self.engine >= 2 {
                    self.warp_phase
                } else if has_unison {
                    self.unison_osc.phase()
                } else if self.engine == 1 {
                    self.polyblep_osc.phase()
                } else {
                    self.osc.phase()
                };
                osc_l = self.spectral_warp.process(osc_l, phase);
                osc_r = self.spectral_warp.process(osc_r, phase);
            }

            // Audio-rate AM/ring modulation: multiply amplitude if target == 2
            if has_audio_mod && p.audio_mod_target == 2 {
                let am = 1.0 + audio_mod; // modulate around unity
                osc_l *= am;
                osc_r *= am;
            }

            // Oscillator level
            osc_l *= p.osc_level;
            osc_r *= p.osc_level;

            // Noise
            if has_noise {
                let n = self.noise_gen.tick() * self.noise_level;
                osc_l += n;
                osc_r += n;
            }

            // Filter cutoff with mod matrix + LFO→filter + MSEG→filter + keytracking
            let lfo_filter_mod = if has_lfo_filter {
                lfo_val * p.lfo_filter_amount * 2.0
            } else {
                0.0
            };
            let mseg_filter_mod = if has_mseg_filter {
                mseg_val * p.mseg_to_filter * 4.0
            } else {
                0.0
            };
            // Audio-rate filter modulation: add to cutoff if target == 3
            let audio_filter_mod = if has_audio_mod && p.audio_mod_target == 3 {
                audio_mod * 2.0
            } else {
                0.0
            };
            let cutoff = (base_cutoff_kt
                * (1.0
                    + mods.filter_cutoff * 4.0
                    + lfo_filter_mod
                    + mseg_filter_mod
                    + audio_filter_mod
                    + chaos_filter))
                .clamp(20.0, 20000.0);
            let res = (p.resonance + mods.filter_resonance).clamp(0.5, 20.0);

            // Filter + per-voice drive: true stereo filtering when the active
            // oscillator branch produces a stereo pair, single-filter mono fast
            // path otherwise.
            let (filtered_l, filtered_r) = if osc_is_stereo {
                if !self.was_stereo {
                    // Zero-allocation state sync for seamless mono→stereo
                    // mid-note transitions; on sample 0 of a fresh stereo note
                    // both banks hold identical reset state.
                    self.filter_r = self.filter_l.clone();
                    self.was_stereo = true;
                }
                let fl = self.filter_l.process(
                    osc_l,
                    p.filter_model,
                    p.filter_mode,
                    cutoff,
                    res,
                    p.sample_rate,
                );
                let fr = self.filter_r.process(
                    osc_r,
                    p.filter_model,
                    p.filter_mode,
                    cutoff,
                    res,
                    p.sample_rate,
                );
                if p.per_voice_drive > 0.001 {
                    let drive = 1.0 + p.per_voice_drive;
                    (fast_tanh(fl * drive), fast_tanh(fr * drive))
                } else {
                    (fl, fr)
                }
            } else {
                self.was_stereo = false;
                let mono = (osc_l + osc_r) * 0.5;
                let filtered = self.filter_l.process(
                    mono,
                    p.filter_model,
                    p.filter_mode,
                    cutoff,
                    res,
                    p.sample_rate,
                );
                let out = if p.per_voice_drive > 0.001 {
                    fast_tanh(filtered * (1.0 + p.per_voice_drive))
                } else {
                    filtered
                };
                (out, out)
            };

            // Amplitude (with chaos tremolo from Perlin noise)
            let gain = amp * self.velocity * (1.0 + chaos_amp) * expr_gain;

            // Voice stealing fade
            if self.stealing {
                let steal_coeff = (-1.0 / (0.01 * p.sample_rate)).exp();
                self.steal_fade *= steal_coeff;
                if self.steal_fade < 0.001 {
                    self.active = false;
                    return;
                }
            }

            let g = gain * self.steal_fade;
            left[i] += filtered_l * g;
            right[i] += filtered_r * g;
        }

        // Deactivate if envelope finished
        if !self.amp_env.is_active() && !self.stealing {
            self.active = false;
        }
    }
}
