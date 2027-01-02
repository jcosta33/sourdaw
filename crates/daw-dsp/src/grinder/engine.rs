//! GrinderEngine — top-level amp simulator orchestrator.
//!
//! Signal flow: Input → Gate → Pre-Pedals → Preamp → Tone Stack →
//! Power Amp → Transformer → Cabinet → Speaker → Output

use super::cabinet::{CabinetConvolver, SpeakerModel};
use super::dc_block::DcBlocker;
use super::input::{InputConditioner, NoiseGate};
use super::neural::{CapturePlacement, EngineMode, NeuralCapture};
use super::oversample::StageOversampler2x;
use super::params::{
    get_automatable_param_index, linear_to_db, SmoothedParam, GRINDER_AUTOMATABLE_PARAM_CONTRACT,
    GRINDER_AUTOMATABLE_PARAM_COUNT,
};
use super::pedals::{CompressorPedal, DistortionPedal, FuzzPedal, OverdrivePedal};
use super::power_amp::PowerAmp;
use super::tone_stack::ToneStack;
use super::transformer::Transformer;
use super::triode::Preamp;
use crate::primitives::db_to_linear;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SupportedPedalSlot {
    Compressor,
    Overdrive,
    Distortion,
    Fuzz,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CabinetMode {
    Ir,
    Parametric,
    Both,
}

impl CabinetMode {
    fn from_index(index: u32) -> Self {
        match index {
            0 => Self::Ir,
            1 => Self::Parametric,
            _ => Self::Both,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RoutingMode {
    Serial,
    Parallel,
    WetDryWet,
    DualAmp,
}

impl RoutingMode {
    fn from_index(index: u32) -> Self {
        match index {
            1 => Self::Parallel,
            2 => Self::WetDryWet,
            3 => Self::DualAmp,
            _ => Self::Serial,
        }
    }
}

impl SupportedPedalSlot {
    fn index(self) -> usize {
        match self {
            Self::Compressor => 0,
            Self::Overdrive => 1,
            Self::Distortion => 2,
            Self::Fuzz => 3,
        }
    }
}

const DEFAULT_SUPPORTED_PEDAL_ORDER: [SupportedPedalSlot; 4] = [
    SupportedPedalSlot::Compressor,
    SupportedPedalSlot::Overdrive,
    SupportedPedalSlot::Distortion,
    SupportedPedalSlot::Fuzz,
];

#[allow(dead_code)]
pub struct GrinderEngine {
    sample_rate: f32,

    // Signal chain
    input_cond: InputConditioner,
    gate: NoiseGate,
    preamp: Preamp,
    tone_stack: ToneStack,
    power_amp: PowerAmp,
    dual_power_amp: PowerAmp,
    transformer: Transformer,
    dual_transformer: Transformer,
    cabinet: CabinetConvolver,
    dual_cabinet: CabinetConvolver,
    speaker: SpeakerModel,
    dual_speaker: SpeakerModel,
    neural: NeuralCapture,

    // Pedals
    pre_od: OverdrivePedal,
    pre_dist: DistortionPedal,
    pre_fuzz: FuzzPedal,
    pre_comp: CompressorPedal,

    post_od: OverdrivePedal,
    post_dist: DistortionPedal,
    post_fuzz: FuzzPedal,
    post_comp: CompressorPedal,
    pre_pedal_order: [SupportedPedalSlot; 4],
    pre_pedal_order_values: [f32; 4],
    post_pedal_order: [SupportedPedalSlot; 4],
    post_pedal_order_values: [f32; 4],

    // Output
    output_dc_block: DcBlocker,
    output_gain: SmoothedParam,
    output_mix: SmoothedParam,
    clean_blend: SmoothedParam,
    fat_enabled: bool,
    fat_low_state: f32,
    fat_low_coeff: f32,
    limiter_threshold: f32,
    limiter_enabled: bool,
    bypassed: bool,
    cab_enabled: bool,
    cabinet_mode: CabinetMode,
    routing_mode: RoutingMode,
    cab_ir_slot: u32,

    // Metering
    meter_decay_coeff: f32,
    input_peak: f32,
    preamp_peak: f32,
    power_amp_peak: f32,
    output_peak: f32,
}

impl GrinderEngine {
    /// Restore the constructor configuration for a control whose default cannot
    /// be represented by its ordinary numeric setter. Runtime history is retained.
    pub fn restore_parameter_default(&mut self, name: &str) -> bool {
        match name {
            "gateAttack" | "gateRelease" => self.gate.restore_parameter_default(name),
            "transformerDrive" | "transformerHysteresis" | "transformerLfSaturation" => {
                self.transformer.restore_parameter_default(name);
                self.dual_transformer.restore_parameter_default(name);
                true
            }
            "couplingCapCharge" => {
                self.preamp.restore_coupling_cap_default();
                true
            }
            _ => false,
        }
    }
    pub fn new(sample_rate: f32) -> Self {
        let mut cab = CabinetConvolver::new(sample_rate);
        cab.load_builtin(0); // Default 4x12 cabinet
        let mut dual_cab = CabinetConvolver::new(sample_rate);
        dual_cab.load_builtin(1);

        let meter_decay_coeff = (-1.0 / (sample_rate * 0.150)).exp();

        let mut engine = Self {
            sample_rate,
            input_cond: InputConditioner::new(sample_rate),
            gate: NoiseGate::new(sample_rate),
            preamp: Preamp::new(sample_rate),
            tone_stack: ToneStack::new(sample_rate),
            power_amp: PowerAmp::new(sample_rate),
            dual_power_amp: PowerAmp::new(sample_rate),
            transformer: Transformer::new(sample_rate),
            dual_transformer: Transformer::new(sample_rate),
            cabinet: cab,
            dual_cabinet: dual_cab,
            speaker: SpeakerModel::new(sample_rate),
            dual_speaker: SpeakerModel::new(sample_rate),
            neural: NeuralCapture::new(sample_rate),
            pre_od: OverdrivePedal::new(sample_rate),
            pre_dist: DistortionPedal::new(sample_rate),
            pre_fuzz: FuzzPedal::new(sample_rate),
            pre_comp: CompressorPedal::new(sample_rate),
            post_od: OverdrivePedal::new(sample_rate),
            post_dist: DistortionPedal::new(sample_rate),
            post_fuzz: FuzzPedal::new(sample_rate),
            post_comp: CompressorPedal::new(sample_rate),
            pre_pedal_order: DEFAULT_SUPPORTED_PEDAL_ORDER,
            pre_pedal_order_values: [0.0, 1.0, 2.0, 3.0],
            post_pedal_order: DEFAULT_SUPPORTED_PEDAL_ORDER,
            post_pedal_order_values: [0.0, 1.0, 2.0, 3.0],
            output_dc_block: DcBlocker::new(sample_rate),
            output_gain: SmoothedParam::new(1.0, 5.0, sample_rate),
            output_mix: SmoothedParam::new(1.0, 5.0, sample_rate),
            clean_blend: SmoothedParam::new(0.0, 5.0, sample_rate),
            fat_enabled: false,
            fat_low_state: 0.0,
            fat_low_coeff: (2.0 * std::f32::consts::PI * 180.0 / sample_rate).min(0.35),
            limiter_threshold: db_to_linear(-0.3),
            limiter_enabled: true,
            bypassed: false,
            cab_enabled: true,
            cabinet_mode: CabinetMode::Both,
            routing_mode: RoutingMode::Serial,
            cab_ir_slot: 0,
            meter_decay_coeff,
            input_peak: 0.0,
            preamp_peak: 0.0,
            power_amp_peak: 0.0,
            output_peak: 0.0,
        };
        engine.refresh_dual_branch_variation();
        engine
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        if !value.is_finite() {
            return;
        }
        if let Some(index) = get_automatable_param_index(name) {
            self.set_automatable_param(index, value);
            return;
        }

        match name {
            // Input
            "inputImpedance" | "inputMode" => self.input_cond.set_param(name, value),

            // Gate
            "gateEnabled" | "gateThreshold" | "gateAttack" | "gateRelease" => {
                self.gate.set_param(name, value)
            }

            // Preamp
            "channel" | "bright" | "tubeBias" | "tubeAge" | "millerCapacitance"
            | "gridConduction" | "couplingCapCharge" | "ampModel" => {
                self.preamp.set_param(name, value)
            }
            "fat" => self.fat_enabled = value > 0.5,

            // Tone stack
            "toneStackType" | "brightCap" => self.tone_stack.set_param(name, value),

            // Power amp
            "powerTubeType" | "rectifierType" | "sagAmount" | "sagRecovery" | "powerAmpBias" => {
                self.power_amp.set_param(name, value);
                self.dual_power_amp.set_param(name, value);
                self.refresh_dual_branch_variation();
            }

            // Transformer
            "transformerHysteresis" | "transformerLfSaturation" => {
                self.transformer.set_param(name, value);
                self.dual_transformer.set_param(name, value);
            }

            // Cabinet
            "cabType" => self.cabinet_mode = CabinetMode::from_index(value.round().max(0.0) as u32),
            "routingMode" => {
                let next = RoutingMode::from_index(value.round().max(0.0) as u32);
                // The dual chain only runs under DualAmp, so its state froze
                // at whatever the last DualAmp sample left behind. Clear it on
                // entry or that stale energy replays as a pop.
                if next == RoutingMode::DualAmp && self.routing_mode != RoutingMode::DualAmp {
                    self.dual_power_amp.reset();
                    self.dual_transformer.reset();
                    self.dual_speaker.reset();
                    self.dual_cabinet.reset();
                }
                self.routing_mode = next;
            }
            "cabIrSlot" => {
                self.cab_ir_slot = value.round().max(0.0) as u32;
                self.cabinet.load_builtin(self.cab_ir_slot);
                self.refresh_dual_branch_variation();
            }
            "cabEnabled" => {
                let enabled = value > 0.5;
                self.cab_enabled = enabled;
                self.cabinet.set_enabled(enabled);
                self.dual_cabinet.set_enabled(enabled);
                // The parametric speaker is a cabinet stage too: without this
                // the toggle is inaudible in Parametric and Both cab modes.
                self.speaker.set_enabled(enabled);
                self.dual_speaker.set_enabled(enabled);
            }
            "mic1Enabled" | "mic1Gain" | "mic1PositionX" | "mic1PositionY" | "mic1Distance"
            | "mic2Enabled" | "mic2Gain" | "mic2PositionX" | "mic2PositionY" | "mic2Distance"
            | "micBlend" | "roomAmount" => {
                self.cabinet.set_param(name, value);
                self.dual_cabinet.set_param(name, value);
            }
            "cabResonanceFreq" | "cabResonanceQ" | "cabDamping" | "cabOpenBack" | "coneBreakup"
            | "backEmf" => {
                self.speaker.set_param(name, value);
                self.dual_speaker.set_param(name, value);
            }

            // Neural
            "engineMode" => {
                let was_capture = self.neural.engine_mode() == EngineMode::Capture;
                self.neural.set_param(name, value);
                // Capture mode skips the circuit preamp and tone stack, so
                // their filter state froze on entry. Clear it when the circuit
                // path comes back or the stale memory replays as a pop.
                if was_capture && self.neural.engine_mode() != EngineMode::Capture {
                    self.preamp.reset();
                    self.tone_stack.reset();
                }
            }
            "neuralEnabled" | "neuralPlacement" | "neuralMix" | "neuralTier"
            | "neuralCpuBudget" | "neuralModelSlot" | "neuralModelMode" => {
                self.neural.set_param(name, value);
            }

            // Imported/custom neural-capture profile, including the indexed
            // neuralCustomConvWeight{layer}_{idx} family parsed inside
            // NeuralCapture. These used to fall into the pedal-prefix `_` arm
            // and were silently discarded, killing the whole custom-profile
            // (capture import) feature end-to-end.
            name if name.starts_with("neuralCustom") => self.neural.set_param(name, value),

            // Supported pedal ordering
            "preCompressorOrder"
            | "preOverdriveOrder"
            | "preDistortionOrder"
            | "preFuzzOrder"
            | "postCompressorOrder"
            | "postOverdriveOrder"
            | "postDistortionOrder"
            | "postFuzzOrder" => self.set_supported_pedal_order(name, value),

            // Output
            "outputMix" => self.output_mix.set_target(value),
            "cleanBlend" => self.clean_blend.set_target(value),
            "limiterEnabled" => self.limiter_enabled = value > 0.5,
            "limiterThreshold" => self.limiter_threshold = db_to_linear(value),
            "bypass" => self.bypassed = value > 0.5,

            _ => {
                if let Some(pedal_param) = name.strip_prefix("preCompressor") {
                    if let Some(mapped) = map_prefixed_pedal_param(pedal_param) {
                        self.pre_comp.set_param(mapped, value);
                    }
                } else if let Some(pedal_param) = name.strip_prefix("preOverdrive") {
                    if let Some(mapped) = map_prefixed_pedal_param(pedal_param) {
                        self.pre_od.set_param(mapped, value);
                    }
                } else if let Some(pedal_param) = name.strip_prefix("preDistortion") {
                    if let Some(mapped) = map_prefixed_pedal_param(pedal_param) {
                        self.pre_dist.set_param(mapped, value);
                    }
                } else if let Some(pedal_param) = name.strip_prefix("preFuzz") {
                    if let Some(mapped) = map_prefixed_pedal_param(pedal_param) {
                        self.pre_fuzz.set_param(mapped, value);
                    }
                } else if let Some(pedal_param) = name.strip_prefix("postCompressor") {
                    if let Some(mapped) = map_prefixed_pedal_param(pedal_param) {
                        self.post_comp.set_param(mapped, value);
                    }
                } else if let Some(pedal_param) = name.strip_prefix("postOverdrive") {
                    if let Some(mapped) = map_prefixed_pedal_param(pedal_param) {
                        self.post_od.set_param(mapped, value);
                    }
                } else if let Some(pedal_param) = name.strip_prefix("postDistortion") {
                    if let Some(mapped) = map_prefixed_pedal_param(pedal_param) {
                        self.post_dist.set_param(mapped, value);
                    }
                } else if let Some(pedal_param) = name.strip_prefix("postFuzz") {
                    if let Some(mapped) = map_prefixed_pedal_param(pedal_param) {
                        self.post_fuzz.set_param(mapped, value);
                    }
                }
            }
        }
    }

    fn set_automatable_param(&mut self, index: usize, value: f32) {
        let Some(value) = GRINDER_AUTOMATABLE_PARAM_CONTRACT
            .get(index)
            .and_then(|param| param.clamp(value))
        else {
            return;
        };

        match index {
            0 => self.preamp.set_param("gain", value),
            1 => self.tone_stack.set_param("bass", value),
            2 => self.tone_stack.set_param("mid", value),
            3 => self.tone_stack.set_param("treble", value),
            4 => {
                self.power_amp.set_param("presence", value);
                self.dual_power_amp.set_param("presence", value);
            }
            5 => {
                self.power_amp.set_param("resonance", value);
                self.dual_power_amp.set_param("resonance", value);
            }
            6 => {
                self.power_amp.set_param("master", value);
                self.dual_power_amp.set_param("master", value);
            }
            7 => self.input_cond.set_param("inputGain", value),
            8 => self.output_gain.set_target(db_to_linear(value)),
            9 => {
                self.transformer.set_param("transformerDrive", value);
                self.dual_transformer.set_param("transformerDrive", value);
            }
            10 => {
                self.power_amp.set_param("negFeedback", value);
                self.dual_power_amp.set_param("negFeedback", value);
            }
            _ => {}
        }
    }

    fn apply_automatable_constants(&mut self, automation: &[f32], stride: usize) {
        for index in 0..GRINDER_AUTOMATABLE_PARAM_COUNT {
            if automation.get(index).copied().unwrap_or_default() != 1.0 {
                continue;
            }
            let value_index = GRINDER_AUTOMATABLE_PARAM_COUNT + index * stride;
            if let Some(value) = automation.get(value_index).copied() {
                self.set_automatable_param(index, value);
            }
        }
    }

    fn apply_automatable_frame(&mut self, automation: &[f32], stride: usize, frame: usize) {
        for index in 0..GRINDER_AUTOMATABLE_PARAM_COUNT {
            let value_count = automation.get(index).copied().unwrap_or_default() as usize;
            if value_count <= 1 || frame >= value_count {
                continue;
            }
            let value_index = GRINDER_AUTOMATABLE_PARAM_COUNT + index * stride + frame;
            if let Some(value) = automation.get(value_index).copied() {
                self.set_automatable_param(index, value);
            }
        }
    }

    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32]) {
        self.process_block_inner(left, right, &[], 0);
    }

    pub fn process_block_automated(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        automation: &[f32],
        stride: usize,
    ) {
        self.process_block_inner(left, right, automation, stride);
    }

    fn process_block_inner(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        automation: &[f32],
        stride: usize,
    ) {
        let has_automation = !automation.is_empty() && stride > 0;
        if has_automation {
            self.apply_automatable_constants(automation, stride);
        }

        if self.bypassed {
            if has_automation {
                let last_frame = left.len().min(right.len()).saturating_sub(1);
                self.apply_automatable_frame(automation, stride, last_frame);
            }
            return;
        }

        let len = left.len().min(right.len());

        for i in 0..len {
            if has_automation {
                self.apply_automatable_frame(automation, stride, i);
            }
            // Mono processing (guitar is typically mono until cab/effects)
            // The wet path is a mono sum, but the dry paths are per channel:
            // at a fully dry mix or clean blend each output must carry its own
            // input, not the left channel duplicated. Identical L/R inputs
            // reproduce the previous scalar math bit for bit.
            let dry_left = left[i];
            let dry_right = right[i];
            let mut signal = (dry_left + dry_right) * 0.5;

            // Input conditioning
            signal = self.input_cond.process_sample(signal);

            // Update input peak
            let in_peak = signal.abs();
            if in_peak.is_finite() && in_peak > self.input_peak {
                self.input_peak = in_peak;
            } else {
                self.input_peak *= self.meter_decay_coeff;
            }

            // Noise gate
            signal = self.gate.process_sample(signal);
            if !signal.is_finite() {
                self.preamp_peak *= self.meter_decay_coeff;
                self.power_amp_peak *= self.meter_decay_coeff;
                self.output_peak *= self.meter_decay_coeff;
                self.output_gain.next_value();
                self.output_mix.next_value();
                self.clean_blend.next_value();
                left[i] = if !dry_left.is_finite() {
                    dry_left
                } else {
                    signal
                };
                right[i] = if !dry_right.is_finite() {
                    dry_right
                } else {
                    signal
                };
                continue;
            }

            // Pre-amp pedals
            signal = self.process_supported_pedal_chain(signal, false);

            let amp_input = signal;
            let neural_mode = self.neural.engine_mode();
            let neural_mix = self.neural.mix();
            let neural_placement = self.neural.placement();

            // The circuit preamp and tone stack only reach the output in
            // Circuit and Hybrid modes. Capture mode replaces them outright,
            // so running them there is pure audio-thread cost for a value the
            // selector below discards.
            let circuit_amp = if neural_mode == EngineMode::Capture {
                0.0
            } else {
                let circuit_preamp = self.preamp.process_sample(amp_input);
                self.tone_stack.process_sample(circuit_preamp)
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
            if should_run_circuit_rig {
                let primary_back_emf = self.speaker.back_emf();
                let primary_power = self
                    .power_amp
                    .process_sample(signal + primary_back_emf * 0.1);
                let primary_transformer = self.transformer.process_sample(primary_power);

                // Only DualAmp routing reads the second amp chain. Every other
                // routing mode used to run a whole extra power amp and output
                // transformer per sample and throw the result away.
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

                // Post-amp pedals
                signal = self.process_supported_pedal_chain(signal, true);
            } else {
                self.power_amp_peak *= self.meter_decay_coeff;
            }

            if neural_mode == EngineMode::Hybrid && neural_placement == CapturePlacement::Rig {
                if let Some(rig_capture) = rig_capture_signal {
                    signal = signal * (1.0 - neural_mix) + rig_capture * neural_mix;
                }
            }

            // Fat is final output voicing, not extra drive into one engine
            // branch. Apply it after circuit/capture selection and blending so
            // the same reachable control works in Circuit, Capture, and Hybrid.
            self.fat_low_state += self.fat_low_coeff * (signal - self.fat_low_state);
            if self.fat_enabled {
                signal += self.fat_low_state * 0.22;
            }

            signal = self.output_dc_block.process_sample(signal);

            // Output processing
            let og = self.output_gain.next_value();
            let mix = self.output_mix.next_value();
            let clean = self.clean_blend.next_value();

            signal *= og;

            // Clean blend (DI blending)
            let blended_left = signal * (1.0 - clean) + dry_left * clean;
            let blended_right = signal * (1.0 - clean) + dry_right * clean;

            // Wet/dry mix
            let mut out_left = dry_left * (1.0 - mix) + blended_left * mix;
            let mut out_right = dry_right * (1.0 - mix) + blended_right * mix;

            // Safety limiter
            if self.limiter_enabled {
                out_left = soft_limit_sample(out_left, self.limiter_threshold);
                out_right = soft_limit_sample(out_right, self.limiter_threshold);
            }

            left[i] = out_left;
            right[i] = out_right;

            // Update output peak
            let out_peak = out_left.abs().max(out_right.abs());
            if out_peak.is_finite() && out_peak > self.output_peak {
                self.output_peak = out_peak;
            } else {
                self.output_peak *= self.meter_decay_coeff;
            }
        }
    }

    /// Run the plucked test note through a fresh reset of this engine's stages
    /// and return two steady-state periods plus stage levels.
    /// Control-path only: never call on the audio thread.
    pub fn probe_stages(&mut self) -> super::probe::GrinderStageProbeResult {
        super::probe::run_stage_probe(self)
    }

    pub(super) fn sample_rate(&self) -> f32 {
        self.sample_rate
    }

    pub(super) fn is_bypassed(&self) -> bool {
        self.bypassed
    }

    pub(super) fn is_cab_enabled(&self) -> bool {
        self.cab_enabled
    }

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

    pub(super) fn process_probe_sample(&mut self, sample: f32) -> super::probe::ProbeSampleFrame {
        if self.bypassed {
            return super::probe::ProbeSampleFrame {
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
            return super::probe::ProbeSampleFrame {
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

        super::probe::ProbeSampleFrame {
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

    /// Clear every stage's runtime state. Parameters and routing survive;
    /// filter memories, envelopes, ring buffers and meters do not — so a
    /// relocated playhead does not inherit the tail of the previous position.
    pub fn reset(&mut self) {
        self.input_cond.reset();
        self.gate.reset();
        self.preamp.reset();
        self.tone_stack.reset();
        self.power_amp.reset();
        self.dual_power_amp.reset();
        self.transformer.reset();
        self.dual_transformer.reset();
        self.cabinet.reset();
        self.dual_cabinet.reset();
        self.speaker.reset();
        self.dual_speaker.reset();
        self.neural.reset();

        self.pre_od.reset();
        self.pre_dist.reset();
        self.pre_fuzz.reset();
        self.pre_comp.reset();
        self.post_od.reset();
        self.post_dist.reset();
        self.post_fuzz.reset();
        self.post_comp.reset();

        self.output_dc_block.reset();
        self.fat_low_state = 0.0;
        self.input_peak = 0.0;
        self.preamp_peak = 0.0;
        self.power_amp_peak = 0.0;
        self.output_peak = 0.0;
    }

    pub fn input_db(&self) -> f32 {
        linear_to_db(self.input_peak)
    }
    pub fn preamp_db(&self) -> f32 {
        linear_to_db(self.preamp_peak)
    }
    pub fn power_amp_db(&self) -> f32 {
        linear_to_db(self.power_amp_peak)
    }
    pub fn output_db(&self) -> f32 {
        linear_to_db(self.output_peak)
    }
    pub fn sag_voltage(&self) -> f32 {
        self.power_amp.sag_voltage()
    }
    pub fn latency_samples(&self) -> u32 {
        let mut delay = self.neural.latency_samples() as f32;
        let neural_mode = self.neural.engine_mode();
        let neural_placement = self.neural.placement();

        // Preamp oversamplers (Clean = 1, Crunch = 2, Lead = 3 stages @ 6.5 samples each)
        // run in Circuit and Hybrid modes. Capture mode bypasses the circuit preamp entirely.
        if neural_mode != EngineMode::Capture {
            delay += self.preamp.latency_samples();
        }

        // Power amp oversampler (6.5 samples) runs unless Capture mode is placed at Rig,
        // which bypasses the circuit power amp and cab path.
        let should_run_circuit_rig = !matches!(
            (neural_mode, neural_placement),
            (EngineMode::Capture, CapturePlacement::Rig)
        );
        if should_run_circuit_rig {
            delay += StageOversampler2x::GROUP_DELAY_SAMPLES;
        }

        delay.round() as u32
    }
    pub fn gate_open(&self) -> f32 {
        self.gate.gain()
    }
    pub fn gate_envelope_db(&self) -> f32 {
        self.gate.envelope_db()
    }
    pub fn neural_cpu_percent(&self) -> f32 {
        self.neural.cpu_percent()
    }
    pub fn neural_warmup_progress(&self) -> f32 {
        self.neural.warmup_progress()
    }
    /// Load a real .nam capture into the neural stage. Control-path only:
    /// parsing and prewarming allocate, so this must never run inside the
    /// render callback.
    pub fn load_neural_model(&mut self, json: &str) -> Result<(), super::nam::NamModelError> {
        self.neural.load_model_json(json)
    }
    #[cfg(not(target_arch = "wasm32"))]
    pub fn swap_native_neural_model(
        &mut self,
        model: Option<super::nam::native_admission::NativePreparedNam>,
    ) -> Option<super::nam::native_admission::NativePreparedNam> {
        self.neural.swap_native_model(model)
    }
    #[cfg(not(target_arch = "wasm32"))]
    pub fn native_neural_model(&self) -> Option<&super::nam::native_admission::NativePreparedNam> {
        self.neural.native_model()
    }
    pub fn has_loaded_neural_model(&self) -> bool {
        self.neural.has_loaded_model()
    }

    fn set_supported_pedal_order(&mut self, name: &str, value: f32) {
        let Some((is_post, pedal_slot)) = map_supported_pedal_order_param(name) else {
            return;
        };

        let order_values = if is_post {
            &mut self.post_pedal_order_values
        } else {
            &mut self.pre_pedal_order_values
        };
        order_values[pedal_slot.index()] = value.clamp(0.0, 3.0);

        let rebuilt_order = rebuild_supported_pedal_order(*order_values);
        if is_post {
            self.post_pedal_order = rebuilt_order;
        } else {
            self.pre_pedal_order = rebuilt_order;
        }
    }

    fn process_supported_pedal_chain(&mut self, mut signal: f32, is_post: bool) -> f32 {
        let pedal_order = if is_post {
            self.post_pedal_order
        } else {
            self.pre_pedal_order
        };

        for pedal_slot in pedal_order {
            signal = match (is_post, pedal_slot) {
                (false, SupportedPedalSlot::Compressor) => self.pre_comp.process_sample(signal),
                (false, SupportedPedalSlot::Overdrive) => self.pre_od.process_sample(signal),
                (false, SupportedPedalSlot::Distortion) => self.pre_dist.process_sample(signal),
                (false, SupportedPedalSlot::Fuzz) => self.pre_fuzz.process_sample(signal),
                (true, SupportedPedalSlot::Compressor) => self.post_comp.process_sample(signal),
                (true, SupportedPedalSlot::Overdrive) => self.post_od.process_sample(signal),
                (true, SupportedPedalSlot::Distortion) => self.post_dist.process_sample(signal),
                (true, SupportedPedalSlot::Fuzz) => self.post_fuzz.process_sample(signal),
            };
        }

        signal
    }

    fn refresh_dual_branch_variation(&mut self) {
        let alternate_power_tube = match self.cab_ir_slot % 3 {
            0 => 1.0,
            1 => 2.0,
            _ => 0.0,
        };
        self.dual_power_amp
            .set_param("powerTubeType", alternate_power_tube);
        self.dual_cabinet.load_builtin((self.cab_ir_slot + 1) % 3);
    }

    fn process_routed_cab_path(&mut self, primary_transformer: f32, dual_transformer: f32) -> f32 {
        match self.routing_mode {
            RoutingMode::Serial => self.process_selected_cab_path(primary_transformer, false),
            RoutingMode::Parallel => match self.cabinet_mode {
                CabinetMode::Ir => {
                    let ir = self.process_ir_branch(primary_transformer, false);
                    ir * 0.72 + primary_transformer * 0.28
                }
                CabinetMode::Parametric => {
                    let parametric = self.process_parametric_branch(primary_transformer, false);
                    parametric * 0.72 + primary_transformer * 0.28
                }
                CabinetMode::Both => {
                    let ir = self.process_ir_branch(primary_transformer, false);
                    let parametric = self.process_parametric_branch(primary_transformer, false);
                    ir * 0.52 + parametric * 0.48
                }
            },
            RoutingMode::WetDryWet => match self.cabinet_mode {
                CabinetMode::Ir => {
                    let ir = self.process_ir_branch(primary_transformer, false);
                    primary_transformer * 0.22 + ir * 0.78
                }
                CabinetMode::Parametric => {
                    let parametric = self.process_parametric_branch(primary_transformer, false);
                    primary_transformer * 0.22 + parametric * 0.78
                }
                CabinetMode::Both => {
                    let ir = self.process_ir_branch(primary_transformer, false);
                    let parametric = self.process_parametric_branch(primary_transformer, false);
                    primary_transformer * 0.18 + ir * 0.41 + parametric * 0.41
                }
            },
            RoutingMode::DualAmp => {
                let primary = self.process_selected_cab_path(primary_transformer, false);
                let secondary = self.process_selected_cab_path(dual_transformer, true);
                primary * 0.58 + secondary * 0.42
            }
        }
    }

    fn process_selected_cab_path(&mut self, input: f32, use_dual: bool) -> f32 {
        match self.cabinet_mode {
            CabinetMode::Ir => self.process_ir_branch(input, use_dual),
            CabinetMode::Parametric => self.process_parametric_branch(input, use_dual),
            CabinetMode::Both => {
                let ir = self.process_ir_branch(input, use_dual);
                self.process_parametric_branch(ir, use_dual)
            }
        }
    }

    fn process_ir_branch(&mut self, input: f32, use_dual: bool) -> f32 {
        if use_dual {
            self.dual_cabinet.process_sample(input)
        } else {
            self.cabinet.process_sample(input)
        }
    }

    fn process_parametric_branch(&mut self, input: f32, use_dual: bool) -> f32 {
        if use_dual {
            self.dual_speaker.process_sample(input)
        } else {
            self.speaker.process_sample(input)
        }
    }
}

#[cfg(test)]
mod restore_default_tests {
    use super::GrinderEngine;

    #[test]
    fn restored_configuration_matches_same_history_in_dual_amp_mode() {
        let mut reference = GrinderEngine::new(48_000.0);
        let mut restored = GrinderEngine::new(48_000.0);
        for engine in [&mut reference, &mut restored] {
            engine.set_param("routingMode", 3.0);
            engine.set_param("gateEnabled", 1.0);
            let mut left = [0.2; 64];
            let mut right = [0.2; 64];
            engine.process_block(&mut left, &mut right);
        }
        for (name, value) in [
            ("gateAttack", 2.0),
            ("gateRelease", 120.0),
            ("transformerDrive", 0.3),
            ("transformerHysteresis", 0.3),
            ("transformerLfSaturation", 0.3),
            ("couplingCapCharge", 0.5),
        ] {
            restored.set_param(name, value);
            assert!(restored.restore_parameter_default(name));
        }
        let mut expected_left = [0.1; 64];
        let mut expected_right = [0.1; 64];
        let mut actual_left = expected_left;
        let mut actual_right = expected_right;
        reference.process_block(&mut expected_left, &mut expected_right);
        restored.process_block(&mut actual_left, &mut actual_right);
        assert_eq!(actual_left, expected_left);
        assert_eq!(actual_right, expected_right);
    }
}

fn soft_limit_sample(input: f32, threshold: f32) -> f32 {
    if !input.is_finite() {
        return input;
    }
    let threshold = threshold.clamp(1.0e-4, 0.999);
    let abs_input = input.abs();
    if abs_input <= threshold {
        return input;
    }

    let sign = input.signum();
    let excess = (abs_input - threshold) / (1.0 - threshold).max(1.0e-4);
    let compressed = threshold + (1.0 - (-2.5 * excess).exp()) * (1.0 - threshold);
    sign * compressed.min(1.0)
}

fn map_prefixed_pedal_param(name: &str) -> Option<&'static str> {
    match name {
        "Enabled" => Some("enabled"),
        "Drive" => Some("drive"),
        "Tone" => Some("tone"),
        "Level" => Some("level"),
        "Threshold" => Some("threshold"),
        "Ratio" => Some("ratio"),
        "Attack" => Some("attack"),
        "Release" => Some("release"),
        "Fuzz" => Some("fuzz"),
        _ => None,
    }
}

fn map_supported_pedal_order_param(name: &str) -> Option<(bool, SupportedPedalSlot)> {
    match name {
        "preCompressorOrder" => Some((false, SupportedPedalSlot::Compressor)),
        "preOverdriveOrder" => Some((false, SupportedPedalSlot::Overdrive)),
        "preDistortionOrder" => Some((false, SupportedPedalSlot::Distortion)),
        "preFuzzOrder" => Some((false, SupportedPedalSlot::Fuzz)),
        "postCompressorOrder" => Some((true, SupportedPedalSlot::Compressor)),
        "postOverdriveOrder" => Some((true, SupportedPedalSlot::Overdrive)),
        "postDistortionOrder" => Some((true, SupportedPedalSlot::Distortion)),
        "postFuzzOrder" => Some((true, SupportedPedalSlot::Fuzz)),
        _ => None,
    }
}

fn rebuild_supported_pedal_order(order_values: [f32; 4]) -> [SupportedPedalSlot; 4] {
    let mut ordered = [
        (
            SupportedPedalSlot::Compressor,
            order_values[SupportedPedalSlot::Compressor.index()],
            0_usize,
        ),
        (
            SupportedPedalSlot::Overdrive,
            order_values[SupportedPedalSlot::Overdrive.index()],
            1_usize,
        ),
        (
            SupportedPedalSlot::Distortion,
            order_values[SupportedPedalSlot::Distortion.index()],
            2_usize,
        ),
        (
            SupportedPedalSlot::Fuzz,
            order_values[SupportedPedalSlot::Fuzz.index()],
            3_usize,
        ),
    ];
    ordered.sort_by(|left, right| left.1.total_cmp(&right.1).then(left.2.cmp(&right.2)));
    ordered.map(|(slot, _, _)| slot)
}

#[cfg(test)]
mod tests {
    use super::{linear_to_db, rebuild_supported_pedal_order, GrinderEngine, SupportedPedalSlot};

    fn average_abs_output_for_channel(channel: u32, gain: f32) -> f32 {
        let mut engine = GrinderEngine::new(48_000.0);
        engine.set_param("channel", channel as f32);
        engine.set_param("gain", gain);
        engine.set_param("master", 6.0);

        let total = 4096;
        let mut left = vec![0.0_f32; total];
        let mut right = vec![0.0_f32; total];

        for n in 0..total {
            let phase = (n as f32 * 2.0 * std::f32::consts::PI * 220.0) / 48_000.0;
            let sample = phase.sin() * 0.15;
            left[n] = sample;
            right[n] = sample;
        }

        engine.process_block(&mut left, &mut right);

        left.iter().map(|sample| sample.abs()).sum::<f32>() / total as f32
    }

    fn average_abs_output_for_silence(power_tube_type: f32) -> f32 {
        let mut engine = GrinderEngine::new(48_000.0);
        engine.set_param("powerTubeType", power_tube_type);
        engine.set_param("channel", 2.0);
        engine.set_param("gain", 8.0);
        engine.set_param("master", 6.0);

        let total = 4096;
        let mut left = vec![0.0_f32; total];
        let mut right = vec![0.0_f32; total];

        engine.process_block(&mut left, &mut right);

        left.iter().map(|sample| sample.abs()).sum::<f32>() / total as f32
    }

    #[test]
    fn crunch_channel_is_not_effectively_muted() {
        let clean = average_abs_output_for_channel(0, 4.0);
        let crunch = average_abs_output_for_channel(1, 6.0);

        assert!(clean > 1.0e-3, "clean channel should produce output");
        assert!(
            crunch > clean * 0.25,
            "crunch channel should remain in a usable loudness range (clean={clean}, crunch={crunch})"
        );
    }

    #[test]
    fn lead_channel_is_not_effectively_muted() {
        let clean = average_abs_output_for_channel(0, 4.0);
        let lead = average_abs_output_for_channel(2, 8.0);

        assert!(clean > 1.0e-3, "clean channel should produce output");
        assert!(
            lead > clean * 0.25,
            "lead channel should remain in a usable loudness range (clean={clean}, lead={lead})"
        );
    }

    #[test]
    fn silence_does_not_self_oscillate_across_power_tube_types() {
        let six_l6 = average_abs_output_for_silence(0.0);
        let el34 = average_abs_output_for_silence(1.0);
        let el84 = average_abs_output_for_silence(2.0);

        assert!(
            six_l6 < 1.0e-4,
            "6L6 should stay near silence, got {six_l6}"
        );
        assert!(el34 < 1.0e-4, "EL34 should stay near silence, got {el34}");
        assert!(el84 < 1.0e-4, "EL84 should stay near silence, got {el84}");
    }

    #[test]
    fn prefixed_pedal_params_affect_the_live_signal_path() {
        let mut dry_engine = GrinderEngine::new(48_000.0);
        dry_engine.set_param("channel", 1.0);
        dry_engine.set_param("gain", 6.0);
        dry_engine.set_param("master", 5.0);

        let mut driven_engine = GrinderEngine::new(48_000.0);
        driven_engine.set_param("channel", 1.0);
        driven_engine.set_param("gain", 6.0);
        driven_engine.set_param("master", 5.0);
        driven_engine.set_param("preOverdriveEnabled", 1.0);
        driven_engine.set_param("preOverdriveDrive", 4.0);
        driven_engine.set_param("preOverdriveTone", 6.0);
        driven_engine.set_param("preOverdriveLevel", 7.0);
        driven_engine.set_param("preCompressorEnabled", 1.0);
        driven_engine.set_param("preCompressorThreshold", -26.0);
        driven_engine.set_param("preCompressorRatio", 3.0);
        driven_engine.set_param("preCompressorAttack", 18.0);
        driven_engine.set_param("preCompressorRelease", 180.0);

        let total = 4096;
        let mut dry_left = vec![0.0_f32; total];
        let mut dry_right = vec![0.0_f32; total];
        let mut driven_left = vec![0.0_f32; total];
        let mut driven_right = vec![0.0_f32; total];

        for n in 0..total {
            let phase = (n as f32 * 2.0 * std::f32::consts::PI * 220.0) / 48_000.0;
            let sample = phase.sin() * 0.1;
            dry_left[n] = sample;
            dry_right[n] = sample;
            driven_left[n] = sample;
            driven_right[n] = sample;
        }

        dry_engine.process_block(&mut dry_left, &mut dry_right);
        driven_engine.process_block(&mut driven_left, &mut driven_right);

        let dry_avg = dry_left.iter().map(|sample| sample.abs()).sum::<f32>() / total as f32;
        let driven_avg = driven_left.iter().map(|sample| sample.abs()).sum::<f32>() / total as f32;

        assert!(
            (driven_avg - dry_avg).abs() > 1.0e-3,
            "prefixed pedal params should audibly change output (dry={dry_avg}, driven={driven_avg})"
        );
    }

    #[test]
    fn supported_pre_pedal_order_changes_the_live_signal_path() {
        let mut default_order_engine = GrinderEngine::new(48_000.0);
        default_order_engine.set_param("channel", 1.0);
        default_order_engine.set_param("gain", 6.0);
        default_order_engine.set_param("master", 5.0);
        default_order_engine.set_param("preCompressorEnabled", 1.0);
        default_order_engine.set_param("preCompressorThreshold", -24.0);
        default_order_engine.set_param("preCompressorRatio", 4.0);
        default_order_engine.set_param("preCompressorAttack", 10.0);
        default_order_engine.set_param("preCompressorRelease", 180.0);
        default_order_engine.set_param("preOverdriveEnabled", 1.0);
        default_order_engine.set_param("preOverdriveDrive", 3.0);
        default_order_engine.set_param("preOverdriveTone", 5.0);
        default_order_engine.set_param("preOverdriveLevel", 5.5);

        let mut swapped_order_engine = GrinderEngine::new(48_000.0);
        swapped_order_engine.set_param("channel", 1.0);
        swapped_order_engine.set_param("gain", 6.0);
        swapped_order_engine.set_param("master", 5.0);
        swapped_order_engine.set_param("preCompressorEnabled", 1.0);
        swapped_order_engine.set_param("preCompressorThreshold", -24.0);
        swapped_order_engine.set_param("preCompressorRatio", 4.0);
        swapped_order_engine.set_param("preCompressorAttack", 10.0);
        swapped_order_engine.set_param("preCompressorRelease", 180.0);
        swapped_order_engine.set_param("preOverdriveEnabled", 1.0);
        swapped_order_engine.set_param("preOverdriveDrive", 3.0);
        swapped_order_engine.set_param("preOverdriveTone", 5.0);
        swapped_order_engine.set_param("preOverdriveLevel", 5.5);
        swapped_order_engine.set_param("preCompressorOrder", 1.0);
        swapped_order_engine.set_param("preOverdriveOrder", 0.0);

        let total = 4096;
        let mut default_left = vec![0.0_f32; total];
        let mut default_right = vec![0.0_f32; total];
        let mut swapped_left = vec![0.0_f32; total];
        let mut swapped_right = vec![0.0_f32; total];

        for n in 0..total {
            let low = ((n as f32 * 2.0 * std::f32::consts::PI * 110.0) / 48_000.0).sin() * 0.08;
            let high = ((n as f32 * 2.0 * std::f32::consts::PI * 1760.0) / 48_000.0).sin() * 0.03;
            let sample = low + high;
            default_left[n] = sample;
            default_right[n] = sample;
            swapped_left[n] = sample;
            swapped_right[n] = sample;
        }

        default_order_engine.process_block(&mut default_left, &mut default_right);
        swapped_order_engine.process_block(&mut swapped_left, &mut swapped_right);

        let diff = default_left
            .iter()
            .zip(swapped_left.iter())
            .map(|(a, b)| (a - b).abs())
            .sum::<f32>()
            / total as f32;

        assert!(
            diff > 1.0e-3,
            "changing supported pre pedal order should change the live path, got diff {diff}"
        );
    }

    #[test]
    fn supported_pedal_order_rebuild_is_stable_for_equal_values() {
        let order = rebuild_supported_pedal_order([0.0, 0.0, 2.0, 3.0]);

        assert_eq!(
            order,
            [
                SupportedPedalSlot::Compressor,
                SupportedPedalSlot::Overdrive,
                SupportedPedalSlot::Distortion,
                SupportedPedalSlot::Fuzz,
            ]
        );
    }

    fn average_abs_output_for_cab_config(configure: impl FnOnce(&mut GrinderEngine)) -> f32 {
        let mut engine = GrinderEngine::new(48_000.0);
        engine.set_param("channel", 1.0);
        engine.set_param("gain", 6.0);
        engine.set_param("master", 5.0);
        configure(&mut engine);

        let total = 4096;
        let mut left = vec![0.0_f32; total];
        let mut right = vec![0.0_f32; total];

        for n in 0..total {
            let low = ((n as f32 * 2.0 * std::f32::consts::PI * 140.0) / 48_000.0).sin() * 0.09;
            let high = ((n as f32 * 2.0 * std::f32::consts::PI * 2600.0) / 48_000.0).sin() * 0.04;
            let sample = low + high;
            left[n] = sample;
            right[n] = sample;
        }

        engine.process_block(&mut left, &mut right);

        left.iter().map(|sample| sample.abs()).sum::<f32>() / total as f32
    }

    #[test]
    fn cab_ir_slot_changes_the_live_signal_path() {
        let four_by_twelve = average_abs_output_for_cab_config(|engine| {
            engine.set_param("cabType", 2.0);
            engine.set_param("cabIrSlot", 0.0);
        });
        let two_by_twelve = average_abs_output_for_cab_config(|engine| {
            engine.set_param("cabType", 2.0);
            engine.set_param("cabIrSlot", 1.0);
        });

        assert!(
            (four_by_twelve - two_by_twelve).abs() > 1.0e-3,
            "cab IR slot should audibly change output (4x12={four_by_twelve}, 2x12={two_by_twelve})"
        );
    }

    /// F4: the `cabEnabled` handler has to reach `SpeakerModel`, or the
    /// toggle does nothing in Parametric and Both cabinet modes.
    #[test]
    fn cab_enabled_is_audible_in_parametric_and_both_cab_modes() {
        for cab_type in [1.0_f32, 2.0] {
            let engaged = average_abs_output_for_cab_config(|engine| {
                engine.set_param("cabType", cab_type);
                engine.set_param("cabEnabled", 1.0);
            });
            let bypassed = average_abs_output_for_cab_config(|engine| {
                engine.set_param("cabType", cab_type);
                engine.set_param("cabEnabled", 0.0);
            });

            assert!(
                (engaged - bypassed).abs() > 1.0e-3,
                "cabEnabled must change the output in cab mode {cab_type} (engaged={engaged}, bypassed={bypassed})"
            );
        }
    }

    /// F13-4: every Grinder stage has a `reset`, and until now nothing called
    /// them. A reset must drop the ringing tail the previous position left in
    /// the filters and cabinet buffers.
    #[test]
    fn engine_reset_clears_the_ringing_tail_and_the_meters() {
        fn tail_after(reset_between: bool) -> f32 {
            let mut engine = GrinderEngine::new(48_000.0);
            engine.set_param("channel", 2.0);
            engine.set_param("gain", 8.0);
            engine.set_param("master", 6.0);

            let total = 2048;
            let mut left = vec![0.0_f32; total];
            let mut right = vec![0.0_f32; total];
            for n in 0..total {
                let phase = (n as f32 * 2.0 * std::f32::consts::PI * 220.0) / 48_000.0;
                left[n] = phase.sin() * 0.3;
                right[n] = left[n];
            }
            engine.process_block(&mut left, &mut right);

            if reset_between {
                engine.reset();
                assert_eq!(
                    engine.output_db(),
                    linear_to_db(0.0),
                    "reset must clear the output meter"
                );
            }

            let mut silence_left = vec![0.0_f32; 256];
            let mut silence_right = vec![0.0_f32; 256];
            engine.process_block(&mut silence_left, &mut silence_right);
            silence_left.iter().map(|sample| sample.abs()).sum::<f32>()
        }

        let ringing = tail_after(false);
        let cleared = tail_after(true);

        assert!(ringing > 0.0, "the amp should ring on into the next block");
        assert!(
            cleared < ringing * 0.01,
            "reset must drop the tail (ringing={ringing}, cleared={cleared})"
        );
    }

    #[test]
    fn cab_type_changes_the_live_signal_path() {
        let ir_only = average_abs_output_for_cab_config(|engine| {
            engine.set_param("cabType", 0.0);
        });
        let parametric_only = average_abs_output_for_cab_config(|engine| {
            engine.set_param("cabType", 1.0);
        });
        let both = average_abs_output_for_cab_config(|engine| {
            engine.set_param("cabType", 2.0);
        });

        assert!(
            (ir_only - parametric_only).abs() > 1.0e-3,
            "IR-only and parametric-only cab modes should differ (ir={ir_only}, parametric={parametric_only})"
        );
        assert!(
            (both - parametric_only).abs() > 1.0e-3,
            "combined cab mode should differ from parametric-only (both={both}, parametric={parametric_only})"
        );
    }

    #[test]
    fn routing_mode_changes_the_live_signal_path() {
        let serial = average_abs_output_for_cab_config(|engine| {
            engine.set_param("routingMode", 0.0);
            engine.set_param("cabType", 2.0);
        });
        let parallel = average_abs_output_for_cab_config(|engine| {
            engine.set_param("routingMode", 1.0);
            engine.set_param("cabType", 2.0);
        });
        let wet_dry_wet = average_abs_output_for_cab_config(|engine| {
            engine.set_param("routingMode", 2.0);
            engine.set_param("cabType", 2.0);
        });

        assert!(
            (serial - parallel).abs() > 1.0e-3,
            "parallel routing should audibly differ from serial (serial={serial}, parallel={parallel})"
        );
        assert!(
            (serial - wet_dry_wet).abs() > 1.0e-3,
            "wet-dry-wet routing should audibly differ from serial (serial={serial}, wet_dry_wet={wet_dry_wet})"
        );
    }

    #[test]
    fn neural_model_mode_param_activates_the_custom_profile() {
        let mut engine = GrinderEngine::new(48_000.0);
        engine.set_param("engineMode", 2.0); // Hybrid: non-circuit, so warmup is observable
        assert_eq!(
            engine.neural_warmup_progress(),
            1.0,
            "nothing is armed yet: the warmup ramp reads complete"
        );

        engine.set_param("neuralModelMode", 1.0);

        // Activating the custom profile rearms the warmup ramp from zero. If
        // the engine dropped the param, progress stays pinned at 1.0.
        assert!(
            engine.neural_warmup_progress() < 1.0,
            "neuralModelMode must reach NeuralCapture (custom profile arms warmup), got {}",
            engine.neural_warmup_progress()
        );
    }

    #[test]
    fn neural_custom_tier_param_reaches_the_capture() {
        let mut engine = GrinderEngine::new(48_000.0);
        // Default tier is Standard: 48% CPU estimate.
        assert_eq!(engine.neural_cpu_percent(), 48.0);

        engine.set_param("neuralCustomTier", 3.0); // Recurrent

        assert_eq!(
            engine.neural_cpu_percent(),
            10.0,
            "neuralCustomTier must reach NeuralCapture (tier drives the CPU estimate)"
        );
    }

    #[test]
    fn neural_custom_conv_weight_params_change_the_processed_signal() {
        fn render(conv_weight: Option<f32>) -> Vec<f32> {
            let mut engine = GrinderEngine::new(48_000.0);
            engine.set_param("engineMode", 1.0); // Capture: the capture replaces the amp path
            engine.set_param("neuralModelMode", 1.0);
            if let Some(weight) = conv_weight {
                engine.set_param("neuralCustomConvWeight0_1", weight);
            }

            let total = 4096;
            let mut left = vec![0.0_f32; total];
            let mut right = vec![0.0_f32; total];
            for n in 0..total {
                let phase = (n as f32 * 2.0 * std::f32::consts::PI * 220.0) / 48_000.0;
                left[n] = phase.sin() * 0.1;
                right[n] = left[n];
            }
            engine.process_block(&mut left, &mut right);
            left
        }

        let baseline = render(None);
        let inverted = render(Some(-1.0));

        let max_delta = baseline
            .iter()
            .zip(inverted.iter())
            .map(|(a, b)| (a - b).abs())
            .fold(0.0_f32, f32::max);
        assert!(
            max_delta > 1.0e-3,
            "neuralCustomConvWeight0_1 must alter the capture output (max delta {max_delta})"
        );
    }

    fn drive_sine_blocks(engine: &mut GrinderEngine, blocks: usize) {
        let total = 512;
        let mut left = vec![0.0_f32; total];
        let mut right = vec![0.0_f32; total];
        for block in 0..blocks {
            for n in 0..total {
                let index = block * total + n;
                let phase = (index as f32 * 2.0 * std::f32::consts::PI * 220.0) / 48_000.0;
                left[n] = phase.sin() * 0.3;
                right[n] = left[n];
            }
            engine.process_block(&mut left, &mut right);
        }
    }

    /// The dual chain only runs under DualAmp routing, so its state freezes at
    /// whatever the last DualAmp sample left behind. Re-entering the mode must
    /// start from cleared state, not replay that stale energy as a pop.
    #[test]
    fn re_entering_dual_amp_routing_clears_the_frozen_dual_chain_state() {
        let mut engine = GrinderEngine::new(48_000.0);
        engine.set_param("cabType", 1.0); // Parametric, so the dual speaker runs
        engine.set_param("routingMode", 3.0); // DualAmp
        drive_sine_blocks(&mut engine, 8);
        assert!(
            engine.dual_speaker.back_emf().abs() > 0.0,
            "the DualAmp run must leave real dual-chain state behind for the re-entry to clear"
        );

        engine.set_param("routingMode", 0.0); // Serial: the dual chain freezes
        engine.set_param("routingMode", 3.0); // back to DualAmp

        assert_eq!(
            engine.dual_speaker.back_emf(),
            0.0,
            "entering DualAmp must clear the dual chain's frozen state"
        );
    }

    /// Capture mode skips the circuit preamp and tone stack, freezing their
    /// filter state on entry. Leaving Capture must clear it: a probe through
    /// the returned stages has to match a never-charged engine exactly.
    #[test]
    fn leaving_capture_mode_clears_the_frozen_circuit_stage_state() {
        let mut engine = GrinderEngine::new(48_000.0);
        engine.set_param("gain", 8.0);
        drive_sine_blocks(&mut engine, 8); // charge the circuit path in Circuit mode

        engine.set_param("engineMode", 1.0); // Capture: circuit stages freeze
        engine.set_param("engineMode", 0.0); // back to Circuit

        let mut fresh = GrinderEngine::new(48_000.0);
        fresh.set_param("gain", 8.0);
        let probe = 0.25_f32;
        assert_eq!(
            engine.preamp.process_sample(probe),
            fresh.preamp.process_sample(probe),
            "the preamp must return from Capture with cleared filter state"
        );
        assert_eq!(
            engine.tone_stack.process_sample(probe),
            fresh.tone_stack.process_sample(probe),
            "the tone stack must return from Capture with cleared filter state"
        );
    }

    /// The wet path sums to mono, but the dry paths must stay per channel: at
    /// a fully dry mix or clean blend each output carries its own input, so
    /// stereo material survives the wet/dry endpoint. Distinct L/R inputs are
    /// load-bearing here — identical inputs cannot expose the loss.
    ///
    /// The engine processes in place, so the stereo input is rewritten before
    /// every block; otherwise the previous output would become the next input.
    fn dry_path_final_block(
        params: &[(&str, f32)],
        left_input: f32,
        right_input: f32,
    ) -> (Vec<f32>, Vec<f32>) {
        let mut engine = GrinderEngine::new(48_000.0);
        for &(name, value) in params {
            engine.set_param(name, value);
        }

        let total = 128;
        let mut left = vec![0.0_f32; total];
        let mut right = vec![0.0_f32; total];

        // 100 blocks of 128 frames sits far past the 5 ms output-mix and
        // clean-blend smoothing, so the blends sit on their targets by the
        // asserted final block.
        for _ in 0..100 {
            left.fill(left_input);
            right.fill(right_input);
            engine.process_block(&mut left, &mut right);
        }
        (left, right)
    }

    #[test]
    fn fully_dry_mix_preserves_each_channel_dry_signal() {
        let (left, right) =
            dry_path_final_block(&[("outputMix", 0.0), ("limiterEnabled", 0.0)], 0.0, 0.25);

        for (frame, (&dry_left, &dry_right)) in left.iter().zip(right.iter()).enumerate() {
            assert!(
                dry_left.abs() < 1.0e-4,
                "frame {frame}: the left dry input 0 must stay 0 at outputMix=0, got {dry_left}"
            );
            assert!(
                (dry_right - 0.25).abs() < 1.0e-4,
                "frame {frame}: the right dry input 0.25 must survive at outputMix=0, got {dry_right}"
            );
        }
    }

    #[test]
    fn full_clean_blend_preserves_each_channel_dry_signal() {
        let (left, right) =
            dry_path_final_block(&[("cleanBlend", 1.0), ("limiterEnabled", 0.0)], 0.0, 0.25);

        for (frame, (&dry_left, &dry_right)) in left.iter().zip(right.iter()).enumerate() {
            assert!(
                dry_left.abs() < 1.0e-4,
                "frame {frame}: the left dry input 0 must stay 0 at cleanBlend=1, got {dry_left}"
            );
            assert!(
                (dry_right - 0.25).abs() < 1.0e-4,
                "frame {frame}: the right dry input 0.25 must survive at cleanBlend=1, got {dry_right}"
            );
        }
    }

    #[test]
    fn mono_input_at_fully_dry_mix_still_reaches_both_channels() {
        let (left, right) =
            dry_path_final_block(&[("outputMix", 0.0), ("limiterEnabled", 0.0)], 0.25, 0.25);

        for (frame, (&dry_left, &dry_right)) in left.iter().zip(right.iter()).enumerate() {
            assert!(
                (dry_left - 0.25).abs() < 1.0e-4 && (dry_right - 0.25).abs() < 1.0e-4,
                "frame {frame}: a mono dry input must reach both channels, got left {dry_left}, right {dry_right}"
            );
        }
    }

    /// The documented full-wet endpoint is unchanged: both channels carry the
    /// same mono amp signal, whatever the stereo spread of the input was.
    #[test]
    fn full_wet_output_stays_the_mono_amp_signal_on_both_channels() {
        let mut engine = GrinderEngine::new(48_000.0); // default outputMix is 1.0

        let total = 128;
        let mut left = vec![0.0_f32; total];
        let mut right = vec![0.0_f32; total];
        for block in 0..8 {
            for (n, (left_sample, right_sample)) in
                left.iter_mut().zip(right.iter_mut()).enumerate()
            {
                let index = block * total + n;
                let phase = (index as f32 * 2.0 * std::f32::consts::PI * 220.0) / 48_000.0;
                *left_sample = phase.sin() * 0.3;
                *right_sample = 0.0;
            }
            engine.process_block(&mut left, &mut right);
        }

        let peak = left
            .iter()
            .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
        assert!(
            peak > 1.0e-3,
            "the wet path must produce audio, got peak {peak}"
        );
        for (frame, (&wet_left, &wet_right)) in left.iter().zip(right.iter()).enumerate() {
            assert_eq!(
                wet_left, wet_right,
                "frame {frame}: full wet must duplicate the mono amp signal to both channels"
            );
        }
    }

    #[test]
    fn reported_latency_tracks_engine_mode_and_capture_placement() {
        let mut engine = GrinderEngine::new(48_000.0);

        // Circuit Clean (channel 0): 6.5 + 6.5 = 13 samples
        engine.set_param("engineMode", 0.0);
        engine.set_param("channel", 0.0);
        assert_eq!(engine.latency_samples(), 13);

        // Circuit Crunch (channel 1, default): 13.0 + 6.5 = 19.5 -> 20 samples
        engine.set_param("channel", 1.0);
        assert_eq!(engine.latency_samples(), 20);

        // Circuit Lead (channel 2): 19.5 + 6.5 = 26.0 -> 26 samples
        engine.set_param("channel", 2.0);
        assert_eq!(engine.latency_samples(), 26);

        // Capture + Amp ignores preamp channel: 7 samples (0 preamp + 6.5 power amp = 6.5 rounded)
        engine.set_param("engineMode", 1.0);
        engine.set_param("neuralPlacement", 0.0);
        for ch in [0.0, 1.0, 2.0] {
            engine.set_param("channel", ch);
            assert_eq!(engine.latency_samples(), 7);
        }

        // Capture + Rig: 0 samples
        engine.set_param("neuralPlacement", 1.0);
        assert_eq!(engine.latency_samples(), 0);

        // Hybrid + Amp: Clean = 13, Crunch = 20, Lead = 26
        engine.set_param("engineMode", 2.0);
        engine.set_param("neuralPlacement", 0.0);
        engine.set_param("channel", 0.0);
        assert_eq!(engine.latency_samples(), 13);
        engine.set_param("channel", 1.0);
        assert_eq!(engine.latency_samples(), 20);
        engine.set_param("channel", 2.0);
        assert_eq!(engine.latency_samples(), 26);

        // Hybrid + Rig: Clean = 13, Crunch = 20, Lead = 26
        engine.set_param("neuralPlacement", 1.0);
        engine.set_param("channel", 0.0);
        assert_eq!(engine.latency_samples(), 13);
        engine.set_param("channel", 1.0);
        assert_eq!(engine.latency_samples(), 20);
        engine.set_param("channel", 2.0);
        assert_eq!(engine.latency_samples(), 26);
    }

    #[test]
    fn reported_latency_matches_measured_pure_delay() {
        for (channel, expected_latency) in [(0.0_f32, 13_u32), (1.0, 20), (2.0, 26)] {
            let mut engine = GrinderEngine::new(48_000.0);
            engine.set_param("cabEnabled", 0.0);
            engine.set_param("channel", channel);
            engine.set_param("gain", 1.0);
            engine.set_param("master", 9.0);
            engine.set_param("bass", 5.0);
            engine.set_param("mid", 5.0);
            engine.set_param("treble", 5.0);

            assert_eq!(
                engine.latency_samples(),
                expected_latency,
                "channel {channel} must report expected latency"
            );

            let render_len = 512;
            let block_len = 64;
            let mut out = Vec::with_capacity(render_len);
            for block in 0..render_len / block_len {
                let mut left = vec![0.0_f32; block_len];
                let mut right = vec![0.0_f32; block_len];
                if block == 0 {
                    left[0] = 0.5;
                    right[0] = 0.5;
                }
                engine.process_block(&mut left, &mut right);
                out.extend_from_slice(&left);
            }

            let mut peak = 0.0_f32;
            for &s in &out {
                peak = peak.max(s.abs());
            }
            assert!(
                peak > 1e-6,
                "the impulse never reached the output (peak {peak:e}) — the probe measures nothing"
            );
            // The circuit stages introduce analog IIR filter group delay (plate RC, Miller capacitance)
            // that adds ~1 sample phase lag across cascaded triodes, and the amp voicing adds a
            // resonant low-band tail after the attack. The impulse *arrival* (first crossing of
            // half the peak) is the pure delay this test names; the argmax would land on the
            // resonant tail instead of the delay being reported.
            let mut arrival = 0;
            for (i, &s) in out.iter().enumerate() {
                if s.abs() >= 0.5 * peak {
                    arrival = i;
                    break;
                }
            }
            assert!(
                (arrival as u32).abs_diff(expected_latency) <= 1,
                "channel {channel}: reported {expected_latency}, measured arrival at {arrival}"
            );
        }
    }

    fn configure_nonfinite_test_engine(input_mode: f32) -> GrinderEngine {
        let mut engine = GrinderEngine::new(48_000.0);
        engine.set_param("inputMode", input_mode);
        engine.set_param("gateEnabled", 1.0);
        engine.set_param("gateThreshold", -40.0);
        engine.set_param("gateAttack", 2.0);
        engine.set_param("gateRelease", 20.0);
        engine.set_param("channel", 1.0);
        engine
    }

    fn fill_sine_block(left: &mut [f32], right: &mut [f32], start_sample: usize) {
        for (i, (l, r)) in left.iter_mut().zip(right.iter_mut()).enumerate() {
            let phase = ((start_sample + i) as f32 * 2.0 * std::f32::consts::PI * 220.0) / 48_000.0;
            let sample = phase.sin() * 0.25;
            *l = sample;
            *r = sample;
        }
    }

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    enum PoisonedChannels {
        Both,
        Left,
        Right,
    }

    impl PoisonedChannels {
        fn poisons_left(self) -> bool {
            matches!(self, Self::Both | Self::Left)
        }

        fn poisons_right(self) -> bool {
            matches!(self, Self::Both | Self::Right)
        }
    }

    fn write_engine_automation_frame(
        automation: &mut [f32],
        stride: usize,
        frame: usize,
        total_frames: usize,
        global_sample: usize,
    ) {
        use super::get_automatable_param_index;
        let phase = (global_sample as f32 * 0.01).sin();
        let gain_idx = get_automatable_param_index("gain").unwrap();
        let input_gain_idx = get_automatable_param_index("inputGain").unwrap();
        let master_idx = get_automatable_param_index("master").unwrap();

        automation[gain_idx] = total_frames as f32;
        automation[input_gain_idx] = total_frames as f32;
        automation[master_idx] = total_frames as f32;

        automation[super::GRINDER_AUTOMATABLE_PARAM_COUNT + gain_idx * stride + frame] =
            5.5 + 1.5 * phase;
        automation[super::GRINDER_AUTOMATABLE_PARAM_COUNT + input_gain_idx * stride + frame] =
            3.0 * phase;
        automation[super::GRINDER_AUTOMATABLE_PARAM_COUNT + master_idx * stride + frame] =
            5.0 + phase;
    }

    fn run_engine_nonfinite_recovery(
        input_mode: f32,
        invalid: f32,
        automated: bool,
        poisoned_channels: PoisonedChannels,
    ) {
        const BLOCK: usize = 128;
        const POISON_FRAME: usize = 37;
        const WARMUP_BLOCKS: usize = 4;
        const RECOVERY_BLOCKS: usize = 4;
        const SILENCE_BLOCKS: usize = 200;
        const REOPEN_BLOCKS: usize = 8;

        let mut engine = configure_nonfinite_test_engine(input_mode);
        let mut reference = configure_nonfinite_test_engine(input_mode);

        let stride = BLOCK;
        let mut engine_auto = vec![0.0_f32; super::GRINDER_AUTOMATABLE_PARAM_COUNT * (1 + stride)];
        let mut ref_auto = vec![0.0_f32; super::GRINDER_AUTOMATABLE_PARAM_COUNT * (1 + stride)];

        let mut left = vec![0.0_f32; BLOCK];
        let mut right = vec![0.0_f32; BLOCK];
        let mut ref_left = vec![0.0_f32; BLOCK];
        let mut ref_right = vec![0.0_f32; BLOCK];

        let process_pair = |eng: &mut GrinderEngine,
                            l: &mut [f32],
                            r: &mut [f32],
                            auto: &mut [f32],
                            base_sample: usize| {
            if automated {
                auto.fill(0.0);
                for f in 0..l.len() {
                    write_engine_automation_frame(auto, stride, f, l.len(), base_sample + f);
                }
                eng.process_block_automated(l, r, auto, stride);
            } else {
                eng.process_block(l, r);
            }
        };

        // 1. Warm up with finite audio
        for b in 0..WARMUP_BLOCKS {
            let base = b * BLOCK;
            fill_sine_block(&mut left, &mut right, base);
            ref_left.copy_from_slice(&left);
            ref_right.copy_from_slice(&right);
            process_pair(&mut engine, &mut left, &mut right, &mut engine_auto, base);
            process_pair(
                &mut reference,
                &mut ref_left,
                &mut ref_right,
                &mut ref_auto,
                base,
            );
        }
        assert!(
            engine.gate_open() > 0.99,
            "gate should be open after warmup (mode={input_mode}, automated={automated})"
        );

        // 2. Inject one poisoned frame on the selected channel(s); reference omits that frame
        let poison_base = WARMUP_BLOCKS * BLOCK;
        fill_sine_block(&mut left, &mut right, poison_base);
        ref_left.copy_from_slice(&left);
        ref_right.copy_from_slice(&right);
        if poisoned_channels.poisons_left() {
            left[POISON_FRAME] = invalid;
        }
        if poisoned_channels.poisons_right() {
            right[POISON_FRAME] = invalid;
        }

        if automated {
            engine_auto.fill(0.0);
            for f in 0..BLOCK {
                write_engine_automation_frame(&mut engine_auto, stride, f, BLOCK, poison_base + f);
            }
            engine.process_block_automated(&mut left, &mut right, &engine_auto, stride);

            // Reference omits POISON_FRAME
            ref_auto.fill(0.0);
            for f in 0..POISON_FRAME {
                write_engine_automation_frame(
                    &mut ref_auto,
                    stride,
                    f,
                    POISON_FRAME,
                    poison_base + f,
                );
            }
            reference.process_block_automated(
                &mut ref_left[..POISON_FRAME],
                &mut ref_right[..POISON_FRAME],
                &ref_auto,
                stride,
            );
            let tail_len = BLOCK - (POISON_FRAME + 1);
            ref_auto.fill(0.0);
            for f in 0..tail_len {
                write_engine_automation_frame(
                    &mut ref_auto,
                    stride,
                    f,
                    tail_len,
                    poison_base + POISON_FRAME + 1 + f,
                );
            }
            reference.process_block_automated(
                &mut ref_left[POISON_FRAME + 1..],
                &mut ref_right[POISON_FRAME + 1..],
                &ref_auto,
                stride,
            );
        } else {
            engine.process_block(&mut left, &mut right);
            reference.process_block(
                &mut ref_left[..POISON_FRAME],
                &mut ref_right[..POISON_FRAME],
            );
            reference.process_block(
                &mut ref_left[POISON_FRAME + 1..],
                &mut ref_right[POISON_FRAME + 1..],
            );
        }

        if invalid.is_nan() {
            assert!(left[POISON_FRAME].is_nan() && right[POISON_FRAME].is_nan());
        } else {
            assert_eq!(left[POISON_FRAME].to_bits(), invalid.to_bits());
            assert_eq!(right[POISON_FRAME].to_bits(), invalid.to_bits());
        }
        for i in 0..BLOCK {
            if i != POISON_FRAME {
                assert!(
                    left[i].is_finite() && right[i].is_finite(),
                    "non-poisoned frame {i} became non-finite"
                );
            }
        }

        let (imp_state, tilt_state) = engine.input_cond.filter_states();
        assert!(
            imp_state.is_finite() && tilt_state.is_finite(),
            "input_cond fields poisoned: imp={imp_state}, tilt={tilt_state}"
        );
        for (name, val) in [
            ("input_db", engine.input_db()),
            ("preamp_db", engine.preamp_db()),
            ("power_amp_db", engine.power_amp_db()),
            ("output_db", engine.output_db()),
            ("gate_open", engine.gate_open()),
            ("gate_envelope_db", engine.gate_envelope_db()),
            ("sag_voltage", engine.sag_voltage()),
        ] {
            assert!(
                val.is_finite(),
                "{name} became non-finite ({val}) after invalid {invalid} (mode={input_mode}, automated={automated})"
            );
        }

        // 3. Subsequent finite audio blocks must match healthy reference bit-for-bit
        for b in 0..RECOVERY_BLOCKS {
            let base = (WARMUP_BLOCKS + 1 + b) * BLOCK;
            fill_sine_block(&mut left, &mut right, base);
            ref_left.copy_from_slice(&left);
            ref_right.copy_from_slice(&right);
            process_pair(&mut engine, &mut left, &mut right, &mut engine_auto, base);
            process_pair(
                &mut reference,
                &mut ref_left,
                &mut ref_right,
                &mut ref_auto,
                base,
            );
            for i in 0..BLOCK {
                assert!(left[i].is_finite() && right[i].is_finite());
                assert_eq!(
                    left[i].to_bits(),
                    ref_left[i].to_bits(),
                    "recovery left mismatch at block {b} frame {i} (mode={input_mode}, invalid={invalid}, automated={automated})"
                );
                assert_eq!(
                    right[i].to_bits(),
                    ref_right[i].to_bits(),
                    "recovery right mismatch at block {b} frame {i} (mode={input_mode}, invalid={invalid}, automated={automated})"
                );
            }
        }

        // 4. Subsequent silence closes the gate cleanly and matches reference
        for b in 0..SILENCE_BLOCKS {
            let base = (WARMUP_BLOCKS + 1 + RECOVERY_BLOCKS + b) * BLOCK;
            left.fill(0.0);
            right.fill(0.0);
            ref_left.fill(0.0);
            ref_right.fill(0.0);
            process_pair(&mut engine, &mut left, &mut right, &mut engine_auto, base);
            process_pair(
                &mut reference,
                &mut ref_left,
                &mut ref_right,
                &mut ref_auto,
                base,
            );
            for i in 0..BLOCK {
                assert!(left[i].is_finite() && right[i].is_finite());
                assert_eq!(left[i].to_bits(), ref_left[i].to_bits());
                assert_eq!(right[i].to_bits(), ref_right[i].to_bits());
            }
        }
        assert!(
            engine.gate_open() < 0.001,
            "gate did not close cleanly on silence after recovery: {}",
            engine.gate_open()
        );

        // 5. Finite audio after the closed-gate silence reopens the gate and matches
        //    the healthy reference.
        for b in 0..REOPEN_BLOCKS {
            let base = (WARMUP_BLOCKS + 1 + RECOVERY_BLOCKS + SILENCE_BLOCKS + b) * BLOCK;
            fill_sine_block(&mut left, &mut right, base);
            ref_left.copy_from_slice(&left);
            ref_right.copy_from_slice(&right);
            process_pair(&mut engine, &mut left, &mut right, &mut engine_auto, base);
            process_pair(
                &mut reference,
                &mut ref_left,
                &mut ref_right,
                &mut ref_auto,
                base,
            );
            for i in 0..BLOCK {
                assert!(
                    left[i].is_finite() && right[i].is_finite(),
                    "reopen block {b} frame {i} became non-finite"
                );
                assert_eq!(
                    left[i].to_bits(),
                    ref_left[i].to_bits(),
                    "reopen left mismatch at block {b} frame {i} (mode={input_mode}, invalid={invalid}, automated={automated})"
                );
                assert_eq!(
                    right[i].to_bits(),
                    ref_right[i].to_bits(),
                    "reopen right mismatch at block {b} frame {i} (mode={input_mode}, invalid={invalid}, automated={automated})"
                );
            }
        }
        for (name, val) in [
            ("input_db", engine.input_db()),
            ("preamp_db", engine.preamp_db()),
            ("power_amp_db", engine.power_amp_db()),
            ("output_db", engine.output_db()),
            ("gate_open", engine.gate_open()),
            ("gate_envelope_db", engine.gate_envelope_db()),
            ("sag_voltage", engine.sag_voltage()),
        ] {
            assert!(
                val.is_finite(),
                "{name} became non-finite after reopening ({val}) (mode={input_mode}, invalid={invalid}, automated={automated})"
            );
        }
        assert!(
            engine.gate_open() > 0.99,
            "gate did not reopen on finite audio after closed-gate silence: {} (mode={input_mode}, invalid={invalid}, automated={automated})",
            engine.gate_open()
        );
    }

    #[test]
    fn engine_recovers_after_non_finite_input_frames() {
        for input_mode in [0.0_f32, 1.0, 2.0] {
            for invalid in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
                for automated in [false, true] {
                    run_engine_nonfinite_recovery(
                        input_mode,
                        invalid,
                        automated,
                        PoisonedChannels::Both,
                    );
                }
            }
        }
    }

    #[test]
    fn engine_recovers_after_one_sided_non_finite_input_frames() {
        for invalid in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            for automated in [false, true] {
                for poisoned_channels in [PoisonedChannels::Left, PoisonedChannels::Right] {
                    run_engine_nonfinite_recovery(0.0, invalid, automated, poisoned_channels);
                }
            }
        }
    }

    const DC_BLOCK_TEST_SAMPLE_RATE: f32 = 48_000.0;
    const DC_BLOCK_TEST_PARTIAL_COUNT: usize = 12;
    const DC_BLOCK_TEST_FUNDAMENTAL_HZ: f32 = 110.0;

    fn dc_block_test_engine() -> GrinderEngine {
        let mut engine = GrinderEngine::new(DC_BLOCK_TEST_SAMPLE_RATE);
        for (name, value) in [
            ("channel", 1.0),
            ("gain", 6.0),
            ("master", 6.0),
            ("inputGain", 0.0),
            ("bass", 5.0),
            ("mid", 5.0),
            ("treble", 5.0),
            ("presence", 5.0),
            ("sagAmount", 0.5),
            ("transformerDrive", 0.4),
            ("outputGain", 0.0),
        ] {
            engine.set_param(name, value);
        }
        engine
    }

    fn dc_block_test_demo_mix_engine() -> GrinderEngine {
        let mut engine = dc_block_test_engine();
        engine.set_param("outputMix", 0.85);
        engine.set_param("cleanBlend", 0.15);
        engine
    }

    fn dc_block_test_twelve_partial_sample(index: usize, offset: f32) -> f32 {
        let rms = 10.0_f32.powf(-18.0 / 20.0);
        let amplitude = rms * (2.0 / DC_BLOCK_TEST_PARTIAL_COUNT as f32).sqrt();
        let mut sample = offset;
        for partial in 1..=DC_BLOCK_TEST_PARTIAL_COUNT {
            let frequency = DC_BLOCK_TEST_FUNDAMENTAL_HZ * partial as f32;
            let phase = (index as f32 * std::f32::consts::TAU * frequency)
                / DC_BLOCK_TEST_SAMPLE_RATE
                + partial as f32 * 0.37;
            sample += amplitude * phase.sin();
        }
        sample
    }

    fn dc_block_test_sine_sample(index: usize) -> f32 {
        let phase = index as f64 * std::f64::consts::TAU * 440.0 / DC_BLOCK_TEST_SAMPLE_RATE as f64;
        (phase.sin() * 0.1) as f32
    }

    #[test]
    fn zero_mean_drive_output_mean_stays_below_minus_sixty_dbfs() {
        const SETTLE_SAMPLES: usize = 96_000; // 2 s
        const WINDOW_SAMPLES: usize = 12_000; // 250 ms: 110 exact 440 Hz cycles
        const BLOCK: usize = 256;
        let mut engine = dc_block_test_demo_mix_engine();
        let mut left = vec![0.0_f32; BLOCK];
        let mut right = vec![0.0_f32; BLOCK];
        let mut index = 0_usize;
        let mut window_sum = 0.0_f64;

        while index < SETTLE_SAMPLES + WINDOW_SAMPLES {
            let frames = BLOCK.min(SETTLE_SAMPLES + WINDOW_SAMPLES - index);
            for n in 0..frames {
                let sample = dc_block_test_sine_sample(index + n);
                left[n] = sample;
                right[n] = sample;
            }
            engine.process_block(&mut left[..frames], &mut right[..frames]);
            if index + frames > SETTLE_SAMPLES {
                let start = SETTLE_SAMPLES.saturating_sub(index);
                for sample in &left[start..frames] {
                    window_sum += *sample as f64;
                }
            }
            index += frames;
        }

        let mean = window_sum / WINDOW_SAMPLES as f64;
        let mean_dbfs = 20.0 * mean.abs().max(1.0e-12).log10();
        eprintln!(
            "zero-mean Grinder output mean {mean} ({mean_dbfs} dBFS) over {WINDOW_SAMPLES} samples"
        );
        assert!(
            mean_dbfs < -60.0,
            "a zero-mean driven input must not leave a DC offset at the Grinder output: mean {mean} ({mean_dbfs} dBFS)"
        );
    }

    #[test]
    fn dc_offset_converges_on_the_fully_wet_path_after_settling() {
        const SETTLE_SAMPLES: usize = 96_000; // 2 s
        const WINDOW_SAMPLES: usize = 4_800; // 100 ms: integer cycles of every partial
        const BLOCK: usize = 256;
        let mut clean_engine = dc_block_test_engine();
        let mut offset_engine = dc_block_test_engine();
        let mut clean_left = vec![0.0_f32; BLOCK];
        let mut clean_right = vec![0.0_f32; BLOCK];
        let mut offset_left = vec![0.0_f32; BLOCK];
        let mut offset_right = vec![0.0_f32; BLOCK];
        let mut index = 0_usize;
        let mut early_difference_sum = 0.0_f64;
        let mut late_difference_sum = 0.0_f64;
        let mut late_difference_energy = 0.0_f64;

        while index < SETTLE_SAMPLES + WINDOW_SAMPLES {
            let frames = BLOCK.min(SETTLE_SAMPLES + WINDOW_SAMPLES - index);
            for n in 0..frames {
                let clean = dc_block_test_twelve_partial_sample(index + n, 0.0);
                let offset = dc_block_test_twelve_partial_sample(index + n, 0.1);
                clean_left[n] = clean;
                clean_right[n] = clean;
                offset_left[n] = offset;
                offset_right[n] = offset;
            }
            clean_engine.process_block(&mut clean_left[..frames], &mut clean_right[..frames]);
            offset_engine.process_block(&mut offset_left[..frames], &mut offset_right[..frames]);
            let early_end = (index + frames).min(480);
            if index < early_end {
                for i in 0..early_end - index {
                    early_difference_sum += (offset_left[i] - clean_left[i]) as f64;
                }
            }
            if index + frames > SETTLE_SAMPLES {
                let start = SETTLE_SAMPLES.saturating_sub(index);
                for i in start..frames {
                    let difference = (offset_left[i] - clean_left[i]) as f64;
                    late_difference_sum += difference;
                    late_difference_energy += difference * difference;
                }
            }
            index += frames;
        }

        let early_mean = early_difference_sum / 480.0;
        let late_mean = late_difference_sum / WINDOW_SAMPLES as f64;
        let late_rms = (late_difference_energy / WINDOW_SAMPLES as f64).sqrt();
        eprintln!(
            "offset Grinder difference: early mean {early_mean}, late mean {late_mean}, late RMS {late_rms}"
        );
        // The fixture measures -0.0117 for the +0.1 offset; dropping the offset gives 0.
        assert!(
            early_mean.abs() > 0.005,
            "the +0.1 offset must produce an audible difference before settling, got early mean {early_mean}"
        );
        assert!(
            late_mean.abs() < 1.0e-4,
            "offset and offset-free fully-wet outputs must converge: late mean difference {late_mean} is not below 1e-4"
        );
        assert!(
            late_rms < 1.0e-4,
            "offset and offset-free fully-wet outputs must converge: late RMS difference {late_rms} is not below 1e-4"
        );
    }

    #[test]
    fn engine_reset_clears_both_dc_blockers() {
        const PRE_ROLL_SAMPLES: usize = 4_096;
        const BLOCK: usize = 128;
        let mut engine = dc_block_test_engine();
        let mut left = vec![0.0_f32; BLOCK];
        let mut right = vec![0.0_f32; BLOCK];

        for block in 0..PRE_ROLL_SAMPLES / BLOCK {
            for n in 0..BLOCK {
                let sample = dc_block_test_twelve_partial_sample(block * BLOCK + n, 0.1);
                left[n] = sample;
                right[n] = sample;
            }
            engine.process_block(&mut left, &mut right);
        }

        engine.reset();

        left.fill(0.0);
        right.fill(0.0);
        engine.process_block(&mut left, &mut right);
        let mut fresh_zero_left = vec![0.0_f32; BLOCK];
        let mut fresh_zero_right = vec![0.0_f32; BLOCK];
        let mut fresh_zero_engine = dc_block_test_engine();
        fresh_zero_engine.process_block(&mut fresh_zero_left, &mut fresh_zero_right);
        assert_eq!(
            left, fresh_zero_left,
            "the reset engine's silence block must match a fresh engine's silence block"
        );
        assert_eq!(
            right, fresh_zero_right,
            "the reset engine's silence block must match a fresh engine's silence block"
        );

        let mut engine_left = vec![0.0_f32; BLOCK];
        let mut engine_right = vec![0.0_f32; BLOCK];
        let mut fresh_left = vec![0.0_f32; BLOCK];
        let mut fresh_right = vec![0.0_f32; BLOCK];
        for n in 0..BLOCK {
            let sample = dc_block_test_twelve_partial_sample(10_000 + n, 0.0);
            engine_left[n] = sample;
            engine_right[n] = sample;
            fresh_left[n] = sample;
            fresh_right[n] = sample;
        }
        engine.process_block(&mut engine_left, &mut engine_right);
        fresh_zero_engine.process_block(&mut fresh_left, &mut fresh_right);
        assert_eq!(
            engine_left, fresh_left,
            "the reset engine's next left block must match a fresh engine with the same silence history"
        );
        assert_eq!(
            engine_right, fresh_right,
            "the reset engine's next right block must match a fresh engine with the same silence history"
        );
    }
}
