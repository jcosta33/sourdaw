//! Single-sample stage-tap mirror of `GrinderEngine::process_block_inner`.

use super::engine::{soft_limit_sample, GrinderEngine, RoutingMode, SupportedPedalSlot};
use super::neural::{CapturePlacement, EngineMode};
use super::probe::ProbeSampleFrame;

impl GrinderEngine {
    pub(super) fn engine_mode_id(&self) -> &'static str {
        match self.neural.engine_mode() {
            EngineMode::Circuit => "circuit",
            EngineMode::Capture => "capture",
            EngineMode::Hybrid => "hybrid",
        }
    }

    pub(super) fn neural_placement_id(&self) -> &'static str {
        match self.neural.placement() {
            CapturePlacement::Amp => "amp",
            CapturePlacement::Rig => "rig",
        }
    }

    pub(super) fn pre_pedal_slots_in_order(&self) -> [(&'static str, bool); 4] {
        self.pre_pedal_order.map(|slot| match slot {
            SupportedPedalSlot::Compressor => ("compressor", self.pre_comp.is_enabled()),
            SupportedPedalSlot::Overdrive => ("overdrive", self.pre_od.is_enabled()),
            SupportedPedalSlot::Distortion => ("distortion", self.pre_dist.is_enabled()),
            SupportedPedalSlot::Fuzz => ("fuzz", self.pre_fuzz.is_enabled()),
        })
    }

    pub(super) fn process_probe_sample(&mut self, sample: f32) -> ProbeSampleFrame {
        if self.bypassed {
            return ProbeSampleFrame {
                input: sample,
                guitar: sample,
                pre_pedals: [sample; 4],
                preamp: sample,
                tone_stack: sample,
                neural_capture: 0.0,
                amp_blend: sample,
                power_amp: sample,
                cabinet: sample,
            };
        }

        let dry_left = sample;
        let dry_right = sample;
        let mut signal = (dry_left + dry_right) * 0.5;

        // Input conditioning
        signal = self.input_cond.process_sample(signal);
        let input_tap = signal;

        // Update input peak
        let in_peak = signal.abs();
        if in_peak.is_finite() && in_peak > self.input_peak {
            self.input_peak = in_peak;
        } else {
            self.input_peak *= self.meter_decay_coeff;
        }

        // Noise gate
        signal = self.gate.process_sample(signal);
        let guitar_tap = signal;
        if !signal.is_finite() {
            self.preamp_peak *= self.meter_decay_coeff;
            self.power_amp_peak *= self.meter_decay_coeff;
            self.output_peak *= self.meter_decay_coeff;
            self.output_gain.next_value();
            self.output_mix.next_value();
            self.clean_blend.next_value();
            let out = if !dry_left.is_finite() {
                dry_left
            } else {
                signal
            };
            return ProbeSampleFrame {
                input: input_tap,
                guitar: guitar_tap,
                pre_pedals: [guitar_tap; 4],
                preamp: 0.0,
                tone_stack: 0.0,
                neural_capture: 0.0,
                amp_blend: 0.0,
                power_amp: 0.0,
                cabinet: out,
            };
        }

        // Pre-amp pedals
        let mut pre_pedals = [0.0_f32; 4];
        for (slot_idx, pedal_slot) in self.pre_pedal_order.into_iter().enumerate() {
            signal = match pedal_slot {
                SupportedPedalSlot::Compressor => self.pre_comp.process_sample(signal),
                SupportedPedalSlot::Overdrive => self.pre_od.process_sample(signal),
                SupportedPedalSlot::Distortion => self.pre_dist.process_sample(signal),
                SupportedPedalSlot::Fuzz => self.pre_fuzz.process_sample(signal),
            };
            pre_pedals[slot_idx] = signal;
        }

        let amp_input = signal;
        let neural_mode = self.neural.engine_mode();
        let neural_mix = self.neural.mix();
        let neural_placement = self.neural.placement();

        let (preamp_tap, tone_stack_tap, circuit_amp) = if neural_mode == EngineMode::Capture {
            (0.0, 0.0, 0.0)
        } else {
            let circuit_preamp = self.preamp.process_sample(amp_input);
            let circuit_tone_stack = self.tone_stack.process_sample(circuit_preamp);
            (circuit_preamp, circuit_tone_stack, circuit_tone_stack)
        };
        let neural_capture = self.neural.process_capture(amp_input);

        let mut rig_capture_signal = None;
        signal = match (neural_mode, neural_placement) {
            (EngineMode::Circuit, _) => circuit_amp,
            (EngineMode::Capture, CapturePlacement::Amp) => neural_capture,
            (EngineMode::Capture, CapturePlacement::Rig) => {
                rig_capture_signal = Some(neural_capture);
                neural_capture
            }
            (EngineMode::Hybrid, CapturePlacement::Amp) => {
                circuit_amp * (1.0 - neural_mix) + neural_capture * neural_mix
            }
            (EngineMode::Hybrid, CapturePlacement::Rig) => {
                rig_capture_signal = Some(neural_capture);
                circuit_amp
            }
        };
        let amp_blend_tap = signal;

        let pre_peak = signal.abs();
        if pre_peak.is_finite() && pre_peak > self.preamp_peak {
            self.preamp_peak = pre_peak;
        } else {
            self.preamp_peak *= self.meter_decay_coeff;
        }

        let should_run_circuit_rig = !matches!(
            (neural_mode, neural_placement),
            (EngineMode::Capture, CapturePlacement::Rig)
        );
        let power_amp_tap = if should_run_circuit_rig {
            let primary_back_emf = self.speaker.back_emf();
            let primary_power = self
                .power_amp
                .process_sample(signal + primary_back_emf * 0.1);
            let primary_transformer = self.transformer.process_sample(primary_power);

            let dual_transformer = if self.routing_mode == RoutingMode::DualAmp {
                let dual_back_emf = self.dual_speaker.back_emf();
                let dual_power = self
                    .dual_power_amp
                    .process_sample(signal * 0.94 + dual_back_emf * 0.08);
                self.dual_transformer.process_sample(dual_power)
            } else {
                0.0
            };

            let pa_peak = primary_transformer.abs().max(dual_transformer.abs());
            if pa_peak.is_finite() && pa_peak > self.power_amp_peak {
                self.power_amp_peak = pa_peak;
            } else {
                self.power_amp_peak *= self.meter_decay_coeff;
            }

            signal = self.process_routed_cab_path(primary_transformer, dual_transformer);
            signal = self.process_supported_pedal_chain(signal, true);
            primary_transformer
        } else {
            self.power_amp_peak *= self.meter_decay_coeff;
            0.0
        };

        if neural_mode == EngineMode::Hybrid && neural_placement == CapturePlacement::Rig {
            if let Some(rig_capture) = rig_capture_signal {
                signal = signal * (1.0 - neural_mix) + rig_capture * neural_mix;
            }
        }

        self.fat_low_state += self.fat_low_coeff * (signal - self.fat_low_state);
        if self.fat_enabled {
            signal += self.fat_low_state * 0.22;
        }

        signal = self.output_dc_block.process_sample(signal);

        let og = self.output_gain.next_value();
        let mix = self.output_mix.next_value();
        let clean = self.clean_blend.next_value();

        signal *= og;

        let blended_left = signal * (1.0 - clean) + dry_left * clean;
        let mut out_left = dry_left * (1.0 - mix) + blended_left * mix;

        if self.limiter_enabled {
            out_left = soft_limit_sample(out_left, self.limiter_threshold);
        }

        let out_peak = out_left.abs();
        if out_peak.is_finite() && out_peak > self.output_peak {
            self.output_peak = out_peak;
        } else {
            self.output_peak *= self.meter_decay_coeff;
        }

        ProbeSampleFrame {
            input: input_tap,
            guitar: guitar_tap,
            pre_pedals,
            preamp: preamp_tap,
            tone_stack: tone_stack_tap,
            neural_capture,
            amp_blend: amp_blend_tap,
            power_amp: power_amp_tap,
            cabinet: out_left,
        }
    }
}
