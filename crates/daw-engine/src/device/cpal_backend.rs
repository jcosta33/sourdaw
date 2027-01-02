//! The cpal implementation of the device seam — the default backend for
//! macOS and Linux — preserves the engine's device choice, period negotiation,
//! error strings and f32-only format stance.

use super::InputOpenRefusal;
#[cfg(not(windows))]
use super::{
    collect_supported_sample_rates, sort_device_descriptors, AudioDeviceDescriptor,
    BufferSizeRange, CaptureFn, DeviceOpenRequest, InputBackend, InputOpenRequest, NegotiatedInput,
    NegotiatedOutput, OpenInput, OpenOutput, OutputBackend, OutputDeviceError, OutputOpenByIdError,
    OutputTiming, RenderFn, StreamErrorFn,
};
#[cfg(not(windows))]
use crate::audio_thread::effective_buffer_size;
use crate::capture_clock::{CaptureClockQuality, PresentationTime};
#[cfg(not(windows))]
use crate::engine_events::StreamErrorKind;
#[cfg(not(windows))]
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::time::{Duration, Instant};

#[cfg(not(windows))]
pub(crate) struct CpalOutputBackend;

/// Why cpal could not open or start the default output device.
#[cfg(not(windows))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CpalOutputError {
    /// The host reports no default output device.
    NoDefaultDevice,
    /// The device would not report its default output configuration.
    DefaultConfig(cpal::Error),
    /// The device refused to build the output stream.
    BuildStream(cpal::Error),
    /// The device's default sample format is not f32.
    UnsupportedSampleFormat,
    /// The built stream refused to play.
    Play(cpal::Error),
}

#[cfg(not(windows))]
impl core::fmt::Display for CpalOutputError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::NoDefaultDevice => f.write_str("No default audio output device found"),
            Self::DefaultConfig(error) => write!(f, "Failed to get default output config: {error}"),
            Self::BuildStream(error) => write!(f, "Failed to build output stream: {error}"),
            Self::UnsupportedSampleFormat => {
                f.write_str("Unsupported sample format (only F32 is supported by the engine)")
            }
            Self::Play(error) => write!(f, "Failed to play stream: {error}"),
        }
    }
}

#[cfg(not(windows))]
impl std::error::Error for CpalOutputError {}

#[cfg(not(windows))]
pub(crate) struct CpalOpenOutput {
    device: cpal::Device,
    config: cpal::SupportedStreamConfig,
    stream_config: cpal::StreamConfig,
    negotiated: NegotiatedOutput,
}

#[cfg(not(windows))]
fn cpal_device_id(device: &cpal::Device) -> Option<String> {
    device.id().ok().map(|id| id.to_string())
}

#[cfg(not(windows))]
fn cpal_device_name(device: &cpal::Device) -> String {
    device
        .description()
        .ok()
        .map(|description| description.name().to_string())
        .unwrap_or_else(|| device.to_string())
}

#[cfg(not(windows))]
fn cpal_buffer_size_range(supported: &cpal::SupportedBufferSize) -> Option<BufferSizeRange> {
    match *supported {
        cpal::SupportedBufferSize::Range { min, max } => {
            BufferSizeRange::new(min as usize, max as usize, 1)
        }
        cpal::SupportedBufferSize::Unknown => None,
    }
}

#[cfg(not(windows))]
fn enumerate_cpal_devices<S>(
    default_device: Option<cpal::Device>,
    devices: impl IntoIterator<Item = cpal::Device>,
    default_config_of: fn(&cpal::Device) -> Result<cpal::SupportedStreamConfig, cpal::Error>,
    supported_configs_of: fn(&cpal::Device) -> Result<S, cpal::Error>,
) -> Vec<AudioDeviceDescriptor>
where
    S: Iterator<Item = cpal::SupportedStreamConfigRange>,
{
    let default_id = default_device.and_then(|device| cpal_device_id(&device));
    let mut descriptors = Vec::new();
    for device in devices {
        let Some(id) = cpal_device_id(&device) else {
            continue;
        };
        let default_config = default_config_of(&device).ok();
        let f32_ranges: Vec<(u32, u32)> = supported_configs_of(&device)
            .ok()
            .into_iter()
            .flatten()
            .filter(|cfg| cfg.sample_format() == cpal::SampleFormat::F32)
            .map(|cfg| (cfg.min_sample_rate(), cfg.max_sample_rate()))
            .collect();
        descriptors.push(AudioDeviceDescriptor {
            is_default: default_id.as_deref() == Some(id.as_str()),
            id,
            name: cpal_device_name(&device),
            supported_buffer_size_range: default_config
                .as_ref()
                .and_then(|cfg| cpal_buffer_size_range(cfg.buffer_size())),
            supported_sample_rates: collect_supported_sample_rates(
                &f32_ranges,
                default_config.as_ref().map(|cfg| cfg.sample_rate()),
            ),
        });
    }
    sort_device_descriptors(&mut descriptors);
    descriptors
}

#[cfg(not(windows))]
fn open_cpal_output_device(
    device: cpal::Device,
    request: DeviceOpenRequest,
) -> Result<CpalOpenOutput, OutputDeviceError> {
    if request.exclusive {
        // Exclusive endpoint access is a WASAPI-only mode. This backend
        // opens the shared route and says so — a mode the platform does
        // not have must degrade observably, not silently.
        eprintln!("[Engine] Exclusive device access is a Windows-only mode; opening shared");
    }

    let default_config = device
        .default_output_config()
        .map_err(CpalOutputError::DefaultConfig)?;
    let (config, supported_sample_rates) = super::cpal_rate::select_cpal_output_config(
        &device,
        default_config,
        request.preferred_sample_rate,
    );

    let channels = config.channels() as usize;
    let sample_rate = config.sample_rate() as f32;
    let device_id = cpal_device_id(&device);
    let device_name = Some(cpal_device_name(&device));

    // Ask the device for a period the callback and the plugin bridge can
    // carry, but only where the device could otherwise exceed it, or not
    // at all on the fallback build.
    let mut stream_config: cpal::StreamConfig = config.into();
    stream_config.buffer_size = effective_buffer_size(
        config.buffer_size(),
        request.requested_buffer_frames,
        request.force_default_period,
    );
    let supported_buffer_size_range = cpal_buffer_size_range(config.buffer_size());
    let granted_buffer_frames = match stream_config.buffer_size {
        cpal::BufferSize::Fixed(frames) => Some(frames as usize),
        cpal::BufferSize::Default => None,
    };

    Ok(CpalOpenOutput {
        device,
        config,
        stream_config,
        negotiated: NegotiatedOutput {
            sample_rate,
            channels,
            granted_buffer_frames,
            supported_buffer_size_range,
            device_id,
            device_name,
            fallback_notice: None,
            supported_sample_rates,
        },
    })
}

#[cfg(not(windows))]
impl OutputBackend for CpalOutputBackend {
    type Open = CpalOpenOutput;

    fn open_default_output(
        request: DeviceOpenRequest,
    ) -> Result<CpalOpenOutput, OutputDeviceError> {
        let host = cpal::default_host();
        let device = host
            .default_output_device()
            .ok_or(CpalOutputError::NoDefaultDevice)?;
        open_cpal_output_device(device, request)
    }

    fn open_output_by_id(
        device_id: &str,
        request: DeviceOpenRequest,
    ) -> Result<CpalOpenOutput, OutputOpenByIdError> {
        let parsed = device_id
            .parse::<cpal::DeviceId>()
            .map_err(|_| OutputOpenByIdError::Missing)?;
        let host = cpal::default_host();
        let device = host
            .device_by_id(&parsed)
            .ok_or(OutputOpenByIdError::Missing)?;
        open_cpal_output_device(device, request).map_err(OutputOpenByIdError::Failed)
    }

    fn enumerate_outputs() -> Vec<AudioDeviceDescriptor> {
        let host = cpal::default_host();
        let Ok(devices) = host.output_devices() else {
            return Vec::new();
        };
        enumerate_cpal_devices(
            host.default_output_device(),
            devices,
            cpal::Device::default_output_config,
            cpal::Device::supported_output_configs,
        )
    }
}

/// How many frames separate this callback's invocation from the instant its
/// first sample reaches the device, per cpal's own `OutputStreamTimestamp`:
/// `playback` minus `callback`, converted back to frames at `sample_rate`.
///
/// cpal derives `playback` from a frame count by rounding to the nearest
/// nanosecond (`frames_to_duration`), so recovering that frame count has to
/// round rather than truncate — truncating would read one frame short on
/// exactly the readings cpal rounded up. `duration_since` saturates to zero
/// when `playback` is earlier than `callback`; that ordering is a backend
/// fault, not a negative latency, and reads as "no figure" like every other
/// unavailable reading on this seam. No allocation: this is arithmetic over
/// two `Copy` timestamps, called from the render callback itself.
pub(crate) fn output_path_frames(
    timestamp: &cpal::OutputStreamTimestamp,
    sample_rate: f32,
) -> usize {
    (timestamp
        .playback
        .duration_since(timestamp.callback)
        .as_secs_f64()
        * f64::from(sample_rate))
    .round() as usize
}

#[derive(Default)]
struct PresentationEpoch {
    serial: u64,
    previous_path_frames: Option<usize>,
    settled_path_frames: Option<usize>,
    previous_callback: Option<cpal::StreamInstant>,
    #[cfg(target_os = "macos")]
    previous_playback: Option<cpal::StreamInstant>,
    #[cfg(target_os = "macos")]
    waiting_for_route: bool,
}

impl PresentationEpoch {
    fn observe(
        &mut self,
        path_frames: usize,
        timestamp: &cpal::OutputStreamTimestamp,
    ) -> Option<u64> {
        self.serial = self.serial.max(1);
        let previous_callback = self.previous_callback.replace(timestamp.callback);
        let restarted = previous_callback.is_some_and(|previous| timestamp.callback < previous);
        let settled = self.previous_path_frames == Some(path_frames);

        #[cfg(target_os = "macos")]
        let recovered = {
            let previous_playback = self.previous_playback.replace(timestamp.playback);
            let callback_advanced =
                previous_callback.is_some_and(|previous| timestamp.callback > previous);
            // CPAL clamps playback after a route latency drop. A changing
            // render block size can hide the pin at the estimated block end.
            if callback_advanced && previous_playback == Some(timestamp.playback) {
                self.waiting_for_route = true;
            }
            if self.waiting_for_route && !restarted {
                let candidate = callback_advanced
                    && previous_playback.is_some_and(|previous| timestamp.playback > previous)
                    && timestamp.playback >= timestamp.callback;
                if !candidate || !settled {
                    self.previous_path_frames = candidate.then_some(path_frames);
                    return None;
                }
            }
            std::mem::take(&mut self.waiting_for_route)
        };
        #[cfg(not(target_os = "macos"))]
        let recovered = false;

        if restarted
            || recovered
            || (settled
                && self
                    .settled_path_frames
                    .is_some_and(|previous| previous != path_frames))
        {
            self.serial = self.serial.saturating_add(1);
        }
        if settled {
            self.settled_path_frames = Some(path_frames);
        }
        self.previous_path_frames = Some(path_frames);
        Some(self.serial)
    }
}

// CPAL's playback instant predicts delivery to the device; it is not a measured
// driver-error bound.
fn presentation_end(
    at: Instant,
    timestamp: &cpal::OutputStreamTimestamp,
    frames: usize,
    sample_rate: f32,
    stream_epoch: u64,
) -> Option<PresentationTime> {
    let delay = timestamp
        .playback
        .checked_duration_since(timestamp.callback)?;
    let duration = Duration::try_from_secs_f64(frames as f64 / f64::from(sample_rate)).ok()?;
    Some(PresentationTime {
        at: at.checked_add(delay)?.checked_add(duration)?,
        stream_epoch,
        quality: CaptureClockQuality::Estimated,
        // The backend predicts playback; there is no measured driver bound.
        uncertainty_seconds: None,
    })
}

#[cfg(not(windows))]
fn output_timing(
    epoch: &mut PresentationEpoch,
    at: Instant,
    timestamp: &cpal::OutputStreamTimestamp,
    frames: usize,
    sample_rate: f32,
) -> OutputTiming {
    let path_frames = output_path_frames(timestamp, sample_rate);
    let stream_epoch = epoch.observe(path_frames, timestamp);
    OutputTiming {
        output_path_frames: path_frames,
        presentation_end: stream_epoch
            .and_then(|serial| presentation_end(at, timestamp, frames, sample_rate, serial)),
    }
}

#[cfg(not(windows))]
impl OpenOutput for CpalOpenOutput {
    type Stream = cpal::Stream;

    fn negotiated(&self) -> NegotiatedOutput {
        self.negotiated.clone()
    }

    fn start(
        self,
        mut render: RenderFn,
        mut on_error: StreamErrorFn,
    ) -> Result<cpal::Stream, OutputDeviceError> {
        // The backend runs the error callback on the real-time thread — ALSA
        // reports from its xrun path and WASAPI from inside the output run
        // loop — so it does the one wait-free thing open to it and nothing
        // else: map the error onto a fixed `Copy` kind and hand it to the
        // seam's error sink (a push into a preallocated ring). No formatting,
        // no stderr lock, no allocation, no wait.
        let err_fn = move |err: cpal::Error| on_error(StreamErrorKind::from(&err));
        let channels = self.negotiated.channels;
        let sample_rate = self.negotiated.sample_rate;
        let mut presentation_epoch = PresentationEpoch::default();

        let stream = match self.config.sample_format() {
            cpal::SampleFormat::F32 => self
                .device
                .build_output_stream(
                    self.stream_config,
                    move |data: &mut [f32], info: &cpal::OutputCallbackInfo| {
                        let timing = output_timing(
                            &mut presentation_epoch,
                            Instant::now(),
                            &info.timestamp(),
                            data.len() / channels.max(1),
                            sample_rate,
                        );
                        render(data, channels, timing)
                    },
                    err_fn,
                    None,
                )
                .map_err(CpalOutputError::BuildStream)?,
            _ => return Err(CpalOutputError::UnsupportedSampleFormat),
        };

        stream.play().map_err(CpalOutputError::Play)?;

        Ok(stream)
    }
}

#[cfg(not(windows))]
pub(crate) struct CpalInputBackend;

#[cfg(not(windows))]
pub(crate) struct CpalOpenInput {
    device: cpal::Device,
    stream_config: cpal::StreamConfig,
    negotiated: NegotiatedInput,
}

/// The buffer size the engine asks an input device for: never a fixed one.
///
/// A `Fixed` request is not a per-stream preference. On CoreAudio it writes
/// `kAudioDevicePropertyBufferFrameSize`, which is device-global — the same
/// value the user set in Audio MIDI Setup, shared with every other client of
/// that device. The output path pays that price deliberately, to keep a
/// device's period within the bridge's reach for hosted plugins. Capture has
/// no equivalent need: the ring is a sample FIFO that absorbs whatever block
/// size arrives. So asking would buy nothing and cost a shared, user-facing
/// setting — and on an interface that is both the default input and the
/// default output, it would rewrite the period underneath the already-running
/// output stream, including one that had itself fallen back to `Default`.
const fn capture_buffer_size() -> cpal::BufferSize {
    cpal::BufferSize::Default
}

/// Frames the device is expected to deliver per capture callback, at most.
///
/// The engine sends no period (see `capture_buffer_size`), so the device runs
/// its own and cpal reports none back. The only bound available is the one the
/// device advertises, and it is the figure the capture ring is sized from.
///
/// A device advertising no range is refused rather than guessed at. There is
/// no engine-side constant standing in for a period a device never named: the
/// callback limit is the size of the render scratch, not a promise any device
/// makes, and cpal's ALSA host reports `Unknown` for exactly the devices that
/// break that guess — a period range whose effective maximum falls below its
/// minimum, which is how a device pinned above the limit presents. A ring
/// sized from the guess would then refuse most of every block it was given.
fn expected_period_frames(
    supported: &cpal::SupportedBufferSize,
) -> Result<usize, InputOpenRefusal> {
    match *supported {
        cpal::SupportedBufferSize::Range { max, .. } => Ok(max as usize),
        cpal::SupportedBufferSize::Unknown => Err(InputOpenRefusal::UnsupportedConfiguration),
    }
}

#[cfg(not(windows))]
fn open_cpal_input_device(
    device: cpal::Device,
    engine_sample_rate: f32,
) -> Result<CpalOpenInput, InputOpenRefusal> {
    let config = super::cpal_rate::select_cpal_input_config(&device, engine_sample_rate)?;

    // We strictly use f32 streams, on the capture side for the same
    // reason as on the render side: a format ladder here would be a
    // conversion the engine has decided not to make. Checked at open
    // rather than at `start`: this is a refusal `open_default_input`
    // can still name normally, and it leaves `start`'s own refusals as
    // exactly the ones a stream build can produce.
    if config.sample_format() != cpal::SampleFormat::F32 {
        return Err(InputOpenRefusal::UnsupportedConfiguration);
    }

    let device_id = cpal_device_id(&device);
    let device_name = Some(cpal_device_name(&device));

    // Capture takes the device's own period rather than negotiating one:
    // see `capture_buffer_size`. There is no retry lever on this path
    // because there is nothing to retry — the engine sends no period, so
    // no period can be the reason a build fails.
    let mut stream_config: cpal::StreamConfig = config.into();
    stream_config.buffer_size = capture_buffer_size();

    Ok(CpalOpenInput {
        device,
        stream_config,
        negotiated: NegotiatedInput {
            sample_rate: config.sample_rate() as f32,
            channels: config.channels() as usize,
            period_frames: expected_period_frames(config.buffer_size())?,
            device_id,
            device_name,
        },
    })
}

#[cfg(not(windows))]
impl InputBackend for CpalInputBackend {
    type Open = CpalOpenInput;

    fn open_default_input(request: InputOpenRequest) -> Result<CpalOpenInput, InputOpenRefusal> {
        let host = cpal::default_host();
        let device = host
            .default_input_device()
            .ok_or(InputOpenRefusal::NoDefaultInputDevice)?;
        open_cpal_input_device(device, request.engine_sample_rate)
    }

    fn open_input_by_id(
        device_id: &str,
        request: InputOpenRequest,
    ) -> Result<CpalOpenInput, InputOpenRefusal> {
        let parsed = device_id
            .parse::<cpal::DeviceId>()
            .map_err(|_| InputOpenRefusal::RequestedDeviceNotFound)?;
        let host = cpal::default_host();
        let device = host
            .device_by_id(&parsed)
            .ok_or(InputOpenRefusal::RequestedDeviceNotFound)?;
        open_cpal_input_device(device, request.engine_sample_rate)
    }

    fn enumerate_inputs() -> Vec<AudioDeviceDescriptor> {
        let host = cpal::default_host();
        let Ok(devices) = host.input_devices() else {
            return Vec::new();
        };
        enumerate_cpal_devices(
            host.default_input_device(),
            devices,
            cpal::Device::default_input_config,
            cpal::Device::supported_input_configs,
        )
    }
}

#[cfg(not(windows))]
impl OpenInput for CpalOpenInput {
    type Stream = cpal::Stream;

    fn negotiated(&self) -> NegotiatedInput {
        self.negotiated.clone()
    }

    fn start(
        self,
        mut capture: CaptureFn,
        mut on_error: StreamErrorFn,
    ) -> Result<cpal::Stream, InputOpenRefusal> {
        // The two refusals left here are both stream-build failures cpal can
        // only report once it tries to build or run the stream. Wait-free,
        // like the output stream's: map the error onto a fixed `Copy` kind and
        // hand it to the seam's error sink. No formatting, no stderr lock, no
        // allocation.
        let err_fn = move |error: cpal::Error| on_error(StreamErrorKind::from(&error));
        let channels = self.negotiated.channels;

        let stream = self
            .device
            .build_input_stream(
                self.stream_config,
                // CPAL does not provide a qualified source-to-engine mapping.
                move |data: &[f32], _: &cpal::InputCallbackInfo| capture(data, channels, None),
                err_fn,
                None,
            )
            .map_err(|error| InputOpenRefusal::Backend(StreamErrorKind::from(&error)))?;

        stream
            .play()
            .map_err(|error| InputOpenRefusal::Backend(StreamErrorKind::from(&error)))?;

        Ok(stream)
    }
}

#[cfg(test)]
mod tests {
    use super::{capture_buffer_size, expected_period_frames, output_path_frames};
    use crate::audio_thread::negotiated_buffer_size;
    use crate::device::InputOpenRefusal;
    use cpal::{OutputStreamTimestamp, StreamInstant};

    /// The output-open messages, pinned exactly: they reach the renderer as
    /// the engine-start failure text, wrapped cause included.
    #[cfg(not(windows))]
    #[test]
    fn cpal_output_errors_print_their_messages() {
        use super::CpalOutputError;
        let cause = || cpal::Error::with_message(cpal::ErrorKind::DeviceBusy, "device busy");
        let cases = [
            (
                CpalOutputError::NoDefaultDevice,
                "No default audio output device found",
            ),
            (
                CpalOutputError::DefaultConfig(cause()),
                "Failed to get default output config: device busy",
            ),
            (
                CpalOutputError::BuildStream(cause()),
                "Failed to build output stream: device busy",
            ),
            (
                CpalOutputError::UnsupportedSampleFormat,
                "Unsupported sample format (only F32 is supported by the engine)",
            ),
            (
                CpalOutputError::Play(cause()),
                "Failed to play stream: device busy",
            ),
        ];
        for (error, message) in cases {
            assert_eq!(error.to_string(), message);
        }
    }

    /// `output_path_frames` has to invert `frames_to_duration`'s own
    /// nanosecond rounding exactly: 553 frames at 48 000 Hz round-trips
    /// through cpal as 11 520 833 ns, and reading that back must land on 553
    /// again, not 552.
    ///
    /// Mutation: change the final `.round()` to a truncating cast — this
    /// goes red (552, not 553) on exactly this reading.
    #[test]
    fn the_output_path_reading_inverts_cpal_rounding_exactly() {
        let timestamp = OutputStreamTimestamp {
            callback: StreamInstant::from_nanos(0),
            playback: StreamInstant::from_nanos(11_520_833),
        };

        assert_eq!(output_path_frames(&timestamp, 48_000.0), 553);
    }

    #[test]
    fn capture_clock_cpal_changes_epoch_only_on_a_settled_route_or_clock_restart() {
        use super::PresentationEpoch;
        let mut epoch = PresentationEpoch::default();
        let timestamp = |n| OutputStreamTimestamp {
            callback: StreamInstant::from_nanos(n),
            playback: StreamInstant::from_nanos(n + 1),
        };
        assert_eq!(epoch.observe(480, &timestamp(1)), Some(1));
        assert_eq!(epoch.observe(480, &timestamp(2)), Some(1));
        assert_eq!(epoch.observe(512, &timestamp(3)), Some(1));
        assert_eq!(epoch.observe(512, &timestamp(4)), Some(2));
        assert_eq!(epoch.observe(512, &timestamp(5)), Some(2));
        assert_eq!(epoch.observe(512, &timestamp(1)), Some(3));
        assert_eq!(
            PresentationEpoch::default().observe(512, &timestamp(1)),
            Some(1)
        );
    }

    #[test]
    fn capture_clock_cpal_dates_the_whole_callback_exclusive_end() {
        let at = std::time::Instant::now();
        let timestamp = OutputStreamTimestamp {
            callback: StreamInstant::from_nanos(1_000_000_000),
            playback: StreamInstant::from_nanos(1_010_000_000),
        };
        let end = super::presentation_end(at, &timestamp, 4608, 48_000.0, 3).unwrap();
        assert_eq!(
            end.at.duration_since(at),
            std::time::Duration::from_millis(106)
        );
        assert_eq!(end.stream_epoch, 3);
        assert_eq!(end.quality, crate::CaptureClockQuality::Estimated);
        assert_eq!(end.uncertainty_seconds, None);
        let invalid = OutputStreamTimestamp {
            callback: timestamp.playback,
            playback: timestamp.callback,
        };
        assert!(super::presentation_end(at, &invalid, 4608, 48_000.0, 3).is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn capture_clock_cpal_withholds_clamped_macos_playback_until_the_new_route_settles() {
        use super::{output_timing, PresentationEpoch};
        use std::time::{Duration, Instant};

        // The mixed case grows the first pinned block, so its calculated
        // exclusive end advances even though CPAL's playback instant does not.
        for (periods, jitter_ns) in [([512, 512], 0), ([512, 128], 15_000)] {
            let at = Instant::now();
            let mut epoch = PresentationEpoch::default();
            let mut last_playback = 0;
            let mut callback_ns = 0;
            let mut observe = |latency_ns, frames, interval_ns| {
                callback_ns += interval_ns;
                let playback_ns = last_playback.max(callback_ns + latency_ns);
                last_playback = playback_ns;
                output_timing(
                    &mut epoch,
                    at + Duration::from_nanos(callback_ns),
                    &OutputStreamTimestamp {
                        callback: StreamInstant::from_nanos(callback_ns),
                        playback: StreamInstant::from_nanos(playback_ns),
                    },
                    frames,
                    48_000.0,
                )
            };
            let period_ns = |frames: usize| (frames as f64 * 1e9 / 48_000.0).round() as u64;
            let first = observe(120_000_000, periods[0], period_ns(periods[0]));
            let before = observe(120_000_000, periods[1], period_ns(periods[0]));
            assert_eq!(before.output_path_frames, 5760);
            let first_date = first.presentation_end.unwrap();
            let before_date = before.presentation_end.unwrap();
            assert!(before_date.at > first_date.at);
            assert_eq!(before_date.stream_epoch, first_date.stream_epoch);

            let mut elapsed_ns = 0;
            let mut pinned = 0;
            for pair in [periods, [periods[1], periods[0]]].into_iter().cycle() {
                let interval_ns = period_ns(pair[1]) + jitter_ns;
                elapsed_ns += interval_ns;
                let timing = observe(10_000_000, pair[0], interval_ns);
                if elapsed_ns > 110_000_000 {
                    assert_eq!(timing.output_path_frames, 480);
                    assert!(
                        timing.presentation_end.is_none(),
                        "first advancing reading is unsettled"
                    );
                    break;
                }
                pinned += 1;
                assert_eq!(
                    timing.output_path_frames,
                    ((120_000_000 - elapsed_ns) as f64 * 48_000.0 / 1e9).round() as usize
                );
                assert!(
                    timing.presentation_end.is_none(),
                    "clamped callback {pinned}"
                );
            }
            assert!(pinned >= 10);
            let settled = observe(10_000_000, periods[1], period_ns(periods[0]));
            let settled_date = settled.presentation_end.unwrap();
            assert!(settled_date.at > before_date.at);
            assert_ne!(settled_date.stream_epoch, before_date.stream_epoch);
            let later = observe(10_000_000, periods[1], period_ns(periods[1]));
            assert_eq!(
                later.presentation_end.unwrap().stream_epoch,
                settled_date.stream_epoch
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn capture_clock_cpal_reopens_an_epoch_when_the_pre_reroute_path_returns() {
        use super::{output_timing, PresentationEpoch};
        use std::time::{Duration, Instant};

        let at = Instant::now();
        let mut epoch = PresentationEpoch::default();
        let mut observe = |callback_ms: u64, playback_ms: u64| {
            output_timing(
                &mut epoch,
                at + Duration::from_millis(callback_ms),
                &OutputStreamTimestamp {
                    callback: StreamInstant::from_nanos(callback_ms * 1_000_000),
                    playback: StreamInstant::from_nanos(playback_ms * 1_000_000),
                },
                128,
                48_000.0,
            )
        };
        observe(100, 105);
        let before = observe(103, 108).presentation_end.unwrap();
        assert!(observe(106, 108).presentation_end.is_none());
        assert!(observe(109, 114).presentation_end.is_none());
        // An invalid date breaks the pair, even though the old path returned.
        let invalid = observe(116, 115);
        assert_eq!(invalid.output_path_frames, 0);
        assert!(invalid.presentation_end.is_none());
        assert!(observe(119, 124).presentation_end.is_none());
        let settled = observe(122, 127).presentation_end.unwrap();
        assert_ne!(settled.stream_epoch, before.stream_epoch);
        assert_eq!(
            observe(125, 130).presentation_end.unwrap().stream_epoch,
            settled.stream_epoch
        );
    }

    /// A playback instant the backend reports earlier than its own callback
    /// instant is a backend fault, not a negative latency, and reads as this
    /// seam's "no figure" — zero — like every other unavailable reading.
    #[test]
    fn a_playback_instant_before_the_callback_reads_as_no_figure() {
        let timestamp = OutputStreamTimestamp {
            callback: StreamInstant::from_nanos(1_000_000),
            playback: StreamInstant::from_nanos(0),
        };

        assert_eq!(output_path_frames(&timestamp, 48_000.0), 0);
    }

    #[test]
    fn a_device_left_on_its_own_period_is_sized_from_the_range_it_advertises() {
        // The engine sends the device nothing, so it runs its own period and
        // the advertised maximum is what bounds a capture block. Sizing the
        // ring from a period the engine merely prefers would be wrong from
        // the first block the device delivered.
        let range = cpal::SupportedBufferSize::Range { min: 64, max: 2048 };
        assert_eq!(expected_period_frames(&range), Ok(2048));
    }

    #[test]
    fn a_device_that_advertises_no_period_range_refuses_to_open() {
        // cpal reports `Unknown` where a host cannot bound the period at all
        // — an ALSA device whose effective maximum falls below its minimum,
        // which is how one pinned above the engine's callback limit presents.
        // Substituting a constant here would size the ring below the blocks
        // that device actually delivers, so it is refused instead.
        assert_eq!(
            expected_period_frames(&cpal::SupportedBufferSize::Unknown),
            Err(InputOpenRefusal::UnsupportedConfiguration)
        );
    }

    #[test]
    fn the_engine_never_asks_an_input_device_to_change_its_period() {
        // A range the output side does negotiate a fixed period out of: its
        // maximum is above the callback limit and its minimum below it.
        let range = cpal::SupportedBufferSize::Range { min: 64, max: 8192 };
        assert!(matches!(
            negotiated_buffer_size(&range),
            cpal::BufferSize::Fixed(_)
        ));

        // Capture leaves that same device alone. A fixed request writes a
        // device-global period on CoreAudio, and on an interface serving as
        // both default input and default output that would rewrite the period
        // under the running output stream.
        assert!(matches!(capture_buffer_size(), cpal::BufferSize::Default));
        assert_eq!(
            expected_period_frames(&range),
            Ok(8192),
            "the reported period must be one the untouched device can deliver"
        );
    }
}
