//! Crust — Sourdaw's true-peak mastering limiter.
//!
//! Look-ahead limiting against an ITU-R BS.1770-4 inter-sample peak detector,
//! with saturation, optional multiband operation, M/S processing, dither and a
//! full EBU R 128 loudness meter set for the panel.
//!
//! Compiles to both native (Rust library) and WASM (AudioWorklet).

pub mod bands;
pub mod engine;
pub mod limiter;
pub mod oversample;
pub mod params;
pub mod saturator;

use crate::primitives::sanitize_block;
use engine::CrustEngine;
use wasm_bindgen::prelude::*;

/// WASM-exported Crust instance for AudioWorklet. An *effect*: it processes
/// input audio rather than generating it.
#[wasm_bindgen]
pub struct CrustInstance {
    engine: CrustEngine,
    input_left: Vec<f32>,
    input_right: Vec<f32>,
    output_left: Vec<f32>,
    output_right: Vec<f32>,
    scheduled_mix: Vec<f32>,
    nan_flush_count: u64,
}

#[wasm_bindgen]
impl CrustInstance {
    #[wasm_bindgen(constructor)]
    pub fn new(sample_rate: f32) -> Self {
        let block_size = 4096;
        Self {
            engine: CrustEngine::new(sample_rate),
            input_left: vec![0.0; block_size],
            input_right: vec![0.0; block_size],
            output_left: vec![0.0; block_size],
            output_right: vec![0.0; block_size],
            scheduled_mix: vec![0.0; block_size],
            nan_flush_count: 0,
        }
    }

    /// Pointer to the input left buffer — the caller writes input audio here.
    pub fn get_input_left_ptr(&mut self) -> *mut f32 {
        self.input_left.as_mut_ptr()
    }

    /// Pointer to the input right buffer.
    pub fn get_input_right_ptr(&mut self) -> *mut f32 {
        self.input_right.as_mut_ptr()
    }

    /// Set a parameter by its snake_case engine name.
    pub fn set_param(&mut self, name: &str, value: f32) {
        self.engine.set_param(name, value);
    }

    /// Clear the held true-peak maximum behind the panel's TP reset.
    pub fn reset_true_peak(&mut self) {
        self.engine.reset_true_peak();
    }

    /// Process a block. Input must already be written to the input buffers.
    /// Returns a pointer to the output left buffer.
    pub fn process(&mut self, block_size: u32) -> *const f32 {
        self.process_inner(block_size, None)
    }

    /// Preallocated per-frame saturation mix input, expressed in percent.
    pub fn get_sat_mix_automation_ptr(&mut self) -> *mut f32 {
        self.scheduled_mix.as_mut_ptr()
    }

    /// Process one whole block while applying mix values from first_active onward.
    pub fn process_with_sat_mix_automation(
        &mut self,
        block_size: u32,
        first_active: u32,
    ) -> *const f32 {
        self.process_inner(block_size, Some(first_active as usize))
    }

    /// Pointer to the output right buffer (call after `process`).
    pub fn get_right_ptr(&self) -> *const f32 {
        self.output_right.as_ptr()
    }

    /// Number of non-finite output samples scrubbed to silence since
    /// construction. Non-zero means a poisoned block was caught at the wasm
    /// output boundary and surfaced for health telemetry.
    pub fn get_nan_flush_count(&self) -> f64 {
        self.nan_flush_count as f64
    }

    pub fn get_gr_db(&self) -> f32 {
        self.engine.meters().gr_db
    }

    pub fn get_input_db(&self) -> f32 {
        self.engine.meters().input_db
    }

    pub fn get_output_db(&self) -> f32 {
        self.engine.meters().output_db
    }

    pub fn get_lufs_integrated(&self) -> f32 {
        self.engine.meters().lufs_integrated
    }

    pub fn get_lufs_short_term(&self) -> f32 {
        self.engine.meters().lufs_short_term
    }

    pub fn get_lufs_momentary(&self) -> f32 {
        self.engine.meters().lufs_momentary
    }

    pub fn get_lra(&self) -> f32 {
        self.engine.meters().lra
    }

    /// Held true-peak maximum in dBTP.
    pub fn get_true_peak_max(&self) -> f32 {
        self.engine.meters().true_peak_max
    }

    /// 1.0 when the held true-peak maximum is above the configured ceiling.
    pub fn get_true_peak_exceeded(&self) -> f32 {
        if self.engine.meters().true_peak_exceeded {
            1.0
        } else {
            0.0
        }
    }

    /// Delay imposed on the audio path, in samples, for host compensation.
    pub fn get_latency_samples(&self) -> u32 {
        self.engine.latency_samples() as u32
    }
}

impl CrustInstance {
    fn process_inner(&mut self, block_size: u32, first_active: Option<usize>) -> *const f32 {
        let size = (block_size as usize).min(self.input_left.len());
        self.output_left[..size].copy_from_slice(&self.input_left[..size]);
        self.output_right[..size].copy_from_slice(&self.input_right[..size]);
        match first_active {
            Some(offset) => self.engine.process_block_with_mix(
                &mut self.output_left[..size],
                &mut self.output_right[..size],
                Some(&self.scheduled_mix[..size]),
                offset,
            ),
            None => self.engine.process_block(
                &mut self.output_left[..size],
                &mut self.output_right[..size],
            ),
        }
        self.nan_flush_count += sanitize_block(&mut self.output_left[..size]) as u64;
        self.nan_flush_count += sanitize_block(&mut self.output_right[..size]) as u64;
        self.output_left.as_ptr()
    }
}

#[cfg(test)]
mod scheduled_mix_tests {
    use super::CrustInstance;

    const BLOCK: usize = 128;

    fn configured(mix: f32) -> CrustInstance {
        let mut instance = CrustInstance::new(48_000.0);
        for (name, value) in [
            ("oversampling", 1.0),
            ("sat_enabled", 1.0),
            ("sat_algorithm", 1.0),
            ("sat_drive", 12.0),
            ("sat_mix", mix),
            ("true_peak", 0.0),
        ] {
            instance.set_param(name, value);
        }
        instance
    }

    fn input(instance: &mut CrustInstance, block: usize) {
        for i in 0..BLOCK {
            let sample = 0.2
                * (std::f32::consts::TAU * 3_000.0 * (block * BLOCK + i) as f32 / 48_000.0).sin();
            instance.input_left[i] = sample;
            instance.input_right[i] = sample;
        }
    }

    #[test]
    fn scheduled_constant_preserves_fixed_block_output_meters_and_latency() {
        let mut fixed = configured(50.0);
        let mut scheduled = configured(50.0);
        fixed.set_param("dither", 3.0);
        scheduled.set_param("dither", 3.0);
        fixed.set_param("output_bit_depth", 16.0);
        scheduled.set_param("output_bit_depth", 16.0);
        scheduled.scheduled_mix[..BLOCK].fill(50.0);
        let latency = fixed.get_latency_samples();
        for block in 0..32 {
            input(&mut fixed, block);
            input(&mut scheduled, block);
            fixed.process(BLOCK as u32);
            scheduled.process_with_sat_mix_automation(BLOCK as u32, 0);
            assert_eq!(&fixed.output_left[..BLOCK], &scheduled.output_left[..BLOCK]);
            assert_eq!(
                &fixed.output_right[..BLOCK],
                &scheduled.output_right[..BLOCK]
            );
            assert_eq!(fixed.get_gr_db(), scheduled.get_gr_db());
            assert_eq!(fixed.get_input_db(), scheduled.get_input_db());
            assert_eq!(fixed.get_output_db(), scheduled.get_output_db());
            assert_eq!(scheduled.get_latency_samples(), latency);
        }
    }

    fn envelope(frame: usize) -> f32 {
        match frame {
            0..=516 => 25.0,
            517..=776 => 50.0,
            777..=1030 => 0.0,
            1031..=2058 => 50.0 * (frame - 1031) as f32 / (2058 - 1031) as f32,
            _ => 50.0,
        }
    }

    #[test]
    fn scheduled_mix_lands_on_exact_latency_adjusted_frame() {
        let mut automated = configured(25.0);
        let mut dry = configured(0.0);
        let mut wet = configured(100.0);
        let latency = automated.get_latency_samples() as usize;
        let mut audible_difference = false;
        for block in 0..32 {
            for instance in [&mut automated, &mut dry, &mut wet] {
                input(instance, block);
            }
            for i in 0..BLOCK {
                let frame = block * BLOCK + i;
                // Deliberately wrong until the first active frame: the saved 25%
                // must remain in force until the offset, even within a block.
                automated.scheduled_mix[i] = if frame < 517 { 100.0 } else { envelope(frame) };
            }
            let first_active = if block < 4 {
                BLOCK
            } else if block == 4 {
                5
            } else {
                0
            };
            automated.process_with_sat_mix_automation(BLOCK as u32, first_active as u32);
            dry.process(BLOCK as u32);
            wet.process(BLOCK as u32);
            for i in 0..BLOCK {
                let frame = block * BLOCK + i;
                if let Some(source_frame) = frame.checked_sub(latency) {
                    let mix = envelope(source_frame) * 0.01;
                    let expected =
                        dry.output_left[i] + (wet.output_left[i] - dry.output_left[i]) * mix;
                    let actual = automated.output_left[i];
                    assert!(
                        (actual - expected).abs() < 1e-6,
                        "frame {frame}, source {source_frame}: {actual} != {expected}"
                    );
                    audible_difference |= (wet.output_left[i] - dry.output_left[i]).abs() > 1e-4;
                }
            }
            assert_eq!(automated.get_latency_samples() as usize, latency);
        }
        assert!(
            audible_difference,
            "stimulus must exercise nonlinear saturation"
        );
        assert!(
            automated.get_gr_db() > -0.01,
            "stimulus must not trigger limiting"
        );
    }
}
