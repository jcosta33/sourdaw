use serde::{Deserialize, Serialize};
use std::fmt;

/// Frame ceiling shared with offline rendering: ten minutes at 48 kHz.
/// An over-long clip is a command error; the PCM `Vec<f32>` is never allocated.
pub const MAX_DENOISE_FRAMES: usize = 48_000 * 600;

const BYTES_PER_SAMPLE: usize = 4;

#[derive(Debug, Serialize, Deserialize)]
pub struct DenoiseRequest {
    pub sample_rate: u32,
    /// Number of channel planes in the PCM payload.
    pub channels: u32,
    pub strength: f64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DenoiseResult {
    /// Float32 little-endian PCM bytes in channel-planar order:
    /// `[ch0 frames…][ch1 frames…]…`.
    pub samples: Vec<u8>,
    pub noise_floor_db: f64,
    pub processing_time_ms: u64,
}

struct DenoisePcm {
    samples: Vec<f32>,
    sample_rate: u32,
    channels: u32,
    strength: f64,
}

struct DenoisePcmResult {
    samples: Vec<f32>,
    noise_floor_db: f64,
    processing_time_ms: u64,
}

/// Why a denoise request was refused. `Display` is the message the renderer
/// receives through the napi edge.
#[derive(Debug)]
enum DenoiseError {
    MisalignedPcm {
        byte_len: usize,
    },
    NoChannels,
    ChannelsDoNotDivideSamples {
        sample_count: usize,
        channels: usize,
    },
    FrameCeilingExceeded {
        frames: usize,
    },
    TaskFailed(tokio::task::JoinError),
}

impl fmt::Display for DenoiseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MisalignedPcm { byte_len } => write!(
                f,
                "Denoise PCM byte length {byte_len} is not a whole number of f32 samples"
            ),
            Self::NoChannels => f.write_str("Denoise channel count must be at least 1"),
            Self::ChannelsDoNotDivideSamples {
                sample_count,
                channels,
            } => write!(
                f,
                "Denoise sample count {sample_count} must be divisible by channel count {channels}"
            ),
            Self::FrameCeilingExceeded { frames } => write!(
                f,
                "Denoise clip length {frames} frames exceeds the {MAX_DENOISE_FRAMES}-frame ceiling"
            ),
            Self::TaskFailed(error) => write!(f, "Denoise task failed: {error}"),
        }
    }
}

impl std::error::Error for DenoiseError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::TaskFailed(source) => Some(source),
            _ => None,
        }
    }
}

/// Sample count of a Float32 LE payload, or an alignment error.
pub fn denoise_pcm_sample_count(byte_len: usize) -> Result<usize, String> {
    pcm_sample_count(byte_len).map_err(|error| error.to_string())
}

fn pcm_sample_count(byte_len: usize) -> Result<usize, DenoiseError> {
    if !byte_len.is_multiple_of(BYTES_PER_SAMPLE) {
        return Err(DenoiseError::MisalignedPcm { byte_len });
    }
    Ok(byte_len / BYTES_PER_SAMPLE)
}

fn denoise_pcm_frame_count(byte_len: usize, channels: u32) -> Result<usize, DenoiseError> {
    let sample_count = pcm_sample_count(byte_len)?;
    let channels = validate_channel_layout(sample_count, channels)?;
    validate_frame_ceiling(sample_count / channels)
}

fn decode_denoise_pcm(bytes: &[u8], channels: u32) -> Result<Vec<f32>, DenoiseError> {
    denoise_pcm_frame_count(bytes.len(), channels)?;
    let count = pcm_sample_count(bytes.len())?;
    let mut samples = Vec::with_capacity(count);
    for chunk in bytes.as_chunks::<BYTES_PER_SAMPLE>().0 {
        samples.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Ok(samples)
}

fn encode_denoise_pcm(samples: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(samples.len() * BYTES_PER_SAMPLE);
    for sample in samples {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    bytes
}

/// Denoise audio using a noise-floor-keyed downward expander.
///
/// `samples` is Float32 little-endian PCM bytes in channel-planar order:
/// `[ch0 frames…][ch1 frames…]…`, where
/// `frames = (samples.len() / BYTES_PER_SAMPLE) / request.channels`. The DSP
/// pass runs off the async worker via `spawn_blocking`.
///
/// The browser fallback mirrors this curve: the same Denoise action must render
/// the same audio in every runtime, so a change here needs the matching change
/// there.
///
/// A model-backed replacement requires separate artifact admission.
pub async fn denoise_audio(
    request: DenoiseRequest,
    samples: Vec<u8>,
) -> Result<DenoiseResult, String> {
    denoise_planar_pcm(request, samples)
        .await
        .map_err(|error| error.to_string())
}

async fn denoise_planar_pcm(
    request: DenoiseRequest,
    samples: Vec<u8>,
) -> Result<DenoiseResult, DenoiseError> {
    let pcm = decode_denoise_pcm(&samples, request.channels)?;
    tokio::task::spawn_blocking(move || {
        let processed = denoise_audio_blocking(DenoisePcm {
            samples: pcm,
            sample_rate: request.sample_rate,
            channels: request.channels,
            strength: request.strength,
        })?;
        Ok(DenoiseResult {
            samples: encode_denoise_pcm(&processed.samples),
            noise_floor_db: processed.noise_floor_db,
            processing_time_ms: processed.processing_time_ms,
        })
    })
    .await
    .map_err(DenoiseError::TaskFailed)?
}

/// Length of the analysis window at the head of the clip, in seconds.
const NOISE_WINDOW_SECONDS: f64 = 0.5;

/// Exponent scale `K` of the expansion curve `gain = ratio^(strength * K)`.
/// See [`expander_gain`] for the resulting slope and depth.
const EXPANSION_EXPONENT_SCALE: f32 = 5.0;

/// Envelope-follower attack, in seconds. Fast enough that onsets above the
/// floor open the gate without audible clipping of the attack transient.
const ENVELOPE_ATTACK_SECONDS: f32 = 0.002;

/// Envelope-follower release, in seconds. Slow enough that the gain rides
/// the signal's level, not its waveform — see [`expander_gain`].
const ENVELOPE_RELEASE_SECONDS: f32 = 0.1;

fn denoise_audio_blocking(request: DenoisePcm) -> Result<DenoisePcmResult, DenoiseError> {
    let start = std::time::Instant::now();
    let strength = request.strength.clamp(0.0, 1.0);
    let channels = validate_channel_layout(request.samples.len(), request.channels)?;
    let frames = validate_frame_ceiling(request.samples.len() / channels)?;
    let mut output = request.samples;

    let noise_power = estimate_noise_power(&output, request.sample_rate, channels);
    let noise_floor_db = 10.0 * noise_power.max(1e-12).log10();

    // Strength 0 is bit-exact pass-through: skipping the loop (rather than
    // multiplying by a computed gain of 1.0) guarantees it.
    if strength > 0.0 && frames > 0 {
        let threshold = (noise_power * (1.0 + strength * 3.0)).sqrt() as f32;
        let strength = strength as f32;
        let attack = envelope_coefficient(request.sample_rate, ENVELOPE_ATTACK_SECONDS);
        let release = envelope_coefficient(request.sample_rate, ENVELOPE_RELEASE_SECONDS);
        for channel in output.chunks_exact_mut(frames) {
            // Each channel owns an envelope so a preceding channel cannot
            // alter the gain at the start of the next channel plane.
            let mut envelope = 0.0_f32;
            for sample in channel {
                let abs = sample.abs();
                let coefficient = if abs > envelope { attack } else { release };
                envelope = abs + coefficient * (envelope - abs);
                // `envelope < threshold` is false when the threshold is 0 (a
                // digitally silent analysis window), so silence passes through.
                if envelope < threshold {
                    *sample *= expander_gain(envelope / threshold, strength);
                }
            }
        }
    }

    Ok(DenoisePcmResult {
        samples: output,
        noise_floor_db,
        processing_time_ms: start.elapsed().as_millis() as u64,
    })
}

/// One-pole smoothing coefficient for a time constant in seconds.
fn envelope_coefficient(sample_rate: u32, time_seconds: f32) -> f32 {
    (-1.0 / (time_seconds * sample_rate as f32)).exp()
}

fn validate_channel_layout(sample_count: usize, channels: u32) -> Result<usize, DenoiseError> {
    if channels == 0 {
        return Err(DenoiseError::NoChannels);
    }
    let channels = channels as usize;
    if !sample_count.is_multiple_of(channels) {
        return Err(DenoiseError::ChannelsDoNotDivideSamples {
            sample_count,
            channels,
        });
    }
    Ok(channels)
}

fn validate_frame_ceiling(frames: usize) -> Result<usize, DenoiseError> {
    if frames > MAX_DENOISE_FRAMES {
        return Err(DenoiseError::FrameCeilingExceeded { frames });
    }
    Ok(frames)
}

/// Estimate the noise power (mean squared sample value) from up to the first
/// [`NOISE_WINDOW_SECONDS`] of every channel.
///
/// The mean divides by the number of samples actually summed, so a clip
/// shorter than the window is averaged over what exists instead of being
/// diluted by the nominal window length.
fn estimate_noise_power(samples: &[f32], sample_rate: u32, channels: usize) -> f64 {
    let frames = samples.len() / channels;
    let hop = 1024_usize;
    let noise_frames = (sample_rate as f64 * NOISE_WINDOW_SECONDS / hop as f64) as usize;
    let counted_frames = (noise_frames * hop).min(frames);
    let mut noise_power = 0.0_f64;
    for channel in 0..channels {
        let channel_start = channel * frames;
        for sample in &samples[channel_start..channel_start + counted_frames] {
            noise_power += (*sample as f64) * (*sample as f64);
        }
    }
    noise_power / (counted_frames * channels).max(1) as f64
}

/// Gain applied below the expander threshold, where
/// `ratio = envelope / threshold` is in `[0, 1)`.
///
/// The curve is a variable-ratio downward expander:
///
/// `gain = ratio^(strength * K)`, `K =` [`EXPANSION_EXPONENT_SCALE`]
///
/// which makes it, by construction:
/// - identity at `strength == 0` (`gain == ratio⁰ == 1` for every
///   `ratio > 0`; the caller additionally skips processing entirely so the
///   pass-through is bit-exact);
/// - continuous at the threshold for every strength (`gain → 1` as
///   `ratio → 1`, matching the unity gain above the threshold);
/// - monotone: non-decreasing in `ratio`, non-increasing in `strength`;
/// - silence stays silence for any `strength > 0` (`gain == 0` at
///   `ratio == 0`, no residual gain floor);
/// - a steady-state downward expansion slope of `(1 + strength * K) : 1` in
///   dB below the threshold. The threshold sits `sqrt(1 + 3 * strength)`
///   above the estimated floor RMS, so material at the noise floor gets
///   `ratio = 1 / sqrt(1 + 3 * strength)`: about −17.2 dB at the shipped
///   strength 0.7, −30.1 dB at strength 1.
///
/// Callers must key `ratio` off the smoothed envelope, never the
/// instantaneous sample — see the follower in `denoise_audio_blocking`.
fn expander_gain(ratio: f32, strength: f32) -> f32 {
    ratio.powf(strength * EXPANSION_EXPONENT_SCALE)
}

#[cfg(test)]
mod tests;
