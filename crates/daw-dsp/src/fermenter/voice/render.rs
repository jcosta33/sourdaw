//! The per-sample Voice render path.

use super::super::filter::{fast_tanh, FilterMode};
use super::super::lfo::LfoShape;
use super::super::modulation::ModSourceValues;
use super::{note_frequency, Voice, VoiceParams, MIN_BALANCE_SUM};

impl Voice {
    /// Render a block of samples into the output buffers.
    pub fn render(&mut self, left: &mut [f32], right: &mut [f32], p: &VoiceParams) {
        if !self.is_active() {
            return;
        }

        let block_size = left.len();

        // ── Per-block setup (control rate) ──────────────────────────────

        self.filter.set_drive(p.filter_drive);
        self.filter.set_mode(p.filter_mode);
        self.moog_filter.set_drive(p.filter_drive);
        self.diode_filter.set_drive(p.filter_drive);
        self.formant_filter.set_drive(p.filter_drive);
        self.ms20_filter.set_drive(p.filter_drive);
        self.sem_filter.set_drive(p.filter_drive);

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
            // produced a *stereo pair* — two channels carrying a pan — or two
            // copies of one signal. The filter below sums to mono and the
            // output stage restores the L/R balance only for the branches that
            // say `true`, so this is what decides whether an engine's pan
            // survives.
            //
            // It is the branch's word rather than a comparison of the two
            // values because a comparison is wrong twice over. Two of these
            // engines emit `(s, s)` and would never trip it however stereo they
            // became; and `SpectralWarp::process` is stateful — its `Quantize`
            // mode holds a sample-and-hold counter — and is called once per
            // channel below, so on a *mono* engine with warp engaged the two
            // channels diverge without either of them meaning a stereo
            // position. Restoring a "balance" from that divergence would turn a
            // bit-crusher into a random panner.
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

            // Filter — mono (sum L+R, filter once, then split back)
            // This is cheaper than filtering twice and avoids filter state corruption
            let mono = (osc_l + osc_r) * 0.5;
            let filtered = match p.filter_model {
                1 => self.moog_filter.process(mono, cutoff, res, p.sample_rate),
                2 => self.diode_filter.process(mono, cutoff, res, p.sample_rate),
                3 => {
                    // Map cutoff knob (20–20000 Hz) to vowel morph (0–4)
                    let morph = cutoff / 5000.0 * 4.0;
                    self.formant_filter.process(mono, morph, res, p.sample_rate)
                }
                4 => self.ms20_filter.process(mono, cutoff, res, p.sample_rate),
                5 => {
                    // Map filter_mode (0-3) to morph (0.0-1.0)
                    let mode_val = match p.filter_mode {
                        FilterMode::Lowpass => 0.0,
                        FilterMode::Highpass => 1.0,
                        FilterMode::Bandpass => 2.0,
                        FilterMode::Notch => 3.0,
                    };
                    let morph = mode_val / 3.0;
                    self.sem_filter
                        .process(mono, cutoff, res, morph, p.sample_rate)
                }
                _ => self.filter.process(mono, cutoff, res, p.sample_rate),
            };

            // Per-voice distortion (after filter, before mix)
            let filtered = if p.per_voice_drive > 0.001 {
                fast_tanh(filtered * (1.0 + p.per_voice_drive))
            } else {
                filtered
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

            // Stereo output: preserve the L/R ratio the oscillator produced.
            //
            // The filter above runs on the mono sum — one filter instead of
            // two, and no risk of the two filter states drifting apart — which
            // throws the pan away, so it is reapplied here as a balance on the
            // filtered signal. `osc_is_stereo` is why this asks the oscillator
            // branch rather than just comparing the channels; see the comment
            // on that tuple.
            //
            // The gate used to read `has_unison`. That made this the unison
            // bank's path and discarded the granular engine's per-grain pan —
            // but only at one unison voice. Above one the gate was already true,
            // so a granular patch with a unison bank did pan, and that render is
            // byte-identical across this change. What was silently mono was the
            // *shipped default* of `unison_voices == 1`: there,
            // `grain_pan_spread` driven 0 → 1 over 96 quanta moved the render by
            // 6.7e-5 total absolute sample difference against an RMS of 6.4e-2 —
            // float rounding, not audio.
            //
            // **What this restores is a balance, not the original pair.** The
            // mid is exact — the two weights sum to 1, so `L + R` is the mono
            // signal whatever the pan — but the side is
            // `(l + r)·(|l| − |r|)/(|l| + |r|)`, which equals `l − r` only while
            // a single source occupies the pair. For the unison bank that is
            // never exactly true; for granular it holds while grains do not
            // overlap and degrades as they do. Measured with the filter removed:
            // 0.01% error at density 20 / 50 ms, 14.6% at 20 / 200 ms, 48.3% at
            // 100 / 500 ms — and the device panel reaches all of those. It is
            // still strictly better than the mono sum it replaces, which was
            // 100% wrong at every density. A faithful pair would need the filter
            // run twice.
            //
            // The mid, by contrast, **is** exact, and that is a property of the
            // gate rather than of the arithmetic. The divisor used to be
            // `.max(0.001)`, which is not a no-op: the condition above only
            // establishes `sum >= |osc_l - osc_r| > 0.0001`, ten times *under*
            // that floor, so a pair landing in the gap was divided by a number
            // larger than itself and its two weights summed to less than 1 —
            // silently attenuating the mono signal. It reads like a
            // near-silence guard and is not one, because `filtered` is the
            // **filter's** output, not the oscillator's: between grains the raw
            // pair collapses while the filter is still ringing, so the
            // attenuation lands on a ringing tail at a perfectly audible level.
            // On the shipped Breadcrumb Glitch patch — 15 ms grains at density
            // 80, i.e. a low duty cycle — the worst-hit samples sat at
            // -23.5 dBFS and moved by up to 76% of the local mid, a mid residue
            // 20.7x the bound this file's guard allows. It tracks grain duty
            // cycle, not level, which is why a probe at the default 50 ms /
            // density 20 never sees it.
            //
            // So the floor is gone and the sub-threshold case takes the centred
            // branch instead. `sum > MIN_BALANCE_SUM` is a division-safety
            // invariant rather than a behavioural branch: it is unreachable
            // while the condition beside it holds, since `|a| + |b| >= |a - b|`
            // puts `sum` above 0.0001 already. It is here so the division stays
            // safe on its own terms if that condition is ever loosened, and it
            // is deliberately far below the point where either weight would
            // round oddly.
            let sum = osc_l.abs() + osc_r.abs();
            if osc_is_stereo && (osc_l - osc_r).abs() > 0.0001 && sum > MIN_BALANCE_SUM {
                // Scale filtered output by original L/R balance
                left[i] += filtered * (osc_l.abs() / sum) * 2.0 * g;
                right[i] += filtered * (osc_r.abs() / sum) * 2.0 * g;
            } else {
                left[i] += filtered * g;
                right[i] += filtered * g;
            }
        }

        // Deactivate if envelope finished
        if !self.amp_env.is_active() && !self.stealing {
            self.active = false;
        }
    }
}
