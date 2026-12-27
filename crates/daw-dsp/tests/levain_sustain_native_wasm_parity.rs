#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests assert by unwrapping and fail by panicking"
)]

use std::path::Path;
use std::process::Command;

use daw_dsp::levain::LevainInstance;
use serde_json::Value;

const SAMPLE_RATE: f32 = 48_000.0;
const SAMPLE_FRAMES: u32 = 4_800;
const SINE_HZ: f32 = 440.0;
const CHUNK_FRAMES: usize = 128;
const ATTACK_FRAMES: usize = 2_400; // 50 ms at 48 kHz
const HOLD_FRAMES: usize = 48_000; // 1.0 s at 48 kHz
const RELEASE_FRAMES: usize = 36_000; // 0.75 s at 48 kHz
const SENTINEL: &str = "LEVAIN_SUSTAIN_NATIVE_WASM_PARITY_JSON:";
const MAX_STDOUT_BYTES: usize = 1024 * 1024;
const MAX_STDERR_BYTES: usize = 64 * 1024;
const ABS_TOLERANCE: f64 = 2e-5;
const REL_TOLERANCE: f64 = 2e-4;

const CC64_SEQUENCES: [&[u8]; 4] = [
    &[127, 0],
    &[127, 63, 0],
    &[127, 63, 1, 0],
    &[127, 63, 32, 1, 0],
];

struct RenderStats {
    peak: f64,
    rms: f64,
    final_block_peak: f64,
    block_peaks: Vec<f64>,
}

struct SequenceResult {
    sequence: Vec<u8>,
    active_voices_after_hold: u32,
    hold_peak: f64,
    hold_rms: f64,
    intermediate_active_voices: Vec<u32>,
    active_voices_after_release: u32,
    release_peak: f64,
    final_block_peak: f64,
    nan_flush_count: f64,
    block_peaks: Vec<f64>,
}

fn build_looped_sine_pcm() -> Vec<f32> {
    (0..SAMPLE_FRAMES)
        .map(|frame| (frame as f32 / SAMPLE_RATE * SINE_HZ * std::f32::consts::TAU).sin() * 0.5)
        .collect()
}

fn create_looped_sine_instance(pcm: &[f32]) -> LevainInstance {
    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    instance.begin_sample_bank("sustain-parity");
    let sample_id = instance
        .add_sample(pcm.to_vec(), SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("native Levain add_sample must succeed");
    instance.add_zone(
        0,
        sample_id,
        0,
        60,
        0.0,
        0,
        127,
        0,
        127,
        0,
        1,
        0,
        false,
        1,
        0,
        SAMPLE_FRAMES,
        0,
        0.0,
        0.005,
        0.1,
        1.0,
        0.05,
    );
    assert!(
        instance.build_zone_map(1, 1),
        "native Levain build_zone_map must succeed"
    );
    assert!(
        instance.commit_sample_bank(),
        "native Levain commit_sample_bank must succeed"
    );
    instance
}

fn render_frames(instance: &mut LevainInstance, total_frames: usize) -> RenderStats {
    let mut remaining = total_frames;
    let mut peak = 0.0_f64;
    let mut sum_sq = 0.0_f64;
    let mut final_block_peak = 0.0_f64;
    let mut block_peaks = Vec::with_capacity(total_frames.div_ceil(CHUNK_FRAMES));

    while remaining > 0 {
        let chunk = remaining.min(CHUNK_FRAMES);
        let left_ptr = instance.process(chunk as u32);
        let right_ptr = instance.get_right_ptr();
        assert!(!left_ptr.is_null() && !right_ptr.is_null());
        // SAFETY: `process` populates `chunk` valid floats in both instance-owned
        // buffers, consumed before the next `process` call can overwrite them.
        let left = unsafe { std::slice::from_raw_parts(left_ptr, chunk) };
        // SAFETY: `right_ptr` holds `chunk` valid floats from the same `process` call.
        let right = unsafe { std::slice::from_raw_parts(right_ptr, chunk) };

        let mut chunk_peak = 0.0_f64;
        for i in 0..chunk {
            let l = f64::from(left[i]);
            let r = f64::from(right[i]);
            assert!(
                l.is_finite() && r.is_finite(),
                "native Levain produced non-finite sample at offset {i}"
            );
            let abs_max = l.abs().max(r.abs());
            chunk_peak = chunk_peak.max(abs_max);
            peak = peak.max(abs_max);
            sum_sq += l * l;
        }
        block_peaks.push(chunk_peak);
        final_block_peak = chunk_peak;
        remaining -= chunk;
    }

    RenderStats {
        peak,
        rms: (sum_sq / total_frames as f64).sqrt(),
        final_block_peak,
        block_peaks,
    }
}

fn native_run_sequence(pcm: &[f32], sequence: &[u8]) -> SequenceResult {
    let mut instance = create_looped_sine_instance(pcm);

    instance.handle_cc(64, sequence[0]);
    instance.note_on(60, 100);
    let attack_render = render_frames(&mut instance, ATTACK_FRAMES);

    instance.note_off(60);
    let hold_render = render_frames(&mut instance, HOLD_FRAMES);
    let active_voices_after_hold = instance.active_voices();

    let mut intermediate_active_voices = Vec::with_capacity(sequence.len().saturating_sub(2));
    let mut intermediate_block_peaks = Vec::new();
    for &value in &sequence[1..sequence.len() - 1] {
        instance.handle_cc(64, value);
        let step_render = render_frames(&mut instance, CHUNK_FRAMES);
        intermediate_active_voices.push(instance.active_voices());
        intermediate_block_peaks.extend(step_render.block_peaks);
    }

    instance.handle_cc(64, 0);
    let release_render = render_frames(&mut instance, RELEASE_FRAMES);
    let active_voices_after_release = instance.active_voices();
    let nan_flush_count = instance.get_nan_flush_count();

    let mut block_peaks = Vec::with_capacity(
        attack_render.block_peaks.len()
            + hold_render.block_peaks.len()
            + intermediate_block_peaks.len()
            + release_render.block_peaks.len(),
    );
    block_peaks.extend(attack_render.block_peaks);
    block_peaks.extend(hold_render.block_peaks);
    block_peaks.extend(intermediate_block_peaks);
    block_peaks.extend(release_render.block_peaks);

    SequenceResult {
        sequence: sequence.to_vec(),
        active_voices_after_hold,
        hold_peak: hold_render.peak,
        hold_rms: hold_render.rms,
        intermediate_active_voices,
        active_voices_after_release,
        release_peak: release_render.peak,
        final_block_peak: release_render.final_block_peak,
        nan_flush_count,
        block_peaks,
    }
}

fn wasm_run_all() -> Vec<SequenceResult> {
    let helper = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("levain_sustain_native_wasm_parity.mjs");
    let output = Command::new("node")
        .arg(&helper)
        .output()
        .unwrap_or_else(|error| panic!("cannot launch Node for shipped WASM render: {error}"));

    assert!(
        output.stdout.len() <= MAX_STDOUT_BYTES,
        "WASM helper stdout exceeds payload limit"
    );
    assert!(
        output.stderr.len() <= MAX_STDERR_BYTES,
        "WASM helper stderr exceeds diagnostic limit"
    );
    let stderr = String::from_utf8(output.stderr).expect("WASM helper stderr is not UTF-8");
    assert!(
        output.status.success(),
        "WASM helper failed ({}): {stderr}",
        output.status
    );

    let stdout = String::from_utf8(output.stdout).expect("WASM helper stdout is not UTF-8");
    assert!(stdout.ends_with('\n'), "WASM helper payload is truncated");
    let lines: Vec<_> = stdout.lines().collect();
    assert_eq!(
        lines.len(),
        1,
        "WASM helper must emit exactly one parity payload"
    );
    let payload = lines[0]
        .strip_prefix(SENTINEL)
        .expect("WASM helper emitted no parity payload");
    let value: Value =
        serde_json::from_str(payload).expect("WASM helper emitted malformed parity JSON");
    let results = value
        .get("results")
        .and_then(Value::as_array)
        .expect("WASM helper payload missing results array");
    assert_eq!(
        results.len(),
        CC64_SEQUENCES.len(),
        "WASM helper returned wrong sequence count"
    );

    results
        .iter()
        .map(|item| {
            let obj = item
                .as_object()
                .expect("sequence result must be a JSON object");
            let sequence = obj
                .get("sequence")
                .and_then(Value::as_array)
                .expect("sequence must be an array")
                .iter()
                .map(|v| v.as_u64().expect("CC value must be u64") as u8)
                .collect();
            let intermediate_active_voices = obj
                .get("intermediateActiveVoices")
                .and_then(Value::as_array)
                .expect("intermediateActiveVoices must be an array")
                .iter()
                .map(|v| v.as_u64().expect("active voice count must be u64") as u32)
                .collect();
            let block_peaks = obj
                .get("blockPeaks")
                .and_then(Value::as_array)
                .expect("blockPeaks must be an array")
                .iter()
                .enumerate()
                .map(|(idx, v)| {
                    let peak = v
                        .as_f64()
                        .unwrap_or_else(|| panic!("blockPeaks[{idx}] must be a number"));
                    assert!(peak.is_finite(), "blockPeaks[{idx}] must be finite");
                    peak
                })
                .collect();

            SequenceResult {
                sequence,
                active_voices_after_hold: obj
                    .get("activeVoicesAfterHold")
                    .and_then(Value::as_u64)
                    .expect("activeVoicesAfterHold must be u64")
                    as u32,
                hold_peak: obj
                    .get("holdPeak")
                    .and_then(Value::as_f64)
                    .expect("holdPeak must be f64"),
                hold_rms: obj
                    .get("holdRms")
                    .and_then(Value::as_f64)
                    .expect("holdRms must be f64"),
                intermediate_active_voices,
                active_voices_after_release: obj
                    .get("activeVoicesAfterRelease")
                    .and_then(Value::as_u64)
                    .expect("activeVoicesAfterRelease must be u64")
                    as u32,
                release_peak: obj
                    .get("releasePeak")
                    .and_then(Value::as_f64)
                    .expect("releasePeak must be f64"),
                final_block_peak: obj
                    .get("finalBlockPeak")
                    .and_then(Value::as_f64)
                    .expect("finalBlockPeak must be f64"),
                nan_flush_count: obj
                    .get("nanFlushCount")
                    .and_then(Value::as_f64)
                    .expect("nanFlushCount must be f64"),
                block_peaks,
            }
        })
        .collect()
}

fn assert_sequence_behavior(target: &str, result: &SequenceResult) {
    let seq = &result.sequence;
    assert_eq!(
        result.active_voices_after_hold, 1,
        "{target} must keep 1 active voice while CC64 holds after note_off for {seq:?}"
    );
    assert!(
        result.hold_peak > 0.01 && result.hold_rms > 1e-3,
        "{target} must render audible signal while CC64 holds for {seq:?} (peak={}, rms={})",
        result.hold_peak,
        result.hold_rms
    );
    assert_eq!(
        result.intermediate_active_voices.len(),
        seq.len().saturating_sub(2),
        "{target} recorded wrong intermediate CC64 count for {seq:?}"
    );
    for (idx, &voices) in result.intermediate_active_voices.iter().enumerate() {
        assert_eq!(
            voices,
            1,
            "{target} must stay held (1 active voice) after intermediate CC64={} for {seq:?}",
            seq[idx + 1]
        );
    }
    assert_eq!(
        result.active_voices_after_release, 0,
        "{target} must release to 0 active voices after first CC64=0 for {seq:?}"
    );
    assert!(
        result.release_peak > 0.01,
        "{target} release tail must start from an audible signal for {seq:?} (release_peak={})",
        result.release_peak
    );
    assert!(
        result.final_block_peak < 1e-6,
        "{target} final block peak must decay below 1e-6 after CC64=0 for {seq:?} (got {})",
        result.final_block_peak
    );
    assert_eq!(
        result.nan_flush_count, 0.0,
        "{target} scrubbed non-finite samples for {seq:?}"
    );
}

fn assert_close(label: &str, expected: f64, actual: f64) -> Result<(), String> {
    let diff = (actual - expected).abs();
    let tol = ABS_TOLERANCE + REL_TOLERANCE * expected.abs().max(actual.abs());
    if diff > tol {
        Err(format!(
            "{label}: native={expected}, WASM={actual}, diff={diff}, tol={tol}"
        ))
    } else {
        Ok(())
    }
}

fn assert_sequence_parity(native: &SequenceResult, wasm: &SequenceResult) -> Result<(), String> {
    if native.sequence != wasm.sequence {
        return Err(format!(
            "sequence mismatch: native={:?}, WASM={:?}",
            native.sequence, wasm.sequence
        ));
    }
    if native.active_voices_after_hold != wasm.active_voices_after_hold {
        return Err(format!(
            "{:?} active_voices_after_hold mismatch: native={}, WASM={}",
            native.sequence, native.active_voices_after_hold, wasm.active_voices_after_hold
        ));
    }
    if native.intermediate_active_voices != wasm.intermediate_active_voices {
        return Err(format!(
            "{:?} intermediate_active_voices mismatch: native={:?}, WASM={:?}",
            native.sequence, native.intermediate_active_voices, wasm.intermediate_active_voices
        ));
    }
    if native.active_voices_after_release != wasm.active_voices_after_release {
        return Err(format!(
            "{:?} active_voices_after_release mismatch: native={}, WASM={}",
            native.sequence, native.active_voices_after_release, wasm.active_voices_after_release
        ));
    }
    if native.nan_flush_count != wasm.nan_flush_count {
        return Err(format!(
            "{:?} nan_flush_count mismatch: native={}, WASM={}",
            native.sequence, native.nan_flush_count, wasm.nan_flush_count
        ));
    }
    assert_close(
        &format!("{:?}.hold_peak", native.sequence),
        native.hold_peak,
        wasm.hold_peak,
    )?;
    assert_close(
        &format!("{:?}.hold_rms", native.sequence),
        native.hold_rms,
        wasm.hold_rms,
    )?;
    assert_close(
        &format!("{:?}.release_peak", native.sequence),
        native.release_peak,
        wasm.release_peak,
    )?;
    assert_close(
        &format!("{:?}.final_block_peak", native.sequence),
        native.final_block_peak,
        wasm.final_block_peak,
    )?;
    if native.block_peaks.len() != wasm.block_peaks.len() {
        return Err(format!(
            "{:?} block_peaks len mismatch: native={}, WASM={}",
            native.sequence,
            native.block_peaks.len(),
            wasm.block_peaks.len()
        ));
    }
    for (block_idx, (&n_peak, &w_peak)) in
        native.block_peaks.iter().zip(&wasm.block_peaks).enumerate()
    {
        assert_close(
            &format!("{:?}.block_peaks[{block_idx}]", native.sequence),
            n_peak,
            w_peak,
        )?;
    }
    Ok(())
}

#[test]
fn native_and_shipped_wasm_levain_sustain_release_parity_for_even_and_odd_cc64_sequences() {
    let pcm = build_looped_sine_pcm();
    let native_results: Vec<_> = CC64_SEQUENCES
        .iter()
        .map(|seq| native_run_sequence(&pcm, seq))
        .collect();
    let wasm_results = wasm_run_all();

    for (native, wasm) in native_results.iter().zip(&wasm_results) {
        assert_sequence_behavior("native", native);
        assert_sequence_behavior("WASM", wasm);
        assert_sequence_parity(native, wasm).unwrap_or_else(|err| panic!("{err}"));
    }

    let mut perturbed = SequenceResult {
        sequence: wasm_results[0].sequence.clone(),
        active_voices_after_hold: wasm_results[0].active_voices_after_hold,
        hold_peak: wasm_results[0].hold_peak,
        hold_rms: wasm_results[0].hold_rms,
        intermediate_active_voices: wasm_results[0].intermediate_active_voices.clone(),
        active_voices_after_release: wasm_results[0].active_voices_after_release,
        release_peak: wasm_results[0].release_peak,
        final_block_peak: wasm_results[0].final_block_peak,
        nan_flush_count: wasm_results[0].nan_flush_count,
        block_peaks: wasm_results[0].block_peaks.clone(),
    };
    perturbed.block_peaks[0] += 0.01;
    let mismatch = assert_sequence_parity(&native_results[0], &perturbed)
        .expect_err("block peak perturbation must break parity");
    assert!(
        mismatch.contains("block_peaks[0]"),
        "unexpected perturbation error: {mismatch}"
    );
}
