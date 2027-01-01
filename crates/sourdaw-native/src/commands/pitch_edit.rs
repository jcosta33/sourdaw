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
mod tests;
