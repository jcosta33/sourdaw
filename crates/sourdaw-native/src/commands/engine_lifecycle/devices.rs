use daw_engine::{
    assess_clock_drift_warning_for_platform, enumerate_audio_devices, AudioDeviceDescriptor,
    AudioDeviceInventory, InputOutputClockWarning, OutputDeviceFallbackNotice,
    OutputFallbackReason, RequestedAudioDevice,
};
use serde::{Deserialize, Serialize};

use crate::commands::crumbs::CrumbsState;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::{locked_or_poisoned, AppState};

use super::{
    drain_for_reconfigure, finish_retired_engine_drain, retire_dormant_plugins, ReconfigureDrain,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceDescriptorDto {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub supported_min_buffer_frames: Option<u64>,
    pub supported_max_buffer_frames: Option<u64>,
    pub supported_step_buffer_frames: Option<u64>,
    pub supported_sample_rates: Vec<u32>,
}

impl From<AudioDeviceDescriptor> for AudioDeviceDescriptorDto {
    fn from(descriptor: AudioDeviceDescriptor) -> Self {
        Self {
            id: descriptor.id,
            name: descriptor.name,
            is_default: descriptor.is_default,
            supported_min_buffer_frames: descriptor
                .supported_buffer_size_range
                .map(|r| r.min_frames as u64),
            supported_max_buffer_frames: descriptor
                .supported_buffer_size_range
                .map(|r| r.max_frames as u64),
            supported_step_buffer_frames: descriptor
                .supported_buffer_size_range
                .map(|r| r.step_frames as u64),
            supported_sample_rates: descriptor.supported_sample_rates,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInventoryDto {
    pub outputs: Vec<AudioDeviceDescriptorDto>,
    pub inputs: Vec<AudioDeviceDescriptorDto>,
}

impl From<AudioDeviceInventory> for AudioDeviceInventoryDto {
    fn from(inventory: AudioDeviceInventory) -> Self {
        Self {
            outputs: inventory.outputs.into_iter().map(Into::into).collect(),
            inputs: inventory.inputs.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestedAudioDeviceDto {
    pub id: String,
    pub name: Option<String>,
}

impl From<RequestedAudioDeviceDto> for RequestedAudioDevice {
    fn from(dto: RequestedAudioDeviceDto) -> Self {
        Self {
            id: dto.id,
            name: dto.name,
        }
    }
}

impl From<&RequestedAudioDevice> for RequestedAudioDeviceDto {
    fn from(device: &RequestedAudioDevice) -> Self {
        Self {
            id: device.id.clone(),
            name: device.name.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OutputFallbackReasonDto {
    DeviceMissing,
    OpenFailed,
}

impl From<OutputFallbackReason> for OutputFallbackReasonDto {
    fn from(reason: OutputFallbackReason) -> Self {
        match reason {
            OutputFallbackReason::DeviceMissing => Self::DeviceMissing,
            OutputFallbackReason::OpenFailed => Self::OpenFailed,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputDeviceFallbackNoticeDto {
    pub requested_device_id: String,
    pub requested_device_name: Option<String>,
    pub granted_device_id: Option<String>,
    pub granted_device_name: Option<String>,
    pub reason: OutputFallbackReasonDto,
}

impl From<&OutputDeviceFallbackNotice> for OutputDeviceFallbackNoticeDto {
    fn from(notice: &OutputDeviceFallbackNotice) -> Self {
        Self {
            requested_device_id: notice.requested_device_id.clone(),
            requested_device_name: notice.requested_device_name.clone(),
            granted_device_id: notice.granted_device_id.clone(),
            granted_device_name: notice.granted_device_name.clone(),
            reason: notice.reason.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputOutputClockWarningDto {
    pub output_device_id: String,
    pub output_device_name: Option<String>,
    pub input_device_id: String,
    pub input_device_name: Option<String>,
    pub aggregate_device_hint: Option<String>,
}

impl From<InputOutputClockWarning> for InputOutputClockWarningDto {
    fn from(warning: InputOutputClockWarning) -> Self {
        Self {
            output_device_id: warning.output_device_id,
            output_device_name: warning.output_device_name,
            input_device_id: warning.input_device_id,
            input_device_name: warning.input_device_name,
            aggregate_device_hint: warning.aggregate_device_hint,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceStatus {
    pub running: bool,
    pub requested_output_device: Option<RequestedAudioDeviceDto>,
    pub granted_output_device_id: Option<String>,
    pub granted_output_device_name: Option<String>,
    pub output_fallback_notice: Option<OutputDeviceFallbackNoticeDto>,
    pub requested_input_device: Option<RequestedAudioDeviceDto>,
    pub clock_drift_warning: Option<InputOutputClockWarningDto>,
    pub requested_sample_rate: Option<u32>,
    pub granted_sample_rate: Option<u32>,
    pub supported_sample_rates: Vec<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReconfigureSampleRateOutcome {
    Applied,
    Unchanged,
    RefusedWhileRecording,
    InvalidSampleRate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconfigureSampleRateResult {
    pub outcome: ReconfigureSampleRateOutcome,
    pub requested_sample_rate: Option<u32>,
    pub retired_instance_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReconfigureDeviceOutcome {
    Applied,
    Unchanged,
    RefusedWhileRecording,
    InvalidDeviceId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconfigureDeviceResult {
    pub outcome: ReconfigureDeviceOutcome,
    pub retired_instance_ids: Vec<String>,
    pub clock_drift_warning: Option<InputOutputClockWarningDto>,
}

fn validate_requested_device(
    device: Option<RequestedAudioDeviceDto>,
) -> Result<Option<RequestedAudioDevice>, ()> {
    let Some(dto) = device else {
        return Ok(None);
    };
    if dto.id.trim().is_empty() {
        return Err(());
    }
    Ok(Some(dto.into()))
}

fn clock_warning_for_devices(
    output_id: Option<&str>,
    output_name: Option<&str>,
    input: Option<&RequestedAudioDevice>,
) -> Option<InputOutputClockWarningDto> {
    let input = input?;
    assess_clock_drift_warning_for_platform(
        output_id,
        output_name,
        Some(input.id.as_str()),
        input.name.as_deref(),
    )
    .map(Into::into)
}

/// Enumerate available audio output and input devices on the host.
pub fn list_audio_devices() -> AudioDeviceInventoryDto {
    enumerate_audio_devices().into()
}

/// Read the active or configured output/input device state, fallback notice, and clock warning.
pub fn get_audio_device_status(state: &AppState) -> AudioDeviceStatus {
    let preferred_output = locked_or_poisoned(&state.preferred_output_device).clone();
    let preferred_input = locked_or_poisoned(&state.preferred_input_device).clone();
    let stored_notice = locked_or_poisoned(&state.output_fallback_notice).clone();
    let preferred_sample_rate = *locked_or_poisoned(&state.preferred_sample_rate);

    let engine_guard = locked_or_poisoned(&state.engine);
    match engine_guard.as_ref() {
        Some(engine) => {
            let requested_output = preferred_output
                .as_ref()
                .or_else(|| engine.requested_output_device());
            let requested_input = preferred_input
                .as_ref()
                .or_else(|| engine.requested_input_device());
            let granted_output_device_id = engine.output_device_id().map(ToString::to_string);
            let granted_output_device_name = engine.output_device_name().map(ToString::to_string);
            let effective_output_id = granted_output_device_id
                .as_deref()
                .or_else(|| requested_output.map(|d| d.id.as_str()));
            let effective_output_name = granted_output_device_name
                .as_deref()
                .or_else(|| requested_output.and_then(|d| d.name.as_deref()));

            AudioDeviceStatus {
                running: engine.is_rendering(),
                requested_output_device: requested_output.map(Into::into),
                clock_drift_warning: clock_warning_for_devices(
                    effective_output_id,
                    effective_output_name,
                    requested_input,
                ),
                granted_output_device_id,
                granted_output_device_name,
                output_fallback_notice: stored_notice
                    .as_ref()
                    .or_else(|| engine.output_fallback_notice())
                    .map(Into::into),
                requested_input_device: requested_input.map(Into::into),
                requested_sample_rate: preferred_sample_rate
                    .or_else(|| engine.requested_sample_rate()),
                granted_sample_rate: (engine.sample_rate() > 0.0)
                    .then(|| engine.sample_rate().round() as u32),
                supported_sample_rates: engine.supported_sample_rates().to_vec(),
            }
        }
        None => AudioDeviceStatus {
            running: false,
            clock_drift_warning: clock_warning_for_devices(
                preferred_output.as_ref().map(|d| d.id.as_str()),
                preferred_output.as_ref().and_then(|d| d.name.as_deref()),
                preferred_input.as_ref(),
            ),
            requested_output_device: preferred_output.as_ref().map(Into::into),
            granted_output_device_id: None,
            granted_output_device_name: None,
            output_fallback_notice: stored_notice.as_ref().map(Into::into),
            requested_input_device: preferred_input.as_ref().map(Into::into),
            requested_sample_rate: preferred_sample_rate,
            granted_sample_rate: None,
            supported_sample_rates: Vec::new(),
        },
    }
}

/// Update the preferred audio sample rate, retiring any non-recording engine
/// so the next graph batch boots with the new rate request.
pub async fn set_preferred_sample_rate(
    requested_sample_rate: Option<u32>,
    state: &AppState,
    crumbs: &CrumbsState,
    windows_host: &dyn PluginWindowHost,
) -> ReconfigureSampleRateResult {
    if requested_sample_rate == Some(0) {
        return ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::InvalidSampleRate,
            requested_sample_rate,
            retired_instance_ids: Vec::new(),
        };
    }

    match drain_for_reconfigure(state, crumbs, true, |_| {
        let mut preferred = locked_or_poisoned(&state.preferred_sample_rate);
        if *preferred == requested_sample_rate {
            return false;
        }
        *preferred = requested_sample_rate;
        true
    })
    .await
    {
        ReconfigureDrain::RefusedWhileRecording => ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::RefusedWhileRecording,
            requested_sample_rate,
            retired_instance_ids: Vec::new(),
        },
        ReconfigureDrain::Unchanged => ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::Unchanged,
            requested_sample_rate,
            retired_instance_ids: Vec::new(),
        },
        ReconfigureDrain::AppliedStopped { dormant_plugins } => {
            let retired_instance_ids = if dormant_plugins.is_empty() {
                Vec::new()
            } else {
                retire_dormant_plugins(state, dormant_plugins, windows_host)
            };
            ReconfigureSampleRateResult {
                outcome: ReconfigureSampleRateOutcome::Applied,
                requested_sample_rate,
                retired_instance_ids,
            }
        }
        ReconfigureDrain::Drained {
            handle,
            engine_owned_plugins,
            dormant_plugins,
            crumbs_work,
        } => {
            let mut retired_instance_ids = finish_retired_engine_drain(
                state,
                crumbs,
                windows_host,
                handle,
                engine_owned_plugins,
                crumbs_work,
            );
            if !dormant_plugins.is_empty() {
                retired_instance_ids.extend(retire_dormant_plugins(
                    state,
                    dormant_plugins,
                    windows_host,
                ));
                retired_instance_ids.sort();
            }
            ReconfigureSampleRateResult {
                outcome: ReconfigureSampleRateOutcome::Applied,
                requested_sample_rate,
                retired_instance_ids,
            }
        }
    }
}

/// Update the preferred output device, retiring any non-recording engine so the
/// next batch opens it.
pub async fn set_preferred_output_device(
    device: Option<RequestedAudioDeviceDto>,
    state: &AppState,
    crumbs: &CrumbsState,
    windows_host: &dyn PluginWindowHost,
) -> ReconfigureDeviceResult {
    let Ok(next_device) = validate_requested_device(device) else {
        return ReconfigureDeviceResult {
            outcome: ReconfigureDeviceOutcome::InvalidDeviceId,
            retired_instance_ids: Vec::new(),
            clock_drift_warning: None,
        };
    };

    let mut observed_engine_output: Option<(Option<String>, Option<String>)> = None;
    let drain = drain_for_reconfigure(state, crumbs, false, |engine| {
        if let Some(engine) = engine {
            observed_engine_output = Some((
                engine.output_device_id().map(ToString::to_string),
                engine.output_device_name().map(ToString::to_string),
            ));
        }
        let mut preferred = locked_or_poisoned(&state.preferred_output_device);
        let mut notice = locked_or_poisoned(&state.output_fallback_notice);
        if *preferred == next_device && notice.is_none() {
            return false;
        }
        *preferred = next_device.clone();
        *notice = None;
        true
    })
    .await;

    let preferred_input = locked_or_poisoned(&state.preferred_input_device).clone();
    let (live_out_id, live_out_name) = observed_engine_output.unwrap_or((None, None));
    let keep_live_default = matches!(drain, ReconfigureDrain::Unchanged);
    let effective_out_id = next_device.as_ref().map(|d| d.id.as_str()).or_else(|| {
        keep_live_default
            .then_some(live_out_id.as_deref())
            .flatten()
    });
    let effective_out_name = next_device
        .as_ref()
        .and_then(|d| d.name.as_deref())
        .or_else(|| {
            keep_live_default
                .then_some(live_out_name.as_deref())
                .flatten()
        });

    finish_device_reconfigure(
        drain,
        state,
        crumbs,
        windows_host,
        clock_warning_for_devices(
            effective_out_id,
            effective_out_name,
            preferred_input.as_ref(),
        ),
    )
}

/// Update the preferred input device, retiring any non-recording engine so the
/// next capture period opens it. Separate input/output devices surface a
/// clock-drift warning without refusing selection.
pub async fn set_preferred_input_device(
    device: Option<RequestedAudioDeviceDto>,
    state: &AppState,
    crumbs: &CrumbsState,
    windows_host: &dyn PluginWindowHost,
) -> ReconfigureDeviceResult {
    let Ok(next_device) = validate_requested_device(device) else {
        return ReconfigureDeviceResult {
            outcome: ReconfigureDeviceOutcome::InvalidDeviceId,
            retired_instance_ids: Vec::new(),
            clock_drift_warning: None,
        };
    };

    let mut observed_engine_output: Option<(Option<String>, Option<String>)> = None;
    let drain = drain_for_reconfigure(state, crumbs, false, |engine| {
        if let Some(engine) = engine {
            observed_engine_output = Some((
                engine.output_device_id().map(ToString::to_string),
                engine.output_device_name().map(ToString::to_string),
            ));
        }
        let mut preferred = locked_or_poisoned(&state.preferred_input_device);
        if *preferred == next_device {
            return false;
        }
        *preferred = next_device.clone();
        true
    })
    .await;

    let preferred_output = locked_or_poisoned(&state.preferred_output_device).clone();
    let (live_out_id, live_out_name) = observed_engine_output.unwrap_or((None, None));
    let effective_out_id = live_out_id
        .as_deref()
        .or_else(|| preferred_output.as_ref().map(|d| d.id.as_str()));
    let effective_out_name = live_out_name
        .as_deref()
        .or_else(|| preferred_output.as_ref().and_then(|d| d.name.as_deref()));

    finish_device_reconfigure(
        drain,
        state,
        crumbs,
        windows_host,
        clock_warning_for_devices(effective_out_id, effective_out_name, next_device.as_ref()),
    )
}

fn finish_device_reconfigure(
    drain: ReconfigureDrain,
    state: &AppState,
    crumbs: &CrumbsState,
    windows_host: &dyn PluginWindowHost,
    clock_drift_warning: Option<InputOutputClockWarningDto>,
) -> ReconfigureDeviceResult {
    match drain {
        ReconfigureDrain::RefusedWhileRecording => ReconfigureDeviceResult {
            outcome: ReconfigureDeviceOutcome::RefusedWhileRecording,
            retired_instance_ids: Vec::new(),
            clock_drift_warning: None,
        },
        ReconfigureDrain::Unchanged => ReconfigureDeviceResult {
            outcome: ReconfigureDeviceOutcome::Unchanged,
            retired_instance_ids: Vec::new(),
            clock_drift_warning,
        },
        ReconfigureDrain::AppliedStopped { .. } => ReconfigureDeviceResult {
            outcome: ReconfigureDeviceOutcome::Applied,
            retired_instance_ids: Vec::new(),
            clock_drift_warning,
        },
        ReconfigureDrain::Drained {
            handle,
            engine_owned_plugins,
            crumbs_work,
            ..
        } => {
            let retired_instance_ids = finish_retired_engine_drain(
                state,
                crumbs,
                windows_host,
                handle,
                engine_owned_plugins,
                crumbs_work,
            );
            ReconfigureDeviceResult {
                outcome: ReconfigureDeviceOutcome::Applied,
                retired_instance_ids,
                clock_drift_warning,
            }
        }
    }
}
