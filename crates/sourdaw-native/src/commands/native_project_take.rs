//! Bounded native project take requests.
//!
//! A native host may persist a completed qualified take as one interleaved float
//! WAV without replacing an existing destination. Per-route project media and
//! streaming recording remain separate work.

use daw_engine::{ProjectTakeError, ProjectTakeRequest, ProjectTakeTicket};

use crate::state::AppState;

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureProjectTakeError {
    NoEngine,
    EngineLock,
    Capture(ProjectTakeError),
}

pub fn capture_project_take(
    request: ProjectTakeRequest,
    state: &AppState,
) -> Result<ProjectTakeTicket, CaptureProjectTakeError> {
    {
        let mut engine = state
            .engine
            .lock()
            .map_err(|_| CaptureProjectTakeError::EngineLock)?;
        engine
            .as_mut()
            .ok_or(CaptureProjectTakeError::NoEngine)?
            .request_project_take(request)
            .map_err(CaptureProjectTakeError::Capture)
    }
}

pub fn capture_grouped_project_take(
    request: daw_engine::GroupedProjectTakeRequest,
    state: &AppState,
) -> Result<daw_engine::GroupedProjectTakeTicket, CaptureProjectTakeError> {
    let mut engine = state
        .engine
        .lock()
        .map_err(|_| CaptureProjectTakeError::EngineLock)?;
    engine
        .as_mut()
        .ok_or(CaptureProjectTakeError::NoEngine)?
        .request_grouped_project_take(request)
        .map_err(CaptureProjectTakeError::Capture)
}

/// Capture and persist a complete bounded take on the calling worker thread.
pub fn capture_project_take_to_wav(
    request: ProjectTakeRequest,
    path: String,
    state: &AppState,
) -> Result<daw_engine::ProjectTake, String> {
    use crate::commands::filesystem::{new_recording_destination, publish_new_recording};

    let target = new_recording_destination(&path)?;
    let first_frame = request.first_frame;
    let frame_count = request.frame_count as usize;
    let channels = request
        .endpoints
        .len()
        .checked_mul(2)
        .and_then(|count| u16::try_from(count).ok())
        .filter(|count| *count > 0)
        .ok_or("Invalid recording channel count")?;
    let (ticket, rate) = {
        let mut engine = state.engine.lock().map_err(|_| "EngineLock")?;
        let engine = engine.as_mut().ok_or("NoEngine")?;
        let rate = f64::from(engine.sample_rate());
        if !rate.is_finite() || rate <= 0.0 || rate.fract() != 0.0 || rate > f64::from(u32::MAX) {
            return Err("Invalid recording sample rate".into());
        }
        let rate = rate as u32;
        rate.checked_mul(u32::from(channels))
            .and_then(|value| value.checked_mul(4))
            .ok_or("Recording byte rate exceeds WAV limits")?;
        let ticket = engine
            .request_project_take(request)
            .map_err(|error| format!("{error:?}"))?;
        (ticket, rate)
    };
    let take = ticket.wait().map_err(|error| format!("{error:?}"))?;
    let frames = take.channels.first().map_or(0, Vec::len);
    if take.first_frame != first_frame
        || frames != frame_count
        || take.channels.len() != usize::from(channels)
        || take
            .channels
            .iter()
            .any(|channel| channel.len() != frame_count)
    {
        return Err("Invalid completed recording channels".into());
    }
    publish_new_recording(&path, &target, |file| {
        let spec = hound::WavSpec {
            channels,
            sample_rate: rate,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        };
        let mut writer = hound::WavWriter::new(std::io::BufWriter::new(file), spec)
            .map_err(|error| error.to_string())?;
        for frame in 0..frames {
            for channel in &take.channels {
                writer
                    .write_sample(channel[frame])
                    .map_err(|error| error.to_string())?;
            }
        }
        writer.finalize().map_err(|error| error.to_string())
    })?;
    Ok(take)
}

#[cfg(test)]
mod tests;
