use super::BufferSizeRange;

/// Control-side description of an available audio output or input endpoint.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AudioDeviceDescriptor {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub supported_buffer_size_range: Option<BufferSizeRange>,
    pub supported_sample_rates: Vec<u32>,
}

/// Available audio endpoints discovered on the host.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AudioDeviceInventory {
    pub outputs: Vec<AudioDeviceDescriptor>,
    pub inputs: Vec<AudioDeviceDescriptor>,
}

/// User-selected audio endpoint identified by stable platform device ID.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestedAudioDevice {
    pub id: String,
    pub name: Option<String>,
}

/// Why a requested output device could not be opened and fell back to default.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutputFallbackReason {
    DeviceMissing,
    OpenFailed,
}

/// Notice recorded when a requested output device was unavailable or failed to open.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutputDeviceFallbackNotice {
    pub requested_device_id: String,
    pub requested_device_name: Option<String>,
    pub granted_device_id: Option<String>,
    pub granted_device_name: Option<String>,
    pub reason: OutputFallbackReason,
}

pub const MACOS_AGGREGATE_DEVICE_HINT: &str = "On macOS, create a CoreAudio Aggregate Device in Audio MIDI Setup to share one clock between separate input and output interfaces.";

/// Advisory warning when input and output use separate audio devices with independent clocks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InputOutputClockWarning {
    pub output_device_id: String,
    pub output_device_name: Option<String>,
    pub input_device_id: String,
    pub input_device_name: Option<String>,
    pub aggregate_device_hint: Option<String>,
}

/// Warn when both output and input device IDs are known and refer to different hardware endpoints.
pub fn assess_clock_drift_warning(
    output_device_id: Option<&str>,
    output_device_name: Option<&str>,
    input_device_id: Option<&str>,
    input_device_name: Option<&str>,
    is_macos: bool,
) -> Option<InputOutputClockWarning> {
    let out_id = output_device_id.filter(|id| !id.trim().is_empty())?;
    let in_id = input_device_id.filter(|id| !id.trim().is_empty())?;
    if out_id == in_id {
        return None;
    }

    Some(InputOutputClockWarning {
        output_device_id: out_id.to_string(),
        output_device_name: output_device_name.map(ToString::to_string),
        input_device_id: in_id.to_string(),
        input_device_name: input_device_name.map(ToString::to_string),
        aggregate_device_hint: is_macos.then(|| MACOS_AGGREGATE_DEVICE_HINT.to_string()),
    })
}

/// Platform-aware wrapper around [`assess_clock_drift_warning`].
pub fn assess_clock_drift_warning_for_platform(
    output_device_id: Option<&str>,
    output_device_name: Option<&str>,
    input_device_id: Option<&str>,
    input_device_name: Option<&str>,
) -> Option<InputOutputClockWarning> {
    assess_clock_drift_warning(
        output_device_id,
        output_device_name,
        input_device_id,
        input_device_name,
        cfg!(target_os = "macos"),
    )
}

const STANDARD_SAMPLE_RATES: [u32; 6] = [44_100, 48_000, 88_200, 96_000, 176_400, 192_000];

/// Select the output sample rate to request from the device: returns
/// `requested` only when it is non-zero and present in `supported_rates`,
/// otherwise `None` (keep the device's default rate).
#[cfg(any(not(windows), test))]
pub(crate) fn select_supported_sample_rate(
    requested: Option<u32>,
    supported_rates: &[u32],
) -> Option<u32> {
    let rate = requested.filter(|&rate| rate > 0)?;
    supported_rates.contains(&rate).then_some(rate)
}

pub(crate) fn collect_supported_sample_rates(
    ranges: &[(u32, u32)],
    default_rate: Option<u32>,
) -> Vec<u32> {
    let mut rates = Vec::new();
    for &rate in &STANDARD_SAMPLE_RATES {
        if ranges.iter().any(|&(min, max)| min <= rate && rate <= max) {
            rates.push(rate);
        }
    }
    if let Some(rate) = default_rate.filter(|&rate| rate > 0) {
        rates.push(rate);
    }
    rates.sort_unstable();
    rates.dedup();
    rates
}

pub(crate) fn sort_device_descriptors(devices: &mut [AudioDeviceDescriptor]) {
    devices.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.id.cmp(&b.id))
    });
}
