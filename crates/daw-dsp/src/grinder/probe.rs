//! Read-only plucked-note stage probe for Grinder.
//!
//! Runs a deterministic plucked A-string stimulus through a reset copy/reset of
//! `GrinderEngine` on the control path and extracts steady-state waveforms and
//! level taps from every stage in the signal chain.

use super::engine::GrinderEngine;
use std::f32::consts::PI;

pub const PROBE_NOTE_HZ: f32 = 110.0;
pub const PROBE_DURATION_SECONDS: f32 = 0.6;
pub const PROBE_PERIODS: u32 = 2;
pub const PROBE_WAVEFORM_POINTS: usize = 320;
const PROBE_TARGET_PEAK: f32 = 0.25;

pub(super) struct ProbeSampleFrame {
    pub(super) input: f32,
    pub(super) guitar: f32,
    pub(super) pre_pedals: [f32; 4],
    pub(super) preamp: f32,
    pub(super) tone_stack: f32,
    pub(super) neural_capture: f32,
    pub(super) amp_blend: f32,
    pub(super) power_amp: f32,
    pub(super) cabinet: f32,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrinderStageTap {
    pub id: String,
    pub enabled: bool,
    pub active: bool,
    pub peak_db: f32,
    pub rms_db: f32,
    pub waveform: Vec<f32>,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrinderStageProbeResult {
    pub sample_rate: f32,
    pub periods: u32,
    pub points_per_stage: usize,
    pub supply_voltage: f32,
    pub gate_open: f32,
    pub gate_envelope_db: f32,
    pub latency_samples: u32,
    pub engine_mode: String,
    pub neural_placement: String,
    pub input_db: f32,
    pub preamp_db: f32,
    pub power_amp_db: f32,
    pub output_db: f32,
    pub stages: Vec<GrinderStageTap>,
}

fn sanitize_sample_rate(sample_rate: f32) -> f32 {
    if sample_rate.is_finite() && sample_rate > 0.0 {
        sample_rate
    } else {
        48_000.0
    }
}

pub(super) fn synthesize_probe_note(sample_rate: f32) -> Vec<f32> {
    let sr = sanitize_sample_rate(sample_rate);
    let n = (sr * PROBE_DURATION_SECONDS).round().max(1.0) as usize;
    let mut samples = Vec::with_capacity(n);

    for i in 0..n {
        let t = i as f32 / sr;
        let mut sum = 0.0_f32;
        for harmonic in 1..=14 {
            let h = harmonic as f32;
            sum += (h * PI / 7.0).sin() * (h * PI / 4.0).sin() / h
                * (-h * 0.35).exp()
                * (2.0 * PI * PROBE_NOTE_HZ * h * t).sin();
        }
        samples.push(sum);
    }

    let peak = samples[..2000.min(n)]
        .iter()
        .copied()
        .map(f32::abs)
        .fold(0.0_f32, f32::max);
    if peak > 1.0e-12 {
        for sample in &mut samples {
            *sample = *sample / peak * PROBE_TARGET_PEAK;
        }
    }

    samples
}

fn window_peak_db(window: &[f32]) -> f32 {
    let max_abs = window
        .iter()
        .copied()
        .filter(|x| x.is_finite())
        .map(f32::abs)
        .fold(1.0e-6_f32, f32::max);
    20.0 * max_abs.log10()
}

fn extract_stage_tap(
    id: &str,
    enabled: bool,
    active: bool,
    window: &[f32],
    sample_rate: f32,
) -> GrinderStageTap {
    let sr = sanitize_sample_rate(sample_rate);
    let mut max_abs = 0.0_f32;
    let mut sum_sq = 0.0_f32;
    let mut finite_count = 0_usize;

    for &sample in window {
        if sample.is_finite() {
            let abs = sample.abs();
            if abs > max_abs {
                max_abs = abs;
            }
            sum_sq += sample * sample;
            finite_count += 1;
        }
    }

    let peak_db = 20.0 * max_abs.max(1.0e-6).log10();
    let rms = if finite_count > 0 {
        (sum_sq / finite_count as f32).sqrt()
    } else {
        0.0
    };
    let rms_db = 20.0 * rms.max(1.0e-6).log10();

    if window.len() < 2 {
        return GrinderStageTap {
            id: id.to_string(),
            enabled,
            active,
            peak_db,
            rms_db,
            waveform: vec![0.0_f32; PROBE_WAVEFORM_POINTS],
        };
    }

    let per = sr / PROBE_NOTE_HZ;
    let mean_len = ((5.0 * per).round() as usize).clamp(1, window.len());
    let mean = window[..mean_len].iter().sum::<f32>() / mean_len as f32;
    let pk = window
        .iter()
        .map(|&x| (x - mean).abs())
        .fold(0.0_f32, f32::max);

    if !mean.is_finite() || !pk.is_finite() || pk <= 1.0e-12 {
        return GrinderStageTap {
            id: id.to_string(),
            enabled,
            active,
            peak_db,
            rms_db,
            waveform: vec![0.0_f32; PROBE_WAVEFORM_POINTS],
        };
    }

    let two_periods_ceil = (2.0 * per).ceil() as usize;
    let search_end = two_periods_ceil
        .min(window.len().saturating_sub(two_periods_ceil + 2))
        .max(2)
        .min(window.len());
    let score_len = ((60.0 * sr / 48_000.0).round() as usize).max(1);
    let z = (1..search_end)
        .filter(|&i| window[i - 1] < mean && window[i] >= mean)
        .max_by(|&a, &b| {
            let score = |idx: usize| -> f32 {
                let end = (idx + score_len).min(window.len());
                window[idx..end].iter().sum::<f32>()
            };
            score(a).total_cmp(&score(b))
        })
        .unwrap_or(1);

    let max_index = (window.len().saturating_sub(2)) as f32;
    let span = 2.0 * per;
    let mut waveform = Vec::with_capacity(PROBE_WAVEFORM_POINTS);
    for j in 0..PROBE_WAVEFORM_POINTS {
        let p =
            (z as f32 - 0.5 + j as f32 * span / PROBE_WAVEFORM_POINTS as f32).clamp(0.0, max_index);
        let a = p as usize;
        let fr = p - a as f32;
        let interp = window[a] * (1.0 - fr) + window[a + 1] * fr;
        let normalized = (interp - mean) / pk;
        waveform.push(if normalized.is_finite() {
            normalized
        } else {
            0.0
        });
    }

    GrinderStageTap {
        id: id.to_string(),
        enabled,
        active,
        peak_db,
        rms_db,
        waveform,
    }
}

pub(super) fn run_stage_probe(engine: &mut GrinderEngine) -> GrinderStageProbeResult {
    engine.reset();

    let sr = sanitize_sample_rate(engine.sample_rate);
    let stimulus = synthesize_probe_note(sr);
    let n = stimulus.len();
    let window_len = ((sr * 0.0625).round() as usize).clamp(1, n);
    let window_start = n.saturating_sub(window_len);

    let mut input_win = Vec::with_capacity(window_len);
    let mut guitar_win = Vec::with_capacity(window_len);
    let mut pre_pedal_wins: [Vec<f32>; 4] = [
        Vec::with_capacity(window_len),
        Vec::with_capacity(window_len),
        Vec::with_capacity(window_len),
        Vec::with_capacity(window_len),
    ];
    let mut preamp_win = Vec::with_capacity(window_len);
    let mut tone_stack_win = Vec::with_capacity(window_len);
    let mut neural_capture_win = Vec::with_capacity(window_len);
    let mut amp_blend_win = Vec::with_capacity(window_len);
    let mut power_amp_win = Vec::with_capacity(window_len);
    let mut cabinet_win = Vec::with_capacity(window_len);

    for (i, &sample) in stimulus.iter().enumerate() {
        let frame = engine.process_probe_sample(sample);
        if i >= window_start {
            input_win.push(frame.input);
            guitar_win.push(frame.guitar);
            for (slot_idx, slot_win) in pre_pedal_wins.iter_mut().enumerate() {
                slot_win.push(frame.pre_pedals[slot_idx]);
            }
            preamp_win.push(frame.preamp);
            tone_stack_win.push(frame.tone_stack);
            neural_capture_win.push(frame.neural_capture);
            amp_blend_win.push(frame.amp_blend);
            power_amp_win.push(frame.power_amp);
            cabinet_win.push(frame.cabinet);
        }
    }

    let supply_voltage = engine.sag_voltage();
    let gate_open = engine.gate_open();
    let gate_envelope_db = engine.gate_envelope_db();
    let latency_samples = engine.latency_samples();
    let bypassed = engine.bypassed;
    let cab_enabled = engine.cab_enabled;
    let engine_mode = engine.engine_mode_id();
    let neural_placement = engine.neural_placement_id();
    let pre_slots = engine.pre_pedal_slots_in_order();

    engine.reset();

    let input_db = window_peak_db(&input_win);
    let preamp_db = window_peak_db(&amp_blend_win);
    let power_amp_db = window_peak_db(&power_amp_win);
    let output_db = window_peak_db(&cabinet_win);

    let circuit_amp_enabled = engine_mode != "capture";
    let neural_enabled = engine_mode != "circuit";
    let should_run_circuit_rig = !(engine_mode == "capture" && neural_placement == "rig");

    let mut stages = Vec::with_capacity(11);
    stages.push(extract_stage_tap(
        "guitar",
        true,
        !bypassed,
        &guitar_win,
        sr,
    ));

    for (slot_idx, (slot_id, slot_enabled)) in pre_slots.into_iter().enumerate() {
        stages.push(extract_stage_tap(
            slot_id,
            slot_enabled,
            !bypassed && slot_enabled,
            &pre_pedal_wins[slot_idx],
            sr,
        ));
    }

    stages.push(extract_stage_tap(
        "preamp",
        circuit_amp_enabled,
        !bypassed && circuit_amp_enabled,
        &preamp_win,
        sr,
    ));
    stages.push(extract_stage_tap(
        "toneStack",
        circuit_amp_enabled,
        !bypassed && circuit_amp_enabled,
        &tone_stack_win,
        sr,
    ));
    stages.push(extract_stage_tap(
        "neuralCapture",
        neural_enabled,
        !bypassed && neural_enabled,
        &neural_capture_win,
        sr,
    ));
    stages.push(extract_stage_tap(
        "ampBlend",
        true,
        !bypassed,
        &amp_blend_win,
        sr,
    ));
    stages.push(extract_stage_tap(
        "powerAmp",
        should_run_circuit_rig,
        !bypassed && should_run_circuit_rig,
        &power_amp_win,
        sr,
    ));
    stages.push(extract_stage_tap(
        "cabinet",
        should_run_circuit_rig && cab_enabled,
        !bypassed && should_run_circuit_rig && cab_enabled,
        &cabinet_win,
        sr,
    ));

    GrinderStageProbeResult {
        sample_rate: sr,
        periods: PROBE_PERIODS,
        points_per_stage: PROBE_WAVEFORM_POINTS,
        supply_voltage,
        gate_open,
        gate_envelope_db,
        latency_samples,
        engine_mode: engine_mode.to_string(),
        neural_placement: neural_placement.to_string(),
        input_db,
        preamp_db,
        power_amp_db,
        output_db,
        stages,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        synthesize_probe_note, GrinderStageProbeResult, GrinderStageTap, PROBE_PERIODS,
        PROBE_WAVEFORM_POINTS,
    };
    use crate::grinder::engine::GrinderEngine;

    fn apply_params(engine: &mut GrinderEngine, params: &[(&str, f32)]) {
        for &(name, value) in params {
            engine.set_param(name, value);
        }
    }

    fn live_drive_params() -> &'static [(&'static str, f32)] {
        &[
            ("gateEnabled", 1.0),
            ("gateThreshold", -50.0),
            ("gateAttack", 2.0),
            ("gateRelease", 120.0),
            ("preCompressorEnabled", 1.0),
            ("preCompressorThreshold", -20.0),
            ("preCompressorRatio", 4.0),
            ("preCompressorAttack", 10.0),
            ("preCompressorRelease", 200.0),
            ("preOverdriveEnabled", 1.0),
            ("preOverdriveDrive", 2.6),
            ("preOverdriveTone", 5.8),
            ("preOverdriveLevel", 5.6),
            ("ampModel", 1.0),
            ("toneStackType", 1.0),
            ("channel", 1.0),
            ("gain", 7.0),
        ]
    }

    fn clean_twin_params() -> &'static [(&'static str, f32)] {
        &[
            ("ampModel", 0.0),
            ("toneStackType", 0.0),
            ("channel", 0.0),
            ("gain", 3.0),
            ("master", 6.0),
            ("bass", 6.0),
            ("treble", 7.0),
            ("powerTubeType", 0.0),
            ("rectifierType", 1.0),
            ("sagAmount", 0.1),
        ]
    }

    fn find_stage<'a>(
        result: &'a GrinderStageProbeResult,
        id: &str,
    ) -> Option<&'a GrinderStageTap> {
        result.stages.iter().find(|stage| stage.id == id)
    }

    #[test]
    fn probe_output_matches_normal_process_block_sample_for_sample() {
        let configs: [(&str, &[(&str, f32)]); 12] = [
            ("live-drive", live_drive_params()),
            (
                "live-clean",
                &[
                    ("gateEnabled", 1.0),
                    ("gateThreshold", -50.0),
                    ("gateAttack", 2.0),
                    ("gateRelease", 120.0),
                    ("preCompressorEnabled", 1.0),
                    ("preCompressorThreshold", -20.0),
                    ("preCompressorRatio", 4.0),
                    ("preCompressorAttack", 10.0),
                    ("preCompressorRelease", 200.0),
                    ("ampModel", 1.0),
                    ("toneStackType", 1.0),
                    ("channel", 1.0),
                    ("gain", 3.0),
                ],
            ),
            ("clean-twin", clean_twin_params()),
            (
                "modern-metal",
                &[
                    ("gateEnabled", 1.0),
                    ("gateThreshold", -48.0),
                    ("gateAttack", 1.0),
                    ("gateRelease", 90.0),
                    ("preOverdriveEnabled", 1.0),
                    ("preOverdriveDrive", 1.8),
                    ("preOverdriveTone", 5.8),
                    ("preOverdriveLevel", 6.2),
                    ("ampModel", 4.0),
                    ("channel", 2.0),
                    ("gain", 7.2),
                    ("master", 3.8),
                    ("bass", 5.2),
                    ("mid", 4.1),
                    ("treble", 6.2),
                    ("presence", 4.3),
                    ("resonance", 6.5),
                    ("powerTubeType", 0.0),
                    ("rectifierType", 1.0),
                    ("sagAmount", 0.18),
                    ("sagRecovery", 120.0),
                    ("negFeedback", 0.56),
                    ("powerAmpBias", 0.52),
                    ("transformerDrive", 0.24),
                    ("transformerHysteresis", 0.12),
                    ("transformerLfSaturation", 0.18),
                ],
            ),
            (
                "fuzz-clean",
                &[
                    ("preFuzzEnabled", 1.0),
                    ("preFuzzFuzz", 7.0),
                    ("preFuzzTone", 5.0),
                    ("preFuzzLevel", 6.0),
                    ("ampModel", 0.0),
                    ("toneStackType", 0.0),
                    ("channel", 0.0),
                    ("gain", 3.0),
                    ("master", 6.0),
                ],
            ),
            (
                "capture-amp",
                &[
                    ("neuralModelSlot", 0.0),
                    ("engineMode", 1.0),
                    ("neuralPlacement", 0.0),
                ],
            ),
            (
                "capture-rig",
                &[
                    ("neuralModelSlot", 0.0),
                    ("engineMode", 1.0),
                    ("neuralPlacement", 1.0),
                ],
            ),
            (
                "hybrid-amp",
                &[
                    ("neuralModelSlot", 0.0),
                    ("engineMode", 2.0),
                    ("neuralPlacement", 0.0),
                    ("neuralMix", 0.5),
                ],
            ),
            (
                "hybrid-rig",
                &[
                    ("neuralModelSlot", 0.0),
                    ("engineMode", 2.0),
                    ("neuralPlacement", 1.0),
                    ("neuralMix", 0.5),
                ],
            ),
            (
                "dual-amp",
                &[
                    ("routingMode", 3.0),
                    ("channel", 1.0),
                    ("gain", 6.0),
                    ("master", 5.0),
                ],
            ),
            (
                "cab-disabled",
                &[("cabEnabled", 0.0), ("channel", 1.0), ("gain", 6.0)],
            ),
            (
                "bypassed",
                &[("bypass", 1.0), ("channel", 2.0), ("gain", 8.0)],
            ),
        ];

        let note = synthesize_probe_note(48_000.0);
        assert_eq!(note.len(), 28_800);

        for (label, params) in configs {
            let mut normal = GrinderEngine::new(48_000.0);
            let mut probe = GrinderEngine::new(48_000.0);
            apply_params(&mut normal, params);
            apply_params(&mut probe, params);

            let mut left = note.clone();
            let mut right = note.clone();
            normal.process_block(&mut left, &mut right);

            for (idx, &sample) in note.iter().enumerate() {
                let frame = probe.process_probe_sample(sample);
                assert_eq!(
                    frame.cabinet.to_bits(),
                    left[idx].to_bits(),
                    "{label}: left sample mismatch at {idx}"
                );
                assert_eq!(
                    frame.cabinet.to_bits(),
                    right[idx].to_bits(),
                    "{label}: right sample mismatch at {idx}"
                );
            }

            assert_eq!(
                probe.sag_voltage().to_bits(),
                normal.sag_voltage().to_bits(),
                "{label}: sag_voltage mismatch"
            );
        }
    }

    #[test]
    fn probe_stages_returns_two_periods_and_levels_for_live_drive() {
        let mut engine = GrinderEngine::new(48_000.0);
        apply_params(&mut engine, live_drive_params());

        let first = engine.probe_stages();
        assert_eq!(first.sample_rate, 48_000.0);
        assert_eq!(first.periods, PROBE_PERIODS);
        assert_eq!(first.points_per_stage, PROBE_WAVEFORM_POINTS);
        assert_eq!(first.stages.len(), 11);
        assert!(
            first.supply_voltage > 0.85 && first.supply_voltage < 0.98,
            "unexpected supply_voltage: {}",
            first.supply_voltage
        );
        assert!(first.input_db.is_finite() && first.input_db > -30.0 && first.input_db < 0.0);
        assert!(first.preamp_db.is_finite() && first.preamp_db > -60.0);
        assert!(first.power_amp_db.is_finite() && first.power_amp_db > -60.0);
        assert!(first.output_db.is_finite() && first.output_db > -60.0);

        for stage in &first.stages {
            assert_eq!(
                stage.waveform.len(),
                PROBE_WAVEFORM_POINTS,
                "stage {} had wrong waveform length",
                stage.id
            );
            assert!(
                stage.peak_db.is_finite(),
                "stage {} peak_db not finite",
                stage.id
            );
            assert!(
                stage.rms_db.is_finite(),
                "stage {} rms_db not finite",
                stage.id
            );
            assert!(
                stage.waveform.iter().all(|s| s.is_finite()),
                "stage {} contained non-finite waveform samples",
                stage.id
            );
        }

        let second = engine.probe_stages();
        assert_eq!(first, second, "probe_stages must be repeatable");

        let json = serde_json::to_string(&first).expect("probe result should serialize to JSON");
        assert!(json.contains("\"pointsPerStage\":320"));
        assert!(json.contains("\"periods\":2"));
        assert!(json.contains("\"supplyVoltage\""));
        assert!(json.contains("\"stages\""));
    }

    #[test]
    fn probe_stages_respects_custom_pre_pedal_order() {
        let mut engine = GrinderEngine::new(48_000.0);
        apply_params(
            &mut engine,
            &[
                ("preFuzzOrder", 0.0),
                ("preDistortionOrder", 1.0),
                ("preOverdriveOrder", 2.0),
                ("preCompressorOrder", 3.0),
                ("preFuzzEnabled", 1.0),
                ("preOverdriveEnabled", 1.0),
            ],
        );

        let result = engine.probe_stages();
        let pre_ids: Vec<&str> = result.stages[1..5]
            .iter()
            .map(|stage| stage.id.as_str())
            .collect();
        assert_eq!(
            pre_ids,
            vec!["fuzz", "distortion", "overdrive", "compressor"]
        );
    }

    #[test]
    fn probe_stages_exposes_neural_capture_and_hybrid_taps() {
        let cases: [(&str, f32, f32, &str, &str, bool, bool); 4] = [
            ("capture-amp", 1.0, 0.0, "capture", "amp", false, true),
            ("capture-rig", 1.0, 1.0, "capture", "rig", false, false),
            ("hybrid-amp", 2.0, 0.0, "hybrid", "amp", true, true),
            ("hybrid-rig", 2.0, 1.0, "hybrid", "rig", true, true),
        ];

        for (
            label,
            mode_val,
            placement_val,
            expected_mode,
            expected_placement,
            expect_circuit_amp,
            expect_circuit_rig,
        ) in cases
        {
            let mut engine = GrinderEngine::new(48_000.0);
            apply_params(
                &mut engine,
                &[
                    ("neuralModelSlot", 0.0),
                    ("engineMode", mode_val),
                    ("neuralPlacement", placement_val),
                    ("neuralMix", 0.5),
                ],
            );

            let result = engine.probe_stages();
            assert_eq!(result.engine_mode, expected_mode, "{label}: engine_mode");
            assert_eq!(
                result.neural_placement, expected_placement,
                "{label}: neural_placement"
            );

            for (stage_id, expected_flag) in [
                ("preamp", expect_circuit_amp),
                ("toneStack", expect_circuit_amp),
                ("neuralCapture", true),
                ("ampBlend", true),
                ("powerAmp", expect_circuit_rig),
                ("cabinet", expect_circuit_rig),
            ] {
                let tap = find_stage(&result, stage_id)
                    .unwrap_or_else(|| panic!("{label}: missing stage {stage_id}"));
                assert_eq!(tap.enabled, expected_flag, "{label}: {stage_id}.enabled");
                assert_eq!(tap.active, expected_flag, "{label}: {stage_id}.active");
                assert_eq!(tap.waveform.len(), PROBE_WAVEFORM_POINTS);
                assert!(tap.waveform.iter().all(|s| s.is_finite()));
            }
        }
    }

    #[test]
    fn power_amp_crossover_discontinuity_is_present_in_probed_signal() {
        let mut engine = GrinderEngine::new(48_000.0);
        apply_params(&mut engine, clean_twin_params());

        let result = engine.probe_stages();
        let power_amp = find_stage(&result, "powerAmp").expect("missing powerAmp stage");
        let max_delta = power_amp
            .waveform
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).abs())
            .fold(0.0_f32, f32::max);
        assert!(
            max_delta > 0.25,
            "expected crossover discontinuity spike > 0.25 in Clean Twin powerAmp, \
             got {max_delta}"
        );
    }

    #[test]
    fn probe_stages_handles_disabled_cabinet_and_ultra_low_sample_rate() {
        let mut engine = GrinderEngine::new(48_000.0);
        apply_params(
            &mut engine,
            &[("cabEnabled", 0.0), ("channel", 1.0), ("gain", 6.0)],
        );
        let result = engine.probe_stages();
        let cabinet = find_stage(&result, "cabinet").expect("missing cabinet stage");
        assert!(!cabinet.enabled);
        assert!(!cabinet.active);
        assert_eq!(cabinet.waveform.len(), PROBE_WAVEFORM_POINTS);
        assert!(cabinet.waveform.iter().all(|s| s.is_finite()));

        let mut low_sr_engine = GrinderEngine::new(10.0);
        let low_sr_result = low_sr_engine.probe_stages();
        assert_eq!(low_sr_result.sample_rate, 10.0);
        assert_eq!(low_sr_result.stages.len(), 11);
        for stage in &low_sr_result.stages {
            assert_eq!(stage.waveform.len(), PROBE_WAVEFORM_POINTS);
            assert!(stage.waveform.iter().all(|s| s.is_finite()));
        }
    }
}
