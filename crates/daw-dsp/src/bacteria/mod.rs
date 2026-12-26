//! Bacteria — Sourdaw's creative multi-effects framework.
//!
//! Multi-band modular processor with distortion, filtering, granular,
//! spectral, modulation, and routing capabilities. Supports 1–6 bands
//! with LR4 or linear-phase crossover, serial/parallel/mid-side routing,
//! and a unified modulation engine.
//!
//! Compiles to both native (Rust library) and WASM (AudioWorklet).

pub mod chorus;
pub mod convolution;
pub mod crossover;
pub mod distortion;
pub mod engine;
pub mod filter;
pub mod granular;
pub mod hilbert;
pub mod lofi;
pub mod modulation;
pub mod params;
pub mod spectral;
mod spring_body;
pub mod stft;
pub mod waveshaper;

use crate::primitives::sanitize_block;
use crossover::LinearCrossoverRevision;
use engine::BacteriaEngine;
use wasm_bindgen::prelude::*;

/// WASM-exported Bacteria instance for AudioWorklet.
#[wasm_bindgen]
pub struct BacteriaInstance {
    engine: BacteriaEngine,
    input_left: Vec<f32>,
    input_right: Vec<f32>,
    output_left: Vec<f32>,
    output_right: Vec<f32>,
    nan_flush_count: u64,
}

#[wasm_bindgen]
impl BacteriaInstance {
    #[wasm_bindgen(constructor)]
    pub fn new(sample_rate: f32) -> Self {
        Self::with_engine(BacteriaEngine::new(sample_rate))
    }

    pub fn with_corrected_linear_crossover(sample_rate: f32) -> Self {
        Self::with_engine(BacteriaEngine::with_linear_revision(
            sample_rate,
            LinearCrossoverRevision::Corrected,
        ))
    }

    /// Get pointer to input left buffer — caller writes input audio here.
    pub fn get_input_left_ptr(&mut self) -> *mut f32 {
        self.input_left.as_mut_ptr()
    }

    /// Get pointer to input right buffer.
    pub fn get_input_right_ptr(&mut self) -> *mut f32 {
        self.input_right.as_mut_ptr()
    }

    /// Set a parameter by name.
    pub fn set_param(&mut self, name: &str, value: f32) {
        self.engine.set_param(name, value);
    }

    /// Drop every stage's in-flight audio and restart the modulation clocks.
    ///
    /// For the engine-level events that must leave the device silent whatever
    /// it was doing — the engine being re-initialized, or a program change
    /// handing the bands to a different patch. A transport stop deliberately
    /// does not belong here: effect tails are supposed to survive it, and the
    /// worklet therefore never sends this on stop.
    pub fn reset(&mut self) {
        self.engine.reset();
    }

    /// Process a block. Input must already be written to input buffers.
    /// Returns pointer to output left buffer.
    pub fn process(&mut self, block_size: u32) -> *const f32 {
        let size = (block_size as usize).min(self.input_left.len());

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

    /// Number of non-finite output samples scrubbed to silence since
    /// construction (DSP-8). Non-zero means a poisoned block was caught at the
    /// wasm output boundary and surfaced for health telemetry.
    pub fn get_nan_flush_count(&self) -> f64 {
        self.nan_flush_count as f64
    }

    /// Get pointer to output right buffer (call after process).
    pub fn get_right_ptr(&self) -> *const f32 {
        self.output_right.as_ptr()
    }

    /// Get current input level in dB (for metering).
    pub fn get_input_db(&self) -> f32 {
        self.engine.current_input_db()
    }

    /// Get current output level in dB (for metering).
    pub fn get_output_db(&self) -> f32 {
        self.engine.current_output_db()
    }

    /// Get per-band levels packed as: [band0_db, band1_db, ... band5_db].
    pub fn get_band_levels_ptr(&self) -> *const f32 {
        self.engine.band_levels().as_ptr()
    }

    /// Get reported latency in samples.
    pub fn get_latency_samples(&self) -> u32 {
        self.engine.latency_samples()
    }

    /// Add a modulation assignment: `source_id` → `target_param` with scalar `amount`.
    ///
    /// Source IDs: 0=LFO1, 1=LFO2, 2=envelope follower, 3=Lorenz X, 4=Lorenz Z,
    /// 5=step sequencer, 6-13=macros 0-7.
    ///
    /// Target param IDs: 0=global mix, 1-6=band 0-5 gain (linear offset), and
    /// `16 + band*16 + slot` for one band's module parameters — slot 0 = drive,
    /// slot 1 = filter cutoff, in each knob's own units (additive offsets).
    /// Anything at or past `16 + 6*16` names nothing and is rejected.
    pub fn add_mod_assignment(&mut self, source_id: u8, target_param: u16, amount: f32) {
        self.engine
            .add_mod_assignment(source_id, target_param, amount);
    }

    /// Drop every modulation assignment; macro mappings are untouched.
    ///
    /// Removal, undo, and a patch reload arrive from the UI as one replacement
    /// of the whole table, spelled clear-then-re-add against the validated
    /// [`Self::add_mod_assignment`] path. Safe to call with the table empty.
    pub fn clear_mod_assignments(&mut self) {
        self.engine.clear_mod_assignments();
    }

    /// Add a macro mapping: macro `macro_index` (0-7) → `target_param`, remapped
    /// from the macro's 0-1 range into `[min_value, max_value]`.
    pub fn add_macro_mapping(
        &mut self,
        macro_index: u8,
        target_param: u16,
        min_value: f32,
        max_value: f32,
    ) {
        self.engine
            .add_macro_mapping(macro_index, target_param, min_value, max_value);
    }
}

impl BacteriaInstance {
    fn with_engine(engine: BacteriaEngine) -> Self {
        let block_size = 4096;
        Self {
            engine,
            input_left: vec![0.0; block_size],
            input_right: vec![0.0; block_size],
            output_left: vec![0.0; block_size],
            output_right: vec![0.0; block_size],
            nan_flush_count: 0,
        }
    }
}
