use super::super::mic::MAX_MIC_POSITIONS;
use super::super::voice::VibratoSettings;
use super::{LevainEngine, PendingStaggeredRelease, RenderQuantum};

impl LevainEngine {
    // -----------------------------------------------------------------------
    // Audio processing
    // -----------------------------------------------------------------------

    /// Render one block through the existing native and unsegmented WASM cadence.
    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32], _midi: &[u8]) {
        let frames = left.len().min(right.len());
        self.advance_render_clock(frames);
        let quantum = self.prepare_quantum(frames, 0);
        self.render_samples(
            left,
            right,
            self.expression.current_expression_gain(),
            quantum.fallback_active,
        );
    }

    pub(in crate::levain) fn begin_render_quantum(&mut self, frames: usize) -> bool {
        if frames == 0 || self.render_quantum.remaining != 0 {
            return false;
        }
        self.render_quantum = RenderQuantum {
            remaining: frames,
            ..RenderQuantum::default()
        };
        true
    }

    pub(in crate::levain) fn process_render_span(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        let frames = left.len().min(right.len());
        let remaining = self.render_quantum.remaining;
        if frames == 0 || frames > remaining {
            return false;
        }

        if self.render_quantum.prepared {
            if self.render_quantum.pending_pedal_releases {
                self.advance_pedal_releases(0, remaining);
                self.render_quantum.pending_pedal_releases = false;
            }
            self.update_interior_controls();
        } else {
            self.render_quantum = self.prepare_quantum(remaining, remaining);
        }

        self.render_samples(
            left,
            right,
            self.expression.current_expression_gain(),
            self.render_quantum.fallback_active,
        );
        self.advance_render_clock(frames);
        self.render_quantum.remaining -= frames;
        if self.render_quantum.remaining == 0 {
            self.render_quantum.prepared = false;
        }
        true
    }

    fn prepare_quantum(&mut self, frames: usize, release_lookahead: usize) -> RenderQuantum {
        self.advance_pedal_releases(frames, release_lookahead);
        let cc1_start = self.expression.crossfader.current_cc1();
        let cc11_start = self.expression.cc11_gain.current;
        let quantum = RenderQuantum {
            remaining: frames,
            prepared: true,
            cc1_target: self.expression.crossfader.cc1_target(),
            cc11_value: self.expression.cc11,
            cc1_anchor: cc1_start,
            cc11_anchor: cc11_start,
            cc1_anchor_remaining: frames,
            cc11_anchor_remaining: frames,
            realism_cc1: cc1_start,
            vibrato: self.vibrato_settings(),
            fallback_active: self.fallback.active_count() > 0,
            pending_pedal_releases: false,
        };
        self.update_realism_expression(quantum.realism_cc1);
        for voice in &mut self.voice_pool.voices {
            voice.project_vibrato(quantum.vibrato, frames, self.sample_rate);
        }
        self.advance_expression_smoothers(frames);
        quantum
    }

    fn update_interior_controls(&mut self) {
        let cc1_target = self.expression.crossfader.cc1_target();
        let cc1_changed = cc1_target != self.render_quantum.cc1_target;
        let cc11_value = self.expression.cc11;
        let cc11_changed = cc11_value != self.render_quantum.cc11_value;
        let remaining = self.render_quantum.remaining;
        // A target that changes inside the quantum continues from the exact
        // state the elapsed frames reached: advance its anchor to this span
        // with the target that was in force, then carry the new target to the
        // quantum's end. The span keeps applying that end-of-quantum value, so
        // unrelated event spans add no smoothing step.
        if cc1_changed {
            let elapsed = self.render_quantum.cc1_anchor_remaining - remaining;
            let now = self.expression.crossfader.value_after(
                self.render_quantum.cc1_anchor,
                self.render_quantum.cc1_target,
                elapsed,
            );
            let end = self
                .expression
                .crossfader
                .value_after(now, cc1_target, remaining);
            self.expression.crossfader.reset_cc1_step(end);
            self.render_quantum.cc1_anchor = now;
            self.render_quantum.cc1_anchor_remaining = remaining;
            self.render_quantum.cc1_target = cc1_target;
            self.render_quantum.realism_cc1 = end;
            self.apply_dynamic_layer_gains(end);
        }
        if cc11_changed {
            let elapsed = self.render_quantum.cc11_anchor_remaining - remaining;
            let old_target = self.render_quantum.cc11_value as f32 / 127.0;
            let new_target = cc11_value as f32 / 127.0;
            let now = self.expression.cc11_gain.value_after(
                self.render_quantum.cc11_anchor,
                old_target,
                elapsed,
            );
            let end = self
                .expression
                .cc11_gain
                .value_after(now, new_target, remaining);
            self.expression.cc11_gain.current = end;
            self.render_quantum.cc11_anchor = now;
            self.render_quantum.cc11_anchor_remaining = remaining;
            self.render_quantum.cc11_value = cc11_value;
        }
        if cc1_changed || cc11_changed {
            self.update_realism_expression(self.render_quantum.realism_cc1);
        }

        let vibrato = self.vibrato_settings();
        if self.render_quantum.vibrato != vibrato {
            for voice in &mut self.voice_pool.voices {
                voice.reproject_vibrato(vibrato, self.render_quantum.remaining);
            }
            self.render_quantum.vibrato = vibrato;
        }
    }

    fn advance_render_clock(&mut self, frames: usize) {
        self.legato.advance(frames);
        self.release_tracker.advance(frames);
        self.elapsed_samples = self.elapsed_samples.wrapping_add(frames as u64);
    }

    fn advance_pedal_releases(&mut self, frames: usize, release_lookahead: usize) {
        // The existing pedal law fires a stagger at the head of the quantum
        // whose end reaches it. It measures release-layer gain at that end.
        let mut index = 0;
        while index < self.pending_staggered_count {
            let PendingStaggeredRelease {
                release,
                remaining_samples,
            } = self.pending_staggered_releases[index];
            if remaining_samples as usize <= frames {
                self.fire_deferred_release(release, release_lookahead);
                self.pending_staggered_count -= 1;
                self.pending_staggered_releases[index] =
                    self.pending_staggered_releases[self.pending_staggered_count];
            } else {
                self.pending_staggered_releases[index].remaining_samples =
                    remaining_samples - frames as u32;
                index += 1;
            }
        }
    }

    fn vibrato_settings(&self) -> VibratoSettings {
        VibratoSettings {
            depth_cents: self.expression.vibrato.depth_cents(),
            rate_hz: self.expression.vibrato.rate_hz(),
            onset_delay: self.expression.vibrato.onset_delay,
        }
    }

    fn update_realism_expression(&mut self, cc1: f32) {
        let cc11 = self.expression.cc11 as f32 / 127.0;
        for realism in &mut self.realism {
            realism.update_expression(cc1, cc11);
        }
    }

    /// Advance the CC11 volume and CC1 dynamic-crossfade smoothers over the
    /// `frames` a render quantum covers, then push the new CC1 position to
    /// every active voice. The smoothers' time constants are declared in
    /// seconds, so the step is over the quantum's frames rather than one
    /// per-sample step once per quantum.
    fn advance_expression_smoothers(&mut self, frames: usize) {
        self.expression.cc11_gain.advance(frames);
        let cc1 = self.expression.crossfader.advance(frames);
        self.apply_dynamic_layer_gains(cc1);
    }

    fn apply_dynamic_layer_gains(&mut self, cc1: f32) {
        for voice in &mut self.voice_pool.voices {
            if voice.layer_active {
                voice.update_dynamic_layer_gains(cc1);
            }
        }
    }

    pub(super) fn prepare_interior_voice(&mut self, index: usize) {
        if !self.render_quantum.prepared {
            return;
        }
        let voice = &mut self.voice_pool.voices[index];
        voice.project_vibrato(
            self.render_quantum.vibrato,
            self.render_quantum.remaining,
            self.sample_rate,
        );
        if voice.layer_active {
            voice.update_dynamic_layer_gains(self.expression.crossfader.current_cc1());
        }
    }

    fn render_samples(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        expr_gain: f32,
        fallback_active: bool,
    ) {
        let len = left.len().min(right.len());
        let mics = self.loaded_mics();
        // The fallback stands in for the sample content a load in flight will
        // bring, so it rides the first enabled position — the path the
        // selected layer sounded through before the per-mic mix. With every
        // position disabled (or none loaded) it stays on mic 0, where the
        // mixer keeps it silent with the rest of that chain.
        let fallback_mic = (0..mics)
            .find(|&mic| self.mic_mixer.is_enabled(mic))
            .unwrap_or(0);
        for i in 0..len {
            let mut mic_sums = [(0.0_f32, 0.0_f32); MAX_MIC_POSITIONS];

            let mut voices_active = fallback_active;
            // Count sounding voices on this frame, including a stolen tail,
            // while each fresh attack starts its realism on the sample clock.
            for voice in self.voice_pool.voices.iter_mut() {
                if !voice.active {
                    continue;
                }
                voices_active |= voice.is_sounding();
                if voice.take_realism_attack() {
                    for realism in self.realism.iter_mut() {
                        realism.note_on(voice.note);
                    }
                }
                let voice_mics = voice.tick(&self.sample_pool);
                for (sum, sample) in mic_sums[..mics].iter_mut().zip(voice_mics) {
                    sum.0 += sample.0;
                    sum.1 += sample.1;
                }
            }

            // Add fallback tone (armed while a load is in flight) to the
            // first enabled position's chain.
            let fallback = self.fallback.tick();
            mic_sums[fallback_mic].0 += fallback;
            mic_sums[fallback_mic].1 += fallback;

            let mut left_sample = 0.0_f32;
            let mut right_sample = 0.0_f32;
            let gain = expr_gain * self.master_gain;
            for (mic, &mic_sum) in mic_sums[..mics].iter().enumerate() {
                if !self.mic_mixer.is_enabled(mic) {
                    continue;
                }

                // Apply expression and master gain.
                let sample = (mic_sum.0 * gain, mic_sum.1 * gain);

                // Orchestral realism augmentation (body resonance, sympathetic
                // strings, bow/breath noise, frequency-dependent damping).
                let sample = self.realism[mic].tick(sample, voices_active);

                // Tone macro. Last stage before the mic mix, so it voices the
                // whole position — the sampled body and the realism layer's
                // bow, breath and air alike — rather than only the sample
                // content.
                let sample = self.tone[mic].tick_stereo(sample);

                let (l, r) = self.mic_mixer.place(mic, sample);
                left_sample += l;
                right_sample += r;
            }

            left[i] = left_sample;
            right[i] = right_sample;
        }
    }

    /// Get the number of currently active voices.
    pub fn active_voice_count(&self) -> usize {
        self.voice_pool.active_count() + self.fallback.active_count()
    }
}
