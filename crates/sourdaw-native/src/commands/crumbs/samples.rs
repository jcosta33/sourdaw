//! Crumbs sample acquisition: decode a file, classify it, and hand it to the
//! instance's command-side sample map and the engine's pool.

use std::sync::Arc;

use daw_dsp::crumbs::analysis::bpm::estimate_bpm;
use daw_dsp::crumbs::analysis::pitch::detect_pitch;
use daw_dsp::crumbs::sample::SampleData;
use daw_dsp::crumbs::types::CrumbsCommand;
use serde::{Deserialize, Serialize};

use super::state::CrumbsState;
use crate::commands::filesystem;

// ── IPC Types ──────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SampleLoadResult {
    pub sample_id: u32,
    pub sample_rate: u32,
    pub channels: u32,
    pub frame_count: u32,
    pub duration_secs: f64,
    pub detected_root: Option<u8>,
    pub detected_bpm: Option<f32>,
    pub category: String,
    pub decode_warning_count: u64,
    pub decode_warnings: Vec<String>,
}

/// Load a sample from disk into a crumbs instance.
///
/// Decodes the audio file, runs pitch and BPM analysis, and returns metadata.
pub async fn load_sample(
    instance_id: String,
    file_path: String,
    expected_incarnation: String,
    state: &CrumbsState,
) -> Result<SampleLoadResult, String> {
    load_sample_with_decoder(
        instance_id,
        file_path,
        expected_incarnation,
        state,
        daw_io::decode_audio_file,
    )
}

pub(super) fn load_sample_with_decoder(
    instance_id: String,
    file_path: String,
    expected_incarnation: String,
    state: &CrumbsState,
    decode: impl FnOnce(&str) -> Result<daw_io::DecodedAudio, daw_io::AudioDecodeError>,
) -> Result<SampleLoadResult, String> {
    let incarnation = expected_incarnation
        .parse::<u64>()
        .map_err(|_| "Invalid Crumbs incarnation".to_string())?;
    if incarnation.to_string() != expected_incarnation {
        return Err("Invalid Crumbs incarnation".to_string());
    }
    {
        let instances = state
            .instances
            .lock()
            .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;
        let instance = instances
            .get(&instance_id)
            .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;
        if instance.recording().incarnation != incarnation {
            return Err("Crumbs instance incarnation changed".to_string());
        }
    }
    let file_path =
        filesystem::resolve_existing_file_path(&file_path).map_err(|e| e.to_string())?;
    let file_path = file_path.to_string_lossy().to_string();

    // Decode the audio file.
    let decoded = decode(&file_path).map_err(|error| error.to_string())?;

    let sample_rate = decoded.sample_rate;
    let channels = decoded.channels;
    let decode_warning_count = decoded.decode_warning_count;
    let decode_warnings = decoded.decode_warnings;
    let samples_vec = decoded.samples;

    // Build SampleData from decoded channels.
    let sample_data = if channels >= 2 && samples_vec.len() >= 2 {
        SampleData::from_stereo(samples_vec[0].clone(), samples_vec[1].clone(), sample_rate)
    } else if !samples_vec.is_empty() {
        SampleData::from_mono(samples_vec[0].clone(), sample_rate)
    } else {
        return Err("No audio data in file".to_string());
    };

    let frame_count = sample_data.frame_count() as u32;
    let duration_secs = sample_data.meta.duration_secs;

    // Run pitch detection on mono mix.
    let mono_samples = &sample_data.left;
    let pitch_result = detect_pitch(mono_samples, sample_rate as f32);

    // Run BPM estimation.
    let bpm_result = estimate_bpm(mono_samples, sample_rate);

    // Determine category.
    let category = classify_sample(mono_samples, sample_rate, &pitch_result);

    // Wrap in Arc for sharing.
    let shared_data = Arc::new(sample_data);

    // Add to engine.
    let mut instances = state
        .instances
        .lock()
        .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;
    let instance = instances
        .get_mut(&instance_id)
        .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;

    if instance.recording().incarnation != incarnation {
        return Err("Crumbs instance incarnation changed".to_string());
    }
    let sample_id = instance.next_sample_id;
    instance.next_sample_id += 1;

    // Store in app state for analysis commands.
    instance.samples.insert(sample_id, shared_data.clone());

    // Send to the engine. A dormant instance records the selection instead;
    // the pool itself is replayed from the map above when it attaches.
    instance
        .send(CrumbsCommand::AddSample {
            id: sample_id,
            data: shared_data,
        })
        .map_err(|refusal| refusal.to_string())?;
    instance
        .send(CrumbsCommand::SetActiveSample(sample_id))
        .map_err(|refusal| refusal.to_string())?;

    Ok(SampleLoadResult {
        sample_id,
        sample_rate,
        channels,
        frame_count,
        duration_secs,
        detected_root: pitch_result.midi_note,
        detected_bpm: bpm_result.bpm,
        category,
        decode_warning_count,
        decode_warnings,
    })
}

fn classify_sample(
    samples: &[f32],
    sample_rate: u32,
    pitch_result: &daw_dsp::crumbs::analysis::pitch::PitchResult,
) -> String {
    // Simple heuristic: short samples with no clear pitch are percussive,
    // samples with detected pitch are tonal, longer samples may be loops.
    let duration = samples.len() as f64 / sample_rate as f64;

    if duration < 2.0 && pitch_result.confidence < 0.5 {
        "percussive".to_string()
    } else if pitch_result.confidence >= 0.5 {
        "tonal".to_string()
    } else if duration >= 2.0 {
        "loop".to_string()
    } else {
        "unknown".to_string()
    }
}
