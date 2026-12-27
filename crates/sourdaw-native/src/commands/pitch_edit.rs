use daw_dsp::knead::pitch_edit::{
    render_pitch_commit, NoteSegment, PitchCommitSettings, PitchContour, PitchPoint,
    PITCH_DETECTION_ALGORITHM,
};
use daw_dsp::knead::yin::{yin_frame, YinConfig};
use hound::{WavReader, WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::Path;
use std::sync::Arc;

use crate::events::{EventSink, EventSinkExt};

use super::filesystem::{self, AtomicWriteError, WavWriteError};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisProgress {
    pub analysis_id: String,
    pub progress: f32,
}

pub async fn analyze_pitch(
    events: Arc<dyn EventSink>,
    analysis_id: String,
    audio_path: String,
) -> Result<PitchContour, String> {
    let audio_path =
        filesystem::resolve_existing_file_path(&audio_path).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let (spec, samples) = read_pitch_samples(&audio_path)?;
        let sample_rate = spec.sample_rate as f32;

        let hop_size = 256;
        let frame_size = 2048;

        let yin_config = YinConfig {
            sample_rate,
            frame_size,
            f0_min: 50.0,
            f0_max: 1000.0,
            cmnd_threshold: 0.15,
        };

        let max_tau = (sample_rate / 50.0).ceil() as usize + 1;
        let buf_size = max_tau.max(frame_size);
        let mut work_d = vec![0.0f32; buf_size];
        let mut work_cmnd = vec![0.0f32; buf_size];

        let num_frames = if samples.len() > frame_size {
            (samples.len() - frame_size) / hop_size
        } else {
            0
        };

        let mut points = Vec::with_capacity(num_frames);

        for i in 0..num_frames {
            let offset = i * hop_size;
            let frame = &samples[offset..offset + frame_size];

            let result = yin_frame(frame, &yin_config, &mut work_d, &mut work_cmnd);

            let time_ms = (offset as f32 / sample_rate) * 1000.0;

            points.push(PitchPoint {
                time_ms,
                frequency_hz: result.f0_hz.unwrap_or(0.0),
                confidence: result.periodicity,
                voiced: result.f0_hz.is_some(),
            });

            if i > 0 && i % (num_frames / 10).max(1) == 0 {
                let progress = i as f32 / num_frames as f32;
                events.emit(
                    "pitch-analysis-progress",
                    AnalysisProgress {
                        analysis_id: analysis_id.clone(),
                        progress,
                    },
                );
            }
        }

        events.emit(
            "pitch-analysis-progress",
            AnalysisProgress {
                analysis_id,
                progress: 1.0,
            },
        );

        Ok::<_, PitchEditError>(PitchContour {
            points,
            sample_rate: spec.sample_rate,
            hop_size: hop_size as u32,
            algorithm: PITCH_DETECTION_ALGORITHM.to_string(),
        })
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
    .map_err(|e| e.to_string())
}

/// The desktop commit request. The renderer sends the envelope keys in
/// camelCase (the seam's own vocabulary), so the rename is what makes the
/// request parse at all; `segments` and `contour` carry the daw_dsp shapes'
/// native snake_case field names.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PitchCommitRequest {
    pub input_audio_path: String,
    pub output_audio_path: String,
    pub segments: Vec<NoteSegment>,
    pub contour: PitchContour,
    /// Retune speed in milliseconds, applied by the shared render as the
    /// glide between segment shifts (#2058). The bounce must carry the same
    /// processed configuration the live worklet applied.
    #[serde(default)]
    pub retune_speed_ms: f32,
    /// Whether the baked render keeps the spectral envelope fixed while the
    /// fundamental moves (#2058).
    #[serde(default = "default_true")]
    pub formant_preserve: bool,
}

fn default_true() -> bool {
    true
}

pub async fn commit_pitch_edit(request: PitchCommitRequest) -> Result<(), String> {
    let input_audio_path = filesystem::resolve_existing_file_path(&request.input_audio_path)
        .map_err(|e| e.to_string())?;
    let output_audio_path = filesystem::resolve_writable_file_path(&request.output_audio_path)
        .map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let (spec, samples) = read_pitch_samples(&input_audio_path)?;
        let sample_rate = spec.sample_rate as f32;

        // The same shared render the WASM bounce runs, so both supported
        // renderers bake the complete live configuration: the coarse segment
        // shifts, the retune glide, and the formant coupling (#2058).
        let out_samples = render_pitch_commit(
            &samples,
            sample_rate,
            &request.segments,
            &request.contour,
            PitchCommitSettings {
                retune_speed_ms: request.retune_speed_ms,
                formant_preserve: request.formant_preserve,
            },
        );

        // Write the output file.
        write_committed_wav(&output_audio_path, spec.sample_rate, |writer| {
            write_mono_samples(writer, &out_samples)
        })
        .map_err(PitchEditError::Write)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
    .map_err(|e| e.to_string())
}

/// Decode every interleaved sample before exposing the first channel to pitch processing.
fn read_pitch_samples(path: &Path) -> Result<(WavSpec, Vec<f32>), PitchEditError> {
    let mut reader = WavReader::open(path).map_err(PitchEditError::Open)?;
    let spec = reader.spec();
    let channels = spec.channels as usize;
    let samples = match spec.sample_format {
        hound::SampleFormat::Float => {
            first_channel(reader.samples::<f32>(), channels, |sample| sample)?
        }
        hound::SampleFormat::Int => {
            let full_scale = 2f32.powi(i32::from(spec.bits_per_sample) - 1);
            first_channel(reader.samples::<i32>(), channels, |sample| {
                sample as f32 / full_scale
            })?
        }
    };
    Ok((spec, samples))
}

fn first_channel<T>(
    samples: impl Iterator<Item = Result<T, hound::Error>>,
    channels: usize,
    convert: impl Fn(T) -> f32,
) -> Result<Vec<f32>, PitchEditError> {
    let mut first = Vec::new();
    for (index, sample) in samples.enumerate() {
        let sample = sample.map_err(PitchEditError::Read)?;
        if index % channels == 0 {
            first.push(convert(sample));
        }
    }
    Ok(first)
}

/// The write step of `commit_pitch_edit`: the destination — which
/// `resolve_writable_file_path` returns unchanged when it already exists — is
/// replaced only by a complete, finalized WAV, same contract as every
/// exported file (see `filesystem::replace_file_atomically`).
///
/// The sample-streaming closure is the seam that lets the atomicity contract
/// be exercised with an injected failure.
fn write_committed_wav<SampleError>(
    path: &Path,
    sample_rate: u32,
    write_samples: impl FnOnce(
        &mut WavWriter<std::io::BufWriter<&mut std::fs::File>>,
    ) -> Result<(), SampleError>,
) -> Result<(), AtomicWriteError<WavWriteError<SampleError>>> {
    let spec = WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 32,
        sample_format: hound::SampleFormat::Float,
    };
    filesystem::ensure_parent_directory(path)?;
    filesystem::write_wav_atomically(path, spec, write_samples)
}

/// Stream the committed mono samples into an already-open writer. Split from
/// `write_committed_wav` so the atomic replace can be exercised with an
/// injected failure.
fn write_mono_samples(
    writer: &mut WavWriter<std::io::BufWriter<&mut std::fs::File>>,
    samples: &[f32],
) -> Result<(), SampleWriteError> {
    for sample in samples {
        writer.write_sample(*sample).map_err(SampleWriteError)?;
    }
    Ok(())
}

/// A committed sample the WAV writer refused.
#[derive(Debug)]
struct SampleWriteError(hound::Error);

impl fmt::Display for SampleWriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Failed to write sample: {}", self.0)
    }
}

impl std::error::Error for SampleWriteError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

/// Why a pitch analysis or commit failed after its paths resolved.
#[derive(Debug)]
enum PitchEditError {
    Open(hound::Error),
    Read(hound::Error),
    Write(AtomicWriteError<WavWriteError<SampleWriteError>>),
}

impl fmt::Display for PitchEditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Open(error) => write!(f, "Failed to open WAV: {}", error),
            Self::Read(error) => write!(f, "Failed to read WAV: {}", error),
            Self::Write(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for PitchEditError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Open(error) | Self::Read(error) => Some(error),
            Self::Write(error) => Some(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hound::SampleFormat;

    /// A short-lived on-disk WAV under the IPC temp dir (an allowed native
    /// file root), removed when dropped so parallel test runs never collide.
    struct TempWav {
        path: std::path::PathBuf,
    }

    impl TempWav {
        fn new(label: &str) -> Self {
            let root = filesystem::ipc_temp_dir().unwrap();
            std::fs::create_dir_all(&root).unwrap();
            let dir = root.join(format!(
                "sourdaw-pitch-edit-{label}-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir(&dir).unwrap();
            Self {
                path: dir.join("audio.wav"),
            }
        }
    }

    impl Drop for TempWav {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.path.parent().unwrap());
        }
    }

    #[derive(Default)]
    struct RecordingEvents(std::sync::Mutex<Vec<String>>);

    impl EventSink for RecordingEvents {
        fn emit_json(&self, event: &str, _: serde_json::Value) {
            self.0.lock().unwrap().push(event.to_string());
        }
    }

    fn stereo_fixture(path: &Path, format: SampleFormat, truncated: bool) -> Vec<f32> {
        let spec = WavSpec {
            channels: 2,
            sample_rate: 44_100,
            bits_per_sample: if format == SampleFormat::Int { 16 } else { 32 },
            sample_format: format,
        };
        let mut writer = WavWriter::create(path, spec).unwrap();
        let mut left = Vec::new();
        for i in 0..3072 {
            if format == SampleFormat::Int {
                let value = ((i % 101) as i16 - 50) * 300;
                writer.write_sample(value).unwrap();
                writer.write_sample(-1234i16).unwrap();
                left.push(value as f32 / 32768.0);
            } else {
                let value = (i % 101) as f32 / 100.0 - 0.5;
                writer.write_sample(value).unwrap();
                writer.write_sample(0.875f32).unwrap();
                left.push(value);
            }
        }
        writer.finalize().unwrap();
        if truncated {
            let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
            let len = file.metadata().unwrap().len();
            file.set_len(len - if format == SampleFormat::Int { 3 } else { 1 })
                .unwrap();
        }
        left
    }

    fn request(input: &Path, output: &Path) -> PitchCommitRequest {
        PitchCommitRequest {
            input_audio_path: input.to_str().unwrap().to_owned(),
            output_audio_path: output.to_str().unwrap().to_owned(),
            segments: vec![],
            contour: PitchContour {
                points: vec![],
                sample_rate: 44_100,
                hop_size: 256,
                algorithm: PITCH_DETECTION_ALGORITHM.to_owned(),
            },
            retune_speed_ms: 0.0,
            formant_preserve: true,
        }
    }

    async fn reject_truncated_analysis(format: SampleFormat) {
        let input = TempWav::new("truncated-analysis");
        stereo_fixture(&input.path, format, true);
        let events = Arc::new(RecordingEvents::default());
        let result = analyze_pitch(
            events.clone(),
            "analysis".to_owned(),
            input.path.to_str().unwrap().to_owned(),
        )
        .await;
        assert!(result.unwrap_err().starts_with("Failed to read WAV:"));
        assert!(events.0.lock().unwrap().is_empty());
    }

    async fn reject_truncated_commit(format: SampleFormat) {
        let input = TempWav::new("truncated-input");
        let output = TempWav::new("truncated-output");
        stereo_fixture(&input.path, format, true);
        seed_previous_render(&output.path);
        let source = std::fs::read(&input.path).unwrap();
        let previous = std::fs::read(&output.path).unwrap();
        let error = commit_pitch_edit(request(&input.path, &output.path))
            .await
            .unwrap_err();
        assert!(error.starts_with("Failed to read WAV:"), "{error}");
        assert_eq!(std::fs::read(&input.path).unwrap(), source);
        assert_eq!(std::fs::read(&output.path).unwrap(), previous);
        assert!(leftover_temp_files(&output.path).is_empty());
        let missing = TempWav::new("truncated-missing");
        assert!(commit_pitch_edit(request(&input.path, &missing.path))
            .await
            .is_err());
        assert!(!missing.path.exists());
    }

    #[tokio::test]
    async fn truncated_stereo_integer_analysis_is_refused() {
        reject_truncated_analysis(SampleFormat::Int).await;
    }
    #[tokio::test]
    async fn truncated_stereo_float_analysis_is_refused() {
        reject_truncated_analysis(SampleFormat::Float).await;
    }
    #[tokio::test]
    async fn truncated_stereo_integer_commit_is_refused() {
        reject_truncated_commit(SampleFormat::Int).await;
    }
    #[tokio::test]
    async fn truncated_stereo_float_commit_is_refused() {
        reject_truncated_commit(SampleFormat::Float).await;
    }

    async fn valid_stereo(format: SampleFormat) {
        let input = TempWav::new("valid-input");
        let output = TempWav::new("valid-output");
        let expected = stereo_fixture(&input.path, format, false);
        let events = Arc::new(RecordingEvents::default());
        let contour = analyze_pitch(
            events.clone(),
            "analysis".to_owned(),
            input.path.to_str().unwrap().to_owned(),
        )
        .await
        .unwrap();
        assert!(contour
            .points
            .iter()
            .any(|point| point.voiced && (point.frequency_hz - 436.6).abs() < 2.0));
        assert_eq!(contour.sample_rate, 44_100);
        assert!(!events.0.lock().unwrap().is_empty());
        commit_pitch_edit(request(&input.path, &output.path))
            .await
            .unwrap();
        let mut reader = WavReader::open(&output.path).unwrap();
        assert_eq!(reader.spec().channels, 1);
        let actual: Vec<f32> = reader.samples::<f32>().collect::<Result<_, _>>().unwrap();
        assert_eq!(actual, expected);
    }

    #[tokio::test]
    async fn valid_stereo_integer_keeps_first_channel() {
        valid_stereo(SampleFormat::Int).await;
    }

    #[tokio::test]
    async fn valid_stereo_float_keeps_first_channel() {
        valid_stereo(SampleFormat::Float).await;
    }

    #[tokio::test]
    async fn mixed_voicing_commit_matches_the_wasm_render() {
        let sr = 44_100.0_f32;
        let mut samples = vec![0.0_f32; 2_205];

        let note_start = samples.len();
        samples.extend((0..4_410).map(|i| {
            let mut sample = 0.0_f32;
            for harmonic in 1..=8 {
                sample += (std::f32::consts::TAU * 220.0 * harmonic as f32 * i as f32 / sr).sin()
                    / harmonic as f32;
            }
            sample * 0.8
        }));
        let note_end = samples.len();

        let noise_start = samples.len();
        let mut state = 0x9154_0051_u32;
        samples.extend((0..2_205).map(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((state >> 8) as f32 / 16_777_216.0 - 0.5) * 0.22
        }));
        let trailing_silence_start = samples.len();
        samples.extend(vec![0.0_f32; 4_410]);

        let hop_size = 256usize;
        let contour = PitchContour {
            points: (0..samples.len().div_ceil(hop_size))
                .map(|i| {
                    let sample = i * hop_size;
                    let voiced = sample >= note_start && sample < note_end;
                    PitchPoint {
                        time_ms: sample as f32 / sr * 1000.0,
                        frequency_hz: if voiced { 220.0 } else { 0.0 },
                        confidence: if voiced { 1.0 } else { 0.0 },
                        voiced,
                    }
                })
                .collect(),
            sample_rate: 44_100,
            hop_size: hop_size as u32,
            algorithm: PITCH_DETECTION_ALGORITHM.to_owned(),
        };
        let segments = vec![NoteSegment {
            start_time_ms: note_start as f32 / sr * 1000.0,
            end_time_ms: note_end as f32 / sr * 1000.0,
            shift_semitones: 6.0,
        }];

        let input = TempWav::new("mixed-voicing-input");
        let output = TempWav::new("mixed-voicing-output");
        let mut writer = WavWriter::create(
            &input.path,
            WavSpec {
                channels: 1,
                sample_rate: 44_100,
                bits_per_sample: 32,
                sample_format: SampleFormat::Float,
            },
        )
        .unwrap();
        for &sample in &samples {
            writer.write_sample(sample).unwrap();
        }
        writer.finalize().unwrap();
        let request = PitchCommitRequest {
            input_audio_path: input.path.to_str().unwrap().to_owned(),
            output_audio_path: output.path.to_str().unwrap().to_owned(),
            segments: segments.clone(),
            contour: contour.clone(),
            retune_speed_ms: 0.0,
            formant_preserve: true,
        };
        commit_pitch_edit(request).await.unwrap();

        let mut reader = WavReader::open(&output.path).unwrap();
        let desktop: Vec<f32> = reader.samples::<f32>().collect::<Result<_, _>>().unwrap();
        let wasm = daw_dsp::knead::pitch_edit::commit_pitch_edit_wasm(
            &samples,
            sr,
            &serde_json::to_string(&segments).unwrap(),
            &serde_json::to_string(&contour).unwrap(),
            0.0,
            true,
        );
        assert_eq!(
            desktop, wasm,
            "desktop WAV render and WASM export must agree"
        );
        assert!(
            desktop[noise_start..trailing_silence_start]
                .iter()
                .any(|&sample| sample.abs() > 0.01),
            "the unvoiced noise must survive the commit"
        );
    }

    #[test]
    fn integer_wav_codes_read_as_code_over_two_to_the_bits_minus_one() {
        let cases: [(u16, [i32; 7], [f32; 7]); 3] = [
            (
                16,
                [0, 1, -1, 16_384, -16_384, 32_767, -32_768],
                [
                    0.0,
                    1.0 / 32_768.0,
                    -1.0 / 32_768.0,
                    0.5,
                    -0.5,
                    32_767.0 / 32_768.0,
                    -1.0,
                ],
            ),
            (
                24,
                [0, 1, -1, 4_194_304, -4_194_304, 8_388_607, -8_388_608],
                [
                    0.0,
                    1.0 / 8_388_608.0,
                    -1.0 / 8_388_608.0,
                    0.5,
                    -0.5,
                    8_388_607.0 / 8_388_608.0,
                    -1.0,
                ],
            ),
            // `f32` has no room for 2^31 - 1, so positive full scale rounds to 1.
            (
                32,
                [0, 1, -1, 1_073_741_824, -1_073_741_824, i32::MAX, i32::MIN],
                [
                    0.0,
                    1.0 / 2_147_483_648.0,
                    -1.0 / 2_147_483_648.0,
                    0.5,
                    -0.5,
                    1.0,
                    -1.0,
                ],
            ),
        ];
        for (bits, codes, expected) in cases {
            let input = TempWav::new("integer-scale");
            let spec = WavSpec {
                channels: 1,
                sample_rate: 44_100,
                bits_per_sample: bits,
                sample_format: SampleFormat::Int,
            };
            let mut writer = WavWriter::create(&input.path, spec).unwrap();
            for code in codes {
                writer.write_sample(code).unwrap();
            }
            writer.finalize().unwrap();

            let (_, samples) = read_pitch_samples(&input.path).unwrap();

            assert_eq!(samples, expected, "{bits}-bit");
        }
    }

    /// WAV stores 8-bit audio unsigned with silence at byte 128. The file is
    /// built by hand so the writer under the reader cannot hide a DC offset.
    #[test]
    fn eight_bit_wav_bytes_read_centred_on_128_at_full_scale_128() {
        let data: [u8; 7] = [128, 129, 127, 192, 64, 255, 0];
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        // The odd-length data chunk carries one pad byte.
        wav.extend_from_slice(&44u32.to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&1u16.to_le_bytes()); // channels
        wav.extend_from_slice(&44_100u32.to_le_bytes()); // sample rate
        wav.extend_from_slice(&44_100u32.to_le_bytes()); // byte rate
        wav.extend_from_slice(&1u16.to_le_bytes()); // block align
        wav.extend_from_slice(&8u16.to_le_bytes()); // bits per sample
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&7u32.to_le_bytes());
        wav.extend_from_slice(&data);
        wav.push(0);
        let input = TempWav::new("eight-bit-scale");
        std::fs::write(&input.path, wav).unwrap();

        let (_, samples) = read_pitch_samples(&input.path).unwrap();

        assert_eq!(
            samples,
            [
                0.0,
                1.0 / 128.0,
                -1.0 / 128.0,
                0.5,
                -0.5,
                127.0 / 128.0,
                -1.0
            ],
            "8-bit"
        );
    }

    /// List sibling temp files left behind for `output` — the atomic write
    /// path must clean these up on failure. The output file name is
    /// uuid-unique per test, so a prefix scan of its directory is precise.
    fn leftover_temp_files(output: &Path) -> Vec<std::path::PathBuf> {
        let file_name = output.file_name().unwrap().to_string_lossy().into_owned();
        std::fs::read_dir(output.parent().unwrap())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| {
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                name.starts_with(&file_name) && name.ends_with(".tmp")
            })
            .collect()
    }

    fn seed_previous_render(path: &Path) {
        let spec = WavSpec {
            channels: 1,
            sample_rate: 44_100,
            bits_per_sample: 32,
            sample_format: SampleFormat::Float,
        };
        let mut writer = WavWriter::create(path, spec).unwrap();
        for i in 0..50 {
            writer.write_sample(0.1f32 * (i % 3) as f32).unwrap();
        }
        writer.finalize().unwrap();
    }

    #[test]
    fn commit_creates_admitted_nested_output_and_preserves_path_refusals() {
        crate::host::runtime_scope::RuntimeScope::test_in_process(
            concat!(
                module_path!(),
                "::commit_creates_admitted_nested_output_and_preserves_path_refusals"
            ),
            |root| {
                let ipc = root.join("native/ipc");
                std::fs::create_dir_all(&ipc).unwrap();
                seed_previous_render(&ipc.join("source.wav"));
                let parent = ipc.join("pitch-edits/v2");
                assert!(!parent.exists());
                let contour = PitchContour {
                    points: vec![],
                    sample_rate: 44_100,
                    hop_size: 256,
                    algorithm: PITCH_DETECTION_ALGORITHM.to_string(),
                };
                let request = PitchCommitRequest {
                    input_audio_path: "source.wav".into(),
                    output_audio_path: "pitch-edits/v2/render.wav".into(),
                    segments: vec![],
                    contour,
                    retune_speed_ms: 0.0,
                    formant_preserve: false,
                };
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .build()
                    .unwrap();
                let denied = root.join("native/data/private/forbidden/output.wav");
                let mut forbidden = request.clone();
                forbidden.output_audio_path = denied.to_string_lossy().into_owned();
                assert!(runtime.block_on(commit_pitch_edit(forbidden)).is_err());
                assert!(!denied.parent().unwrap().exists());
                runtime
                    .block_on(commit_pitch_edit(request.clone()))
                    .unwrap();
                let output = parent.join("render.wav");
                let mut reader = WavReader::open(&output).unwrap();
                assert_eq!(reader.spec().channels, 1);
                assert_eq!(reader.spec().sample_rate, 44_100);
                assert_eq!(reader.spec().bits_per_sample, 32);
                assert_eq!(reader.spec().sample_format, SampleFormat::Float);
                let samples: Vec<f32> = reader.samples::<f32>().collect::<Result<_, _>>().unwrap();
                let source: Vec<f32> = (0..50).map(|i| 0.1f32 * (i % 3) as f32).collect();
                let expected = render_pitch_commit(
                    &source,
                    44_100.0,
                    &request.segments,
                    &request.contour,
                    PitchCommitSettings {
                        retune_speed_ms: 0.0,
                        formant_preserve: false,
                    },
                );
                assert_eq!(samples, expected);
                runtime.block_on(commit_pitch_edit(request)).unwrap();
                let mut reread = WavReader::open(output).unwrap();
                assert_eq!(
                    reread
                        .samples::<f32>()
                        .collect::<Result<Vec<_>, _>>()
                        .unwrap(),
                    expected
                );
            },
        );
    }

    /// Regression (issue #2823, pitch-edit arm): `commit_pitch_edit` used to
    /// hand the destination straight to `WavWriter::create`, which truncates
    /// it immediately — a mid-write failure (disk full, I/O fault) destroyed
    /// any previously valid render at the output path and left a truncated,
    /// headerless WAV behind. A failure injected mid-write, after a real
    /// sample has hit the writer, must leave the pre-existing output
    /// byte-for-byte untouched and no temp file behind.
    #[test]
    fn a_mid_write_failure_leaves_a_pre_existing_output_untouched() {
        let output = TempWav::new("atomic-write-failure");
        seed_previous_render(&output.path);
        let bytes_before = std::fs::read(&output.path).unwrap();

        let error = write_committed_wav(&output.path, 44_100, |writer| {
            writer
                .write_sample(0.5f32)
                .map_err(|e| format!("Failed to write sample: {e}"))?;
            Err("injected write failure".to_string())
        })
        .unwrap_err();

        assert_eq!(error.to_string(), "injected write failure");
        assert_eq!(
            std::fs::read(&output.path).unwrap(),
            bytes_before,
            "a failed write must leave the pre-existing output byte-for-byte intact"
        );
        assert!(
            leftover_temp_files(&output.path).is_empty(),
            "the temp file must be removed after a failed write"
        );
    }

    #[test]
    fn pitch_edit_refusals_keep_their_text() {
        assert_eq!(
            SampleWriteError(hound::Error::TooWide).to_string(),
            format!("Failed to write sample: {}", hound::Error::TooWide)
        );
        assert_eq!(
            PitchEditError::Open(hound::Error::Unsupported).to_string(),
            format!("Failed to open WAV: {}", hound::Error::Unsupported)
        );
    }

    #[test]
    fn a_mid_write_failure_reports_the_writers_own_text() {
        let output = TempWav::new("atomic-write-failure-text");
        seed_previous_render(&output.path);
        let bytes_before = std::fs::read(&output.path).unwrap();

        let error = write_committed_wav(&output.path, 44_100, |writer| {
            write_mono_samples(writer, &[0.5f32])?;
            Err(SampleWriteError(hound::Error::TooWide))
        })
        .map_err(PitchEditError::Write)
        .unwrap_err();

        assert_eq!(
            error.to_string(),
            format!("Failed to write sample: {}", hound::Error::TooWide)
        );
        assert_eq!(
            std::fs::read(&output.path).unwrap(),
            bytes_before,
            "a failed write must leave the pre-existing output byte-for-byte intact"
        );
        assert!(
            leftover_temp_files(&output.path).is_empty(),
            "the temp file must be removed after a failed write"
        );
    }

    /// The commit's success path: the destination holds the complete new mono
    /// WAV and no temp sibling remains.
    #[test]
    fn a_successful_commit_write_replaces_the_output_completely() {
        let output = TempWav::new("atomic-write-success");
        seed_previous_render(&output.path);

        write_committed_wav(&output.path, 44_100, |writer| {
            write_mono_samples(writer, &[0.25f32; 100])
        })
        .unwrap();

        let reader = WavReader::open(&output.path).unwrap();
        assert_eq!(reader.spec().channels, 1);
        assert_eq!(reader.spec().sample_rate, 44_100);
        assert_eq!(reader.duration(), 100);
        assert!(
            leftover_temp_files(&output.path).is_empty(),
            "the temp file must be renamed away on success"
        );
    }
}
