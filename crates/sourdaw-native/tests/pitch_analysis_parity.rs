//! Compatibility between the native WAV command and the function behind the
//! WASM export. Both entries execute as Rust in this test target.
use std::path::PathBuf;
use std::sync::Arc;

use daw_dsp::knead::pitch_edit::{analyze_pitch_wasm, PitchContour};
use sourdaw_native::commands::pitch_edit::analyze_pitch;
use sourdaw_native::events::NoopEventSink;
use sourdaw_native::host::runtime_scope::RuntimeScope;

const RATE: u32 = 44_100;

struct WavFixture(PathBuf);

impl WavFixture {
    fn new(left: &[f32], right: Option<&[f32]>) -> Result<Self, Box<dyn std::error::Error>> {
        if let Some(right) = right {
            assert_eq!(left.len(), right.len());
        }
        let root = RuntimeScope::path("native/ipc")?
            .unwrap_or_else(|| std::env::temp_dir().join("sourdaw_ipc"));
        std::fs::create_dir_all(&root)?;
        let path = root.join(format!("pitch-parity-{}.wav", uuid::Uuid::new_v4()));
        let fixture = Self(path);
        let spec = hound::WavSpec {
            channels: if right.is_some() { 2 } else { 1 },
            sample_rate: RATE,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        };
        let mut writer = hound::WavWriter::create(&fixture.0, spec)?;
        for (index, sample) in left.iter().enumerate() {
            writer.write_sample(*sample)?;
            if let Some(right) = right {
                writer.write_sample(right[index])?;
            }
        }
        writer.finalize()?;
        Ok(fixture)
    }
}

impl Drop for WavFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn tone(length: usize) -> Vec<f32> {
    (0..length)
        .map(|i| (2.0 * std::f32::consts::PI * 220.0 * i as f32 / RATE as f32).sin() * 0.5)
        .collect()
}

async fn contours(
    left: &[f32],
    right: Option<&[f32]>,
) -> Result<(PitchContour, PitchContour), Box<dyn std::error::Error>> {
    let wav = WavFixture::new(left, right)?;
    let native = analyze_pitch(
        Arc::new(NoopEventSink),
        "parity".to_string(),
        wav.0
            .to_str()
            .ok_or("pitch fixture path is not UTF-8")?
            .to_string(),
    )
    .await?;
    let json = analyze_pitch_wasm(left, RATE as f32);
    let dsp: PitchContour = serde_json::from_str(&json)?;
    Ok((native, dsp))
}

fn assert_parity(native: &PitchContour, dsp: &PitchContour, expected_count: usize) {
    for contour in [native, dsp] {
        assert_eq!(contour.sample_rate, RATE);
        assert_eq!(contour.hop_size, 256);
        assert_eq!(contour.algorithm, "yin");
        assert_eq!(contour.points.len(), expected_count);
        for (index, point) in contour.points.iter().enumerate() {
            assert!(point.time_ms.is_finite());
            assert!(point.frequency_hz.is_finite());
            assert!(point.confidence.is_finite());
            assert!((0.0..=1.0).contains(&point.confidence));
            let expected_time = (index * 256) as f32 / RATE as f32 * 1000.0;
            assert!((point.time_ms - expected_time).abs() < 0.0001);
        }
    }
    for (native, dsp) in native.points.iter().zip(&dsp.points) {
        assert_eq!(native.time_ms, dsp.time_ms);
        assert_eq!(native.frequency_hz, dsp.frequency_hz);
        assert_eq!(native.confidence, dsp.confidence);
        assert_eq!(native.voiced, dsp.voiced);
    }
}

#[tokio::test]
async fn frame_boundaries_and_timestamps_match_the_current_terminal_policy(
) -> Result<(), Box<dyn std::error::Error>> {
    // Literal counts independently pin the current policy, including its
    // omitted last complete window; equality alone would miss common drift.
    for (length, expected_count) in [
        (2047, 0),
        (2048, 0),
        (2049, 0),
        (2303, 0),
        (2304, 1),
        (2305, 1),
        (2816, 3),
    ] {
        let (native, dsp) = contours(&tone(length), None).await?;
        assert_parity(&native, &dsp, expected_count);
        for point in &native.points {
            assert!(point.voiced);
            assert!((215.0..225.0).contains(&point.frequency_hz));
        }
    }
    Ok(())
}

#[tokio::test]
async fn stereo_selects_left_and_silence_is_unvoiced() -> Result<(), Box<dyn std::error::Error>> {
    let pitched = tone(2816);
    let silent = vec![0.0; pitched.len()];
    let (left_tone, dsp_tone) = contours(&pitched, Some(&silent)).await?;
    assert_parity(&left_tone, &dsp_tone, 3);
    for point in &left_tone.points {
        assert!(point.voiced);
        assert!((215.0..225.0).contains(&point.frequency_hz));
    }
    let (left_silence, dsp_silence) = contours(&silent, Some(&pitched)).await?;
    assert_parity(&left_silence, &dsp_silence, 3);
    for point in &left_silence.points {
        assert!(!point.voiced);
        assert_eq!(point.frequency_hz, 0.0);
        assert_eq!(point.confidence, 0.0);
    }
    Ok(())
}
