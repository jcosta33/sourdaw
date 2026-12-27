//! MasterSynth parameter mapping.

use super::{MasterSynth, MAX_LAYERS};
use crate::params::{MASTER_GAIN, THRESHOLD_MAX_DB, THRESHOLD_MIN_DB};

impl MasterSynth {
    pub fn set_param(&mut self, name: &str, value: f32) {
        // Layer management params
        match name {
            "active_layer" => {
                self.active_layer = (value as usize).min(MAX_LAYERS - 1);
                return;
            }
            "num_layers" => {
                self.num_active_layers = (value as usize).clamp(1, MAX_LAYERS);
                return;
            }
            _ => {}
        }

        if Self::parameter_can_reveal_dsp_state(name) {
            self.wake_requested = true;
        }

        // Global effect params — handled at MasterSynth level
        match name {
            "reverb_type" => {
                self.reverb_type = (value as u8).min(1);
                return;
            }
            "reverb_mix" => {
                self.reverb_mix.set(value.clamp(0.0, 1.0));
                return;
            }
            "reverb_decay" => {
                self.reverb_decay.set(value.clamp(0.0, 0.99));
                return;
            }
            "eq_low_freq" => {
                self.eq_low_freq = value.clamp(20.0, 20000.0);
                self.eq.set_band(
                    0,
                    self.eq_low_freq,
                    self.eq_low_gain,
                    self.eq_low_q,
                    self.sample_rate,
                );
                return;
            }
            "eq_low_gain" => {
                self.eq_low_gain = value.clamp(-24.0, 24.0);
                self.eq.set_band(
                    0,
                    self.eq_low_freq,
                    self.eq_low_gain,
                    self.eq_low_q,
                    self.sample_rate,
                );
                return;
            }
            "eq_low_q" => {
                self.eq_low_q = value.clamp(0.1, 20.0);
                self.eq.set_band(
                    0,
                    self.eq_low_freq,
                    self.eq_low_gain,
                    self.eq_low_q,
                    self.sample_rate,
                );
                return;
            }
            "eq_mid_freq" => {
                self.eq_mid_freq = value.clamp(20.0, 20000.0);
                self.eq.set_band(
                    1,
                    self.eq_mid_freq,
                    self.eq_mid_gain,
                    self.eq_mid_q,
                    self.sample_rate,
                );
                return;
            }
            "eq_mid_gain" => {
                self.eq_mid_gain = value.clamp(-24.0, 24.0);
                self.eq.set_band(
                    1,
                    self.eq_mid_freq,
                    self.eq_mid_gain,
                    self.eq_mid_q,
                    self.sample_rate,
                );
                return;
            }
            "eq_mid_q" => {
                self.eq_mid_q = value.clamp(0.1, 20.0);
                self.eq.set_band(
                    1,
                    self.eq_mid_freq,
                    self.eq_mid_gain,
                    self.eq_mid_q,
                    self.sample_rate,
                );
                return;
            }
            "eq_high_freq" => {
                self.eq_high_freq = value.clamp(20.0, 20000.0);
                self.eq.set_band(
                    2,
                    self.eq_high_freq,
                    self.eq_high_gain,
                    self.eq_high_q,
                    self.sample_rate,
                );
                return;
            }
            "eq_high_gain" => {
                self.eq_high_gain = value.clamp(-24.0, 24.0);
                self.eq.set_band(
                    2,
                    self.eq_high_freq,
                    self.eq_high_gain,
                    self.eq_high_q,
                    self.sample_rate,
                );
                return;
            }
            "eq_high_q" => {
                self.eq_high_q = value.clamp(0.1, 20.0);
                self.eq.set_band(
                    2,
                    self.eq_high_freq,
                    self.eq_high_gain,
                    self.eq_high_q,
                    self.sample_rate,
                );
                return;
            }
            "delay_time" => {
                self.delay_time = value.clamp(10.0, 2000.0);
                return;
            }
            "delay_feedback" => {
                self.delay_feedback.set(value.clamp(0.0, 0.95));
                return;
            }
            "delay_mix" => {
                self.delay_mix.set(value.clamp(0.0, 1.0));
                return;
            }
            "chorus_rate" => {
                self.chorus_rate = value.clamp(0.1, 5.0);
                return;
            }
            "chorus_depth" => {
                self.chorus_depth = value.clamp(0.0, 1.0);
                return;
            }
            "chorus_mix" => {
                self.chorus_mix.set(value.clamp(0.0, 1.0));
                return;
            }
            "phaser_rate" => {
                self.phaser_rate = value.clamp(0.1, 5.0);
                return;
            }
            "phaser_depth" => {
                self.phaser_depth = value.clamp(0.0, 1.0);
                return;
            }
            "phaser_mix" => {
                self.phaser_mix.set(value.clamp(0.0, 1.0));
                return;
            }
            "dist_drive" => {
                self.dist_drive.set(value.clamp(0.0, 10.0));
                return;
            }
            "dist_tone" => {
                self.dist_tone = value.clamp(0.0, 1.0);
                return;
            }
            "dist_mix" => {
                self.dist_mix.set(value.clamp(0.0, 1.0));
                return;
            }
            "comp_threshold" => {
                self.comp_threshold = value.clamp(THRESHOLD_MIN_DB, THRESHOLD_MAX_DB);
                return;
            }
            "comp_ratio" => {
                self.comp_ratio = value.clamp(1.0, 20.0);
                return;
            }
            "comp_attack" => {
                self.comp_attack = value.clamp(0.1, 100.0);
                return;
            }
            "comp_release" => {
                self.comp_release = value.clamp(10.0, 1000.0);
                return;
            }
            "comp_mix" => {
                self.comp_mix.set(value.clamp(0.0, 1.0));
                return;
            }
            MASTER_GAIN => {
                self.master_gain.set(value.clamp(0.0, 2.0));
                return;
            }
            "stereo_width" => {
                self.stereo_width.set(value.clamp(0.0, 2.0));
                return;
            }
            _ => {}
        }

        // Everything else routes to the active layer
        self.layers[self.active_layer].set_param(name, value);
    }

    fn parameter_can_reveal_dsp_state(name: &str) -> bool {
        matches!(
            name,
            "reverb_type"
                | "reverb_mix"
                | "reverb_decay"
                | "eq_low_freq"
                | "eq_low_gain"
                | "eq_low_q"
                | "eq_mid_freq"
                | "eq_mid_gain"
                | "eq_mid_q"
                | "eq_high_freq"
                | "eq_high_gain"
                | "eq_high_q"
                | "delay_time"
                | "delay_feedback"
                | "delay_mix"
                | "chorus_rate"
                | "chorus_depth"
                | "chorus_mix"
                | "phaser_rate"
                | "phaser_depth"
                | "phaser_mix"
                | "dist_drive"
                | "dist_tone"
                | "dist_mix"
                | "comp_threshold"
                | "comp_ratio"
                | "comp_attack"
                | "comp_release"
                | "comp_mix"
                | MASTER_GAIN
                | "stereo_width"
        )
    }
}
