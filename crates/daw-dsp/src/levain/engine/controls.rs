use super::super::release::{DeferredRelease, MAX_DEFERRED};
use super::super::types::macro_time_scale;
use super::{LevainEngine, PendingStaggeredRelease, MAX_STAGGERED_RELEASES};
use crate::params::{ATTACK, MASTER_GAIN, RELEASE, TONE};

impl LevainEngine {
    pub fn handle_cc(&mut self, cc: u8, value: u8) {
        let was_pedal_held = self.expression.sustain_pedal;
        self.expression.handle_cc(cc, value);
        self.articulation.handle_cc(cc, value);

        // Update vibrato from CC2.
        if cc == 2 {
            self.expression.vibrato.set_depth_cc(value);
        }

        // Handle sustain pedal release: fire all deferred note-offs
        // with staggered timing to avoid coordinated stop.
        if cc == 64 && was_pedal_held && !self.expression.sustain_pedal {
            // Collect notes to release (can't borrow self mutably in the closure).
            let mut notes_to_release = [(DeferredRelease::EMPTY, 0u32); MAX_DEFERRED];
            let mut release_count = 0usize;
            self.pedal_deferred
                .release_pedal(self.sample_rate, |entry, stagger| {
                    if release_count < MAX_DEFERRED {
                        notes_to_release[release_count] = (entry, stagger);
                        release_count += 1;
                    }
                });
            // Audit F14: `stagger` used to be discarded (`_stagger`), so
            // every deferred note released in the same instant the pedal
            // lifted regardless of the timing `PedalDeferredRelease`
            // computed. A zero stagger (always the first note) still fires
            // synchronously; the rest queue into `pending_staggered_releases`
            // and fire from `process_block` once their delay elapses.
            for &(release, stagger) in notes_to_release.iter().take(release_count) {
                if stagger == 0 {
                    self.fire_deferred_release(release, 0);
                } else {
                    let delay = if self.render_quantum.prepared {
                        // The queue already counts from the quantum end.
                        // Staggers within its horizon become due at this span.
                        let delay = stagger.saturating_sub(self.render_quantum.remaining as u32);
                        self.render_quantum.pending_pedal_releases |= delay == 0;
                        delay
                    } else {
                        stagger
                    };
                    self.enqueue_staggered_release(release, delay);
                }
            }
        }
    }

    fn enqueue_staggered_release(&mut self, release: DeferredRelease, delay: u32) {
        if release.generation != 0 {
            for existing in
                self.pending_staggered_releases[..self.pending_staggered_count].iter_mut()
            {
                if existing.release.generation == release.generation {
                    existing.remaining_samples = delay;
                    return;
                }
            }
        }
        if self.pending_staggered_count < MAX_STAGGERED_RELEASES {
            self.pending_staggered_releases[self.pending_staggered_count] =
                PendingStaggeredRelease {
                    release,
                    remaining_samples: delay,
                };
            self.pending_staggered_count += 1;
        } else {
            self.fire_deferred_release(release, 0);
        }
    }

    // -----------------------------------------------------------------------
    // Parameter setting
    // -----------------------------------------------------------------------

    pub fn set_param(&mut self, name: &str, value: f32) {
        match name {
            // ── Master ───────────────────────────────────────────────
            MASTER_GAIN => self.master_gain = value.clamp(0.0, 2.0),

            // ── Humanization ─────────────────────────────────────────
            "humanize" | "humanize_amount" => self.humanizer.set_amount(value),
            "humanize_timing_max_ms" => self.humanizer.config.timing_max = value / 1000.0,
            "humanize_tuning_max_cents" => self.humanizer.config.tuning_max = value,
            "humanize_dynamic_max" => self.humanizer.config.dynamic_max = value.clamp(0.0, 1.0),
            "humanize_vibrato_var_max" => {
                self.humanizer.config.vibrato_var_max = value.clamp(0.0, 1.0)
            }

            // ── Articulation ─────────────────────────────────────────
            "current_articulation" => {
                self.articulation.current = value as u16;
                self.articulation.explicit = true;
            }

            // ── Legato ───────────────────────────────────────────────
            "legato_enabled" => self.legato.enabled = value > 0.5,
            "legato_adaptive_speed" => {
                // Not a separate flag currently — adaptive speed is always on when enabled
            }
            "legato_slow_threshold_ms" => self.legato.slow_threshold = (value / 1000.0).max(0.05),
            "legato_fast_threshold_ms" => self.legato.fast_threshold = (value / 1000.0).max(0.01),
            "legato_portamento_velocity_threshold" => {
                self.legato.portamento_velocity_threshold = (value as u8).clamp(0, 127)
            }

            // ── Expression / Vibrato ─────────────────────────────────
            "vibrato_depth" => self.expression.vibrato.set_depth_cc((value * 127.0) as u8),
            "expression_vibrato_depth_max" => self.expression.vibrato.set_depth_max(value),
            "expression_vibrato_rate_max" => self.expression.vibrato.set_rate_max(value),
            "expression_vibrato_rate_min" => self.expression.vibrato.set_rate_min(value),
            "expression_vibrato_onset_delay" => {
                self.expression.vibrato.onset_delay = value.clamp(0.0, 2.0)
            }
            "expression_dynamic_crossfade_time" => {
                self.expression
                    .crossfader
                    .set_crossfade_time(value.clamp(0.001, 2.0));
            }

            // ── Performance intelligence ─────────────────────────────
            "auto_divisi" => self.auto_divisi.enabled = value > 0.5,
            "auto_divisi_size" => self.auto_divisi.section_size = (value as u8).max(1),
            "auto_articulation" => self.auto_articulation.enabled = value > 0.5,
            "ensemble_timing" => self.ensemble_timing.enabled = value > 0.5,
            "attack_spread" => self.ensemble_timing.attack_spread_ms = value,
            "pitch_convergence" => self.ensemble_timing.initial_detune_cents = value,

            // ── Tone / Attack / Release (macro-mapped) ───────────────
            // All three take a 0..1 macro position whose centre, 0.5, is the
            // patch's own voicing — the panel's macro strip defaults them there
            // and resets them there, so a patch that never touches these knobs
            // renders exactly as it did before they existed.
            TONE => {
                for tone in self.tone.iter_mut() {
                    tone.set_position(value);
                }
            }
            ATTACK => {
                self.envelope_scaling.attack = macro_time_scale(value);
                self.voice_pool
                    .set_envelope_scaling(self.effective_envelope_scaling());
            }
            RELEASE => {
                self.envelope_scaling.release = macro_time_scale(value);
                self.voice_pool
                    .set_envelope_scaling(self.effective_envelope_scaling());
            }

            // ── Mic positions ─────────────────────────────────────────
            n if n.starts_with("mic_") => self.handle_mic_param(n, value),

            _ => {}
        }
    }

    fn handle_mic_param(&mut self, name: &str, value: f32) {
        // Parse "mic_N_param" format without allocating.
        let mut parts = name.splitn(4, '_');
        let _ = parts.next(); // "mic"
        let idx_str = match parts.next() {
            Some(s) => s,
            None => return,
        };
        let param = match parts.next() {
            Some(s) => s,
            None => return,
        };
        let mic_idx: usize = match idx_str.parse() {
            Ok(v) => v,
            Err(_) => return,
        };
        match param {
            "volume" => self.mic_mixer.set_mic_volume(mic_idx, value),
            "pan" => self.mic_mixer.set_mic_pan(mic_idx, value),
            "enabled" => self.set_mic_enabled(mic_idx, value > 0.5),
            _ => {}
        }
    }

    /// Switch a mic position on or off. A position's realism and tone stages
    /// are not fed while it is off, so switching it back on starts them from
    /// silence rather than from history left by signal long gone.
    fn set_mic_enabled(&mut self, mic: usize, enabled: bool) {
        let switching_on = enabled && !self.mic_mixer.is_enabled(mic);
        self.mic_mixer.set_mic_enabled(mic, enabled);
        if !switching_on {
            return;
        }
        if let (Some(realism), Some(tone)) = (self.realism.get_mut(mic), self.tone.get_mut(mic)) {
            realism.reset();
            tone.reset();
        }
    }
}
