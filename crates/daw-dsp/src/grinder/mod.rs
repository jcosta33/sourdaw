//! Grinder — Sourdaw's amp simulator, cabinet loader, pedalboard host,
//! and neural-capture playback engine.
//!
//! Hybrid system: white-box circuit modeling + black-box neural capture,
//! low-latency cabinet processing, and progressive-disclosure UX.
//!
//! Compiles to both native (Rust library) and WASM (AudioWorklet).

pub mod cabinet;
pub mod dc_block;
pub mod engine;
pub mod input;
pub mod nam;
pub mod neural;
pub mod oversample;
pub mod params;
pub mod pedals;
pub mod power_amp;
pub mod probe;
mod probe_step;
pub mod tone_stack;
pub mod transformer;
pub mod triode;

use crate::primitives::sanitize_block;
use engine::GrinderEngine;
use params::GRINDER_AUTOMATABLE_PARAM_COUNT;
use wasm_bindgen::prelude::*;

const MAX_GRINDER_BLOCK_SIZE: usize = 2048;
const GRINDER_AUTOMATION_BUFFER_SIZE: usize =
    GRINDER_AUTOMATABLE_PARAM_COUNT + GRINDER_AUTOMATABLE_PARAM_COUNT * MAX_GRINDER_BLOCK_SIZE;

/// WASM-exported Grinder instance for AudioWorklet.
#[wasm_bindgen]
pub struct GrinderInstance {
    engine: GrinderEngine,
    input_left: Vec<f32>,
    input_right: Vec<f32>,
    output_left: Vec<f32>,
    output_right: Vec<f32>,
    automation_values: Vec<f32>,
    nan_flush_count: u64,
}

#[wasm_bindgen]
impl GrinderInstance {
    #[wasm_bindgen(constructor)]
    pub fn new(sample_rate: f32) -> Self {
        Self {
            engine: GrinderEngine::new(sample_rate),
            input_left: vec![0.0; MAX_GRINDER_BLOCK_SIZE],
            input_right: vec![0.0; MAX_GRINDER_BLOCK_SIZE],
            output_left: vec![0.0; MAX_GRINDER_BLOCK_SIZE],
            output_right: vec![0.0; MAX_GRINDER_BLOCK_SIZE],
            automation_values: vec![0.0; GRINDER_AUTOMATION_BUFFER_SIZE],
            nan_flush_count: 0,
        }
    }

    pub fn get_input_left_ptr(&mut self) -> *mut f32 {
        self.input_left.as_mut_ptr()
    }

    pub fn get_input_right_ptr(&mut self) -> *mut f32 {
        self.input_right.as_mut_ptr()
    }

    pub fn get_output_left_ptr(&self) -> *const f32 {
        self.output_left.as_ptr()
    }

    pub fn get_automation_values_ptr(&mut self) -> *mut f32 {
        self.automation_values.as_mut_ptr()
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        self.engine.set_param(name, value);
    }

    pub fn restore_parameter_default(&mut self, name: &str) -> bool {
        self.engine.restore_parameter_default(name)
    }

    /// Load a real .nam capture into the neural stage. Control-path only:
    /// parses the full model (weights, config, architecture) and prewarms it.
    /// Returns the named rejection reason for unsupported or inconsistent
    /// files — nothing is ever substituted.
    pub fn load_neural_model(&mut self, json: &str) -> Result<(), JsValue> {
        self.engine
            .load_neural_model(json)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    /// Whether a real imported .nam model is loaded (distinct from the
    /// builtin slots and the legacy derived profile).
    pub fn has_loaded_neural_model(&self) -> bool {
        self.engine.has_loaded_neural_model()
    }

    /// Clear every amp stage's runtime state without disturbing parameters,
    /// so filter memories, envelopes, cabinet ring buffers and meters do not
    /// carry one playhead position into another on transport stop or seek.
    pub fn reset(&mut self) {
        self.engine.reset();
    }

    /// Run the plucked test note through a fresh reset of this instance's stages
    /// and return two steady-state periods plus stage levels as JSON.
    /// Control-path only: call only on a separate non-audio-thread instance.
    pub fn probe_stages(&mut self) -> Result<String, JsValue> {
        let result = self.engine.probe_stages();
        serde_json::to_string(&result).map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn process(&mut self, block_size: u32) -> *const f32 {
        let size = block_size as usize;
        if size > MAX_GRINDER_BLOCK_SIZE {
            return std::ptr::null();
        }

        self.output_left[..size].copy_from_slice(&self.input_left[..size]);
        self.output_right[..size].copy_from_slice(&self.input_right[..size]);

        self.engine.process_block(
            &mut self.output_left[..size],
            &mut self.output_right[..size],
        );

        self.nan_flush_count += sanitize_block(&mut self.output_left[..size]) as u64;
        self.nan_flush_count += sanitize_block(&mut self.output_right[..size]) as u64;

        self.output_left.as_ptr()
    }

    pub fn process_automated(&mut self, block_size: u32) -> *const f32 {
        let size = block_size as usize;
        if size > MAX_GRINDER_BLOCK_SIZE {
            return std::ptr::null();
        }

        self.output_left[..size].copy_from_slice(&self.input_left[..size]);
        self.output_right[..size].copy_from_slice(&self.input_right[..size]);

        self.engine.process_block_automated(
            &mut self.output_left[..size],
            &mut self.output_right[..size],
            &self.automation_values,
            MAX_GRINDER_BLOCK_SIZE,
        );

        self.nan_flush_count += sanitize_block(&mut self.output_left[..size]) as u64;
        self.nan_flush_count += sanitize_block(&mut self.output_right[..size]) as u64;

        self.output_left.as_ptr()
    }

    /// Number of non-finite output samples scrubbed to silence since
    /// construction (DSP-8). Non-zero means a poisoned block was caught at the
    /// wasm output boundary and surfaced for health telemetry.
    pub fn get_nan_flush_count(&self) -> f64 {
        self.nan_flush_count as f64
    }

    pub fn get_right_ptr(&self) -> *const f32 {
        self.output_right.as_ptr()
    }

    pub fn get_input_db(&self) -> f32 {
        self.engine.input_db()
    }
    pub fn get_preamp_db(&self) -> f32 {
        self.engine.preamp_db()
    }
    pub fn get_power_amp_db(&self) -> f32 {
        self.engine.power_amp_db()
    }
    pub fn get_output_db(&self) -> f32 {
        self.engine.output_db()
    }
    pub fn get_gate_open(&self) -> f32 {
        self.engine.gate_open()
    }
    pub fn get_gate_envelope_db(&self) -> f32 {
        self.engine.gate_envelope_db()
    }
    pub fn get_sag_voltage(&self) -> f32 {
        self.engine.sag_voltage()
    }
    pub fn get_latency_samples(&self) -> u32 {
        self.engine.latency_samples()
    }
    /// Static per-tier CPU estimate for the selected neural tier and budget —
    /// not a measurement of the running host. Present it as an expected cost,
    /// never as observed load.
    pub fn get_neural_cpu_percent(&self) -> f32 {
        self.engine.neural_cpu_percent()
    }
    pub fn get_neural_warmup_progress(&self) -> f32 {
        self.engine.neural_warmup_progress()
    }
}

#[cfg(test)]
mod automatable_param_contract {
    use super::params::{
        normalize_automatable_param, GrinderAutomatableParamDomain,
        GRINDER_AUTOMATABLE_PARAM_CONTRACT,
    };

    #[derive(Debug, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct WebAutomatableParamDescriptor {
        name: String,
        min_value: f32,
        max_value: f32,
        default_value: f32,
        domain: GrinderAutomatableParamDomain,
    }

    #[test]
    fn native_and_web_registries_match() {
        let native = GRINDER_AUTOMATABLE_PARAM_CONTRACT
            .iter()
            .map(|param| {
                (
                    param.name,
                    param.minimum,
                    param.maximum,
                    param.default,
                    param.domain,
                )
            })
            .collect::<Vec<_>>();
        let expected = vec![
            ("gain", 0.0, 10.0, 5.0, GrinderAutomatableParamDomain::Raw),
            ("bass", 0.0, 10.0, 5.0, GrinderAutomatableParamDomain::Raw),
            ("mid", 0.0, 10.0, 5.0, GrinderAutomatableParamDomain::Raw),
            ("treble", 0.0, 10.0, 5.0, GrinderAutomatableParamDomain::Raw),
            (
                "presence",
                0.0,
                10.0,
                5.0,
                GrinderAutomatableParamDomain::Raw,
            ),
            (
                "resonance",
                0.0,
                10.0,
                5.0,
                GrinderAutomatableParamDomain::Raw,
            ),
            ("master", 0.0, 10.0, 5.0, GrinderAutomatableParamDomain::Raw),
            (
                "inputGain",
                -24.0,
                24.0,
                0.0,
                GrinderAutomatableParamDomain::DecibelsToLinear,
            ),
            (
                "outputGain",
                -24.0,
                24.0,
                0.0,
                GrinderAutomatableParamDomain::DecibelsToLinear,
            ),
            (
                "transformerDrive",
                0.0,
                1.0,
                0.3,
                GrinderAutomatableParamDomain::Raw,
            ),
            (
                "negFeedback",
                0.0,
                1.0,
                0.5,
                GrinderAutomatableParamDomain::Raw,
            ),
        ];

        assert_eq!(native, expected);

        let web_contract: Vec<WebAutomatableParamDescriptor> = serde_json::from_str(include_str!(
            "../../../../src/modules/AudioEngine/services/grinderAudioParamContract.json"
        ))
        .expect("web Grinder AudioParam contract must remain valid JSON");
        let web = web_contract
            .iter()
            .map(|param| {
                (
                    param.name.as_str(),
                    param.min_value,
                    param.max_value,
                    param.default_value,
                    param.domain,
                )
            })
            .collect::<Vec<_>>();

        assert_eq!(
            web, native,
            "native and web Grinder parameter registries diverged"
        );
        assert_eq!(normalize_automatable_param("gain", -1.0), Some(0.0));
        assert_eq!(normalize_automatable_param("gain", 12.0), Some(10.0));
        assert_eq!(normalize_automatable_param("inputGain", 12.0), Some(12.0));
        assert_eq!(normalize_automatable_param("outputGain", 30.0), Some(24.0));
        assert_eq!(normalize_automatable_param("negFeedback", f32::NAN), None);
    }
}

#[cfg(test)]
mod nonfinite_recovery_tests {
    use super::params::{get_automatable_param_index, GRINDER_AUTOMATABLE_PARAM_COUNT};
    use super::{GrinderInstance, MAX_GRINDER_BLOCK_SIZE};

    const BLOCK: usize = 128;
    const POISON_FRAME: usize = 37;
    const WARMUP_BLOCKS: usize = 4;
    const RECOVERY_BLOCKS: usize = 4;
    const SILENCE_BLOCKS: usize = 200;
    const REOPEN_BLOCKS: usize = 8;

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

    fn configure_instance(input_mode: f32) -> GrinderInstance {
        let mut instance = GrinderInstance::new(48_000.0);
        instance.set_param("inputMode", input_mode);
        instance.set_param("gateEnabled", 1.0);
        instance.set_param("gateThreshold", -40.0);
        instance.set_param("gateAttack", 2.0);
        instance.set_param("gateRelease", 20.0);
        instance.set_param("channel", 1.0);
        instance
    }

    fn write_inputs(instance: &mut GrinderInstance, left_vals: &[f32], right_vals: &[f32]) {
        let len = left_vals.len().min(right_vals.len());
        assert!(len <= MAX_GRINDER_BLOCK_SIZE);
        let in_l = instance.get_input_left_ptr();
        let in_r = instance.get_input_right_ptr();
        for i in 0..len {
            // SAFETY: `in_l` points to `MAX_GRINDER_BLOCK_SIZE` (2048) samples allocated in
            // `GrinderInstance::new`, and `i < len <= 2048` with no aliasing refs.
            let left_offset = unsafe { in_l.add(i) };
            // SAFETY: `in_r` points to `MAX_GRINDER_BLOCK_SIZE` (2048) samples allocated in
            // `GrinderInstance::new`, and `i < len <= 2048` with no aliasing refs.
            let right_offset = unsafe { in_r.add(i) };
            // SAFETY: `left_offset` is in bounds of the input buffer allocated in
            // `GrinderInstance::new`, with no aliasing refs.
            unsafe { *left_offset = left_vals[i] };
            // SAFETY: `right_offset` is in bounds of the input buffer allocated in
            // `GrinderInstance::new`, with no aliasing refs.
            unsafe { *right_offset = right_vals[i] };
        }
    }

    fn write_automation(
        instance: &mut GrinderInstance,
        frames: usize,
        start_sample: usize,
        offset: usize,
    ) {
        let ptr = instance.get_automation_values_ptr();
        let total_len = GRINDER_AUTOMATABLE_PARAM_COUNT
            + GRINDER_AUTOMATABLE_PARAM_COUNT * MAX_GRINDER_BLOCK_SIZE;
        // SAFETY: `ptr` points to `automation_values` of length `GRINDER_AUTOMATION_BUFFER_SIZE`
        // (`total_len`), allocated in `GrinderInstance::new` and never resized.
        let buf = unsafe { std::slice::from_raw_parts_mut(ptr, total_len) };
        buf.fill(0.0);

        let gain_idx = get_automatable_param_index("gain").unwrap();
        let input_gain_idx = get_automatable_param_index("inputGain").unwrap();
        let master_idx = get_automatable_param_index("master").unwrap();

        buf[gain_idx] = frames as f32;
        buf[input_gain_idx] = frames as f32;
        buf[master_idx] = frames as f32;

        for f in 0..frames {
            let phase = ((start_sample + offset + f) as f32 * 0.01).sin();
            buf[GRINDER_AUTOMATABLE_PARAM_COUNT + gain_idx * MAX_GRINDER_BLOCK_SIZE + f] =
                5.5 + 1.5 * phase;
            buf[GRINDER_AUTOMATABLE_PARAM_COUNT + input_gain_idx * MAX_GRINDER_BLOCK_SIZE + f] =
                3.0 * phase;
            buf[GRINDER_AUTOMATABLE_PARAM_COUNT + master_idx * MAX_GRINDER_BLOCK_SIZE + f] =
                5.0 + phase;
        }
    }

    fn read_outputs(
        instance: &GrinderInstance,
        out_l: *const f32,
        frames: usize,
    ) -> (Vec<f32>, Vec<f32>) {
        assert!(!out_l.is_null());
        let out_r = instance.get_right_ptr();
        // SAFETY: `out_l` points to `output_left` of length `MAX_GRINDER_BLOCK_SIZE` (2048)
        // samples, `frames <= 2048`, and `instance` is not mutated while the slice is copied out.
        let left = unsafe { std::slice::from_raw_parts(out_l, frames).to_vec() };
        // SAFETY: `out_r` points to `output_right` of length `MAX_GRINDER_BLOCK_SIZE` (2048)
        // samples, `frames <= 2048`, and `instance` is not mutated while the slice is copied out.
        let right = unsafe { std::slice::from_raw_parts(out_r, frames).to_vec() };
        (left, right)
    }

    fn assert_instances_match(
        actual: &mut GrinderInstance,
        reference: &mut GrinderInstance,
        left: &[f32],
        right: &[f32],
        context: &str,
    ) {
        write_inputs(actual, left, right);
        write_inputs(reference, left, right);
        let actual_out = actual.process(left.len() as u32);
        let actual_pair = read_outputs(actual, actual_out, left.len());
        let reference_out = reference.process(left.len() as u32);
        let reference_pair = read_outputs(reference, reference_out, left.len());
        assert_all_meters_finite(actual, context);
        for i in 0..left.len() {
            assert_eq!(
                actual_pair.0[i].to_bits(),
                reference_pair.0[i].to_bits(),
                "{context}: left mismatch at frame {i}"
            );
            assert_eq!(
                actual_pair.1[i].to_bits(),
                reference_pair.1[i].to_bits(),
                "{context}: right mismatch at frame {i}"
            );
        }
    }

    fn fill_sine(left: &mut [f32], right: &mut [f32], start_sample: usize) {
        for (i, (l, r)) in left.iter_mut().zip(right.iter_mut()).enumerate() {
            let phase = ((start_sample + i) as f32 * 2.0 * std::f32::consts::PI * 220.0) / 48_000.0;
            let sample = phase.sin() * 0.25;
            *l = sample;
            *r = sample;
        }
    }

    fn assert_all_meters_finite(instance: &GrinderInstance, context: &str) {
        for (name, val) in [
            ("input_db", instance.get_input_db()),
            ("preamp_db", instance.get_preamp_db()),
            ("power_amp_db", instance.get_power_amp_db()),
            ("output_db", instance.get_output_db()),
            ("gate_open", instance.get_gate_open()),
            ("gate_envelope_db", instance.get_gate_envelope_db()),
            ("sag_voltage", instance.get_sag_voltage()),
        ] {
            assert!(
                val.is_finite(),
                "{context}: {name} became non-finite ({val})"
            );
        }
    }

    fn run_instance_nonfinite_recovery(
        input_mode: f32,
        invalid: f32,
        automated: bool,
        poisoned_channels: PoisonedChannels,
    ) {
        let mut instance = configure_instance(input_mode);
        let mut reference = configure_instance(input_mode);

        let mut in_l = [0.0_f32; BLOCK];
        let mut in_r = [0.0_f32; BLOCK];

        let run_block =
            |inst: &mut GrinderInstance, l: &[f32], r: &[f32], base: usize, off: usize| {
                write_inputs(inst, l, r);
                let out_l = if automated {
                    write_automation(inst, l.len(), base, off);
                    inst.process_automated(l.len() as u32)
                } else {
                    inst.process(l.len() as u32)
                };
                let (ol, or) = read_outputs(inst, out_l, l.len());
                assert!(
                    ol.iter().chain(or.iter()).all(|s| s.is_finite()),
                    "GrinderInstance output must always be finite after boundary scrub"
                );
                (ol, or)
            };

        // 1. Warm up with finite audio
        for b in 0..WARMUP_BLOCKS {
            let base = b * BLOCK;
            fill_sine(&mut in_l, &mut in_r, base);
            run_block(&mut instance, &in_l, &in_r, base, 0);
            run_block(&mut reference, &in_l, &in_r, base, 0);
        }
        assert_eq!(instance.get_nan_flush_count(), 0.0);
        assert!(
            instance.get_gate_open() > 0.99,
            "gate should be open after warmup"
        );

        // 2. Inject one poisoned frame on the selected channel(s); reference omits that frame
        let poison_base = WARMUP_BLOCKS * BLOCK;
        fill_sine(&mut in_l, &mut in_r, poison_base);
        let ref_l = in_l;
        let ref_r = in_r;
        if poisoned_channels.poisons_left() {
            in_l[POISON_FRAME] = invalid;
        }
        if poisoned_channels.poisons_right() {
            in_r[POISON_FRAME] = invalid;
        }

        run_block(&mut instance, &in_l, &in_r, poison_base, 0);
        run_block(
            &mut reference,
            &ref_l[..POISON_FRAME],
            &ref_r[..POISON_FRAME],
            poison_base,
            0,
        );
        run_block(
            &mut reference,
            &ref_l[POISON_FRAME + 1..],
            &ref_r[POISON_FRAME + 1..],
            poison_base,
            POISON_FRAME + 1,
        );

        assert_eq!(
            instance.get_nan_flush_count(),
            2.0,
            "stereo poisoned frame must increment nan_flush_count by 2.0 (mode={input_mode}, invalid={invalid}, automated={automated})"
        );
        assert_eq!(reference.get_nan_flush_count(), 0.0);
        assert_all_meters_finite(
            &instance,
            &format!("after poison (mode={input_mode}, invalid={invalid}, automated={automated})"),
        );

        // 3. Subsequent finite blocks recover and match healthy reference bit-for-bit
        for b in 0..RECOVERY_BLOCKS {
            let base = (WARMUP_BLOCKS + 1 + b) * BLOCK;
            fill_sine(&mut in_l, &mut in_r, base);
            let (act_l, act_r) = run_block(&mut instance, &in_l, &in_r, base, 0);
            let (exp_l, exp_r) = run_block(&mut reference, &in_l, &in_r, base, 0);
            assert_eq!(instance.get_nan_flush_count(), 2.0);
            assert_all_meters_finite(
                &instance,
                &format!("recovery block {b} (mode={input_mode}, invalid={invalid}, automated={automated})"),
            );
            for i in 0..BLOCK {
                assert_eq!(
                    act_l[i].to_bits(),
                    exp_l[i].to_bits(),
                    "recovery left mismatch at block {b} frame {i} (mode={input_mode}, invalid={invalid}, automated={automated})"
                );
                assert_eq!(
                    act_r[i].to_bits(),
                    exp_r[i].to_bits(),
                    "recovery right mismatch at block {b} frame {i} (mode={input_mode}, invalid={invalid}, automated={automated})"
                );
            }
        }

        // 4. Subsequent silence closes the gate cleanly and matches reference
        in_l.fill(0.0);
        in_r.fill(0.0);
        for b in 0..SILENCE_BLOCKS {
            let base = (WARMUP_BLOCKS + 1 + RECOVERY_BLOCKS + b) * BLOCK;
            let (act_l, act_r) = run_block(&mut instance, &in_l, &in_r, base, 0);
            let (exp_l, exp_r) = run_block(&mut reference, &in_l, &in_r, base, 0);
            assert_eq!(instance.get_nan_flush_count(), 2.0);
            for i in 0..BLOCK {
                assert_eq!(act_l[i].to_bits(), exp_l[i].to_bits());
                assert_eq!(act_r[i].to_bits(), exp_r[i].to_bits());
            }
        }
        assert!(
            instance.get_gate_open() < 0.001,
            "gate did not close cleanly on silence (mode={input_mode}, invalid={invalid}, automated={automated}): {}",
            instance.get_gate_open()
        );

        // 5. Finite audio after the closed-gate silence reopens the gate and matches
        //    the healthy reference.
        for b in 0..REOPEN_BLOCKS {
            let base = (WARMUP_BLOCKS + 1 + RECOVERY_BLOCKS + SILENCE_BLOCKS + b) * BLOCK;
            fill_sine(&mut in_l, &mut in_r, base);
            let (act_l, act_r) = run_block(&mut instance, &in_l, &in_r, base, 0);
            let (exp_l, exp_r) = run_block(&mut reference, &in_l, &in_r, base, 0);
            assert_eq!(instance.get_nan_flush_count(), 2.0);
            assert_all_meters_finite(
                &instance,
                &format!(
                    "reopen block {b} (mode={input_mode}, invalid={invalid}, automated={automated})"
                ),
            );
            for i in 0..BLOCK {
                assert_eq!(
                    act_l[i].to_bits(),
                    exp_l[i].to_bits(),
                    "reopen left mismatch at block {b} frame {i} (mode={input_mode}, invalid={invalid}, automated={automated})"
                );
                assert_eq!(
                    act_r[i].to_bits(),
                    exp_r[i].to_bits(),
                    "reopen right mismatch at block {b} frame {i} (mode={input_mode}, invalid={invalid}, automated={automated})"
                );
            }
        }
        assert!(
            instance.get_gate_open() > 0.99,
            "gate did not reopen after closed-gate silence (mode={input_mode}, invalid={invalid}, automated={automated}): {}",
            instance.get_gate_open()
        );
    }

    #[test]
    fn grinder_instance_recovers_after_non_finite_input_frames() {
        for input_mode in [0.0_f32, 1.0, 2.0] {
            for invalid in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
                for automated in [false, true] {
                    run_instance_nonfinite_recovery(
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
    fn grinder_instance_recovers_after_one_sided_non_finite_input_frames() {
        for invalid in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            for automated in [false, true] {
                for poisoned_channels in [PoisonedChannels::Left, PoisonedChannels::Right] {
                    run_instance_nonfinite_recovery(0.0, invalid, automated, poisoned_channels);
                }
            }
        }
    }

    #[test]
    fn grinder_instance_set_param_ignores_non_finite_values() {
        let cases = [
            ("outputMix", 0.85_f32),
            ("cleanBlend", 0.15),
            ("tubeBias", 0.58),
            ("limiterThreshold", -6.0),
            ("cabIrSlot", 1.0),
        ];

        for (name, finite_value) in cases {
            for invalid in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
                if name == "cabIrSlot" && invalid != f32::INFINITY {
                    continue;
                }
                let mut instance = configure_instance(0.0);
                let mut reference = configure_instance(0.0);
                instance.set_param(name, finite_value);
                reference.set_param(name, finite_value);

                let mut in_l = [0.0_f32; BLOCK];
                let mut in_r = [0.0_f32; BLOCK];
                for b in 0..WARMUP_BLOCKS {
                    fill_sine(&mut in_l, &mut in_r, b * BLOCK);
                    assert_instances_match(
                        &mut instance,
                        &mut reference,
                        &in_l,
                        &in_r,
                        "non-finite set_param warmup",
                    );
                }

                instance.set_param(name, invalid);
                for b in 0..RECOVERY_BLOCKS {
                    fill_sine(&mut in_l, &mut in_r, (WARMUP_BLOCKS + b) * BLOCK);
                    assert_instances_match(
                        &mut instance,
                        &mut reference,
                        &in_l,
                        &in_r,
                        &format!("set_param {name}={invalid} recovery block {b}"),
                    );
                }
            }
        }
    }

    #[test]
    fn grinder_instance_closed_gate_threshold_ignores_non_finite_values() {
        for invalid in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut instance = configure_instance(0.0);
            let mut reference = configure_instance(0.0);
            let mut in_l = [0.0_f32; BLOCK];
            let mut in_r = [0.0_f32; BLOCK];

            for b in 0..WARMUP_BLOCKS {
                fill_sine(&mut in_l, &mut in_r, b * BLOCK);
                assert_instances_match(
                    &mut instance,
                    &mut reference,
                    &in_l,
                    &in_r,
                    "closed-gate warmup",
                );
            }
            assert!(instance.get_gate_open() > 0.99);

            let silence = [0.0_f32; BLOCK];
            for b in 0..SILENCE_BLOCKS {
                assert_instances_match(
                    &mut instance,
                    &mut reference,
                    &silence,
                    &silence,
                    &format!("closed-gate silence block {b}"),
                );
            }
            assert!(instance.get_gate_open() < 0.001);

            instance.set_param("gateThreshold", invalid);

            for b in 0..REOPEN_BLOCKS {
                fill_sine(
                    &mut in_l,
                    &mut in_r,
                    (WARMUP_BLOCKS + SILENCE_BLOCKS + b) * BLOCK,
                );
                assert_instances_match(
                    &mut instance,
                    &mut reference,
                    &in_l,
                    &in_r,
                    &format!("gateThreshold={invalid} reopen block {b}"),
                );
            }
            assert!(
                instance.get_gate_open() > 0.99,
                "gate did not reopen after gateThreshold={invalid}: {}",
                instance.get_gate_open()
            );
        }
    }
}
