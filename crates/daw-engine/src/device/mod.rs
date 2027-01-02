//! The device seam: one narrow contract between the engine's render
//! callback and whatever platform API carries it to a device.
//!
//! cpal remains the host abstraction wherever it suffices — macOS and
//! Linux route through the cpal backend unchanged. Windows routes around
//! cpal's WASAPI host because that host can negotiate neither
//! IAudioClient3 small engine periods nor an Exclusive-mode claim, the
//! two modes the Windows device layer commits to. The seam is extended
//! rather than a second device abstraction grown beside it: every backend
//! answers the same five obligations — open the default output, negotiate
//! period and format, start the stream around the engine's render
//! callback, stop on drop, and report device invalidation through the
//! engine's stream-error vocabulary.
//!
//! The seam has an input half in the same shape, and a backend answers
//! five obligations there too — open the default input, report the rate
//! and channel count the device will run plus an upper bound on the
//! frames one capture block can carry, so a capture ring can be sized
//! from facts rather than hopes, start the stream around the engine's
//! capture callback, stop on drop, and report invalidation through that
//! same vocabulary. Two things differ, and both are deliberate. Capture
//! negotiates no period: it takes the device's own, because asking for
//! one rewrites a setting shared with every other client of that device
//! — which is why the reported period is a ceiling the device
//! advertises rather than a figure the engine chose. And capture may
//! refuse to open at all — a platform without a capture path, a machine
//! with no input device, a device whose period the backend cannot
//! bound, or a device running a rate the engine is not — which is why
//! its refusals are named ([`InputOpenRefusal`]) rather than assumed
//! away: an engine with no capture side still runs.

// The cpal backend is what every non-Windows build runs; Windows builds
// compile it only under test so the shared negotiation tests keep running
// everywhere without shipping a dead second backend.
#[cfg(any(not(windows), test))]
pub(crate) mod cpal_backend;
#[cfg(not(windows))]
mod cpal_rate;
mod selection;
#[cfg(any(windows, test))]
pub(crate) mod wasapi;

pub use selection::*;

use crate::capture_clock::PresentationTime;
use crate::engine_events::StreamErrorKind;

/// One callback's timing, never a separately polled latency slot.
#[derive(Clone, Copy, Default)]
pub(crate) struct OutputTiming {
    pub output_path_frames: usize,
    pub presentation_end: Option<PresentationTime>,
}

/// Inclusive buffer-size range and step advertised by an audio device.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BufferSizeRange {
    pub min_frames: usize,
    pub max_frames: usize,
    pub step_frames: usize,
}

impl BufferSizeRange {
    pub const fn new(min_frames: usize, max_frames: usize, step_frames: usize) -> Option<Self> {
        if min_frames == 0 || max_frames == 0 || min_frames > max_frames {
            return None;
        }
        let step_frames = if step_frames == 0 { 1 } else { step_frames };
        Some(Self {
            min_frames,
            max_frames,
            step_frames,
        })
    }

    pub const fn clamp_request(
        &self,
        requested_frames: usize,
        ceiling_frames: usize,
    ) -> Option<usize> {
        if requested_frames == 0 || ceiling_frames == 0 {
            return None;
        }
        let step = if self.step_frames == 0 {
            1
        } else {
            self.step_frames
        };
        let effective_max = if self.max_frames < ceiling_frames {
            self.max_frames
        } else {
            ceiling_frames
        };
        let Some(aligned_min) = self.min_frames.div_ceil(step).checked_mul(step) else {
            return None;
        };
        if aligned_min > effective_max {
            return None;
        }
        let capped = if requested_frames < effective_max {
            requested_frames
        } else {
            effective_max
        };
        let snapped_down = effective_max - (effective_max % step);
        let Some(aligned) = capped.div_ceil(step).checked_mul(step) else {
            return Some(if snapped_down >= aligned_min {
                snapped_down
            } else {
                effective_max
            });
        };
        let floored = if aligned > aligned_min {
            aligned
        } else {
            aligned_min
        };
        if floored <= effective_max {
            Some(floored)
        } else if snapped_down >= aligned_min {
            Some(snapped_down)
        } else {
            Some(effective_max)
        }
    }
}

/// What the caller asks of the platform when opening the default output.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct DeviceOpenRequest {
    /// Skip period negotiation and take the device or engine default —
    /// the retry lever `EngineHandle::new` pulls when a negotiated
    /// period may have been the sole reason a build failed.
    pub force_default_period: bool,
    /// Optional user-preferred period in frames; `None` keeps the backend's
    /// default negotiation policy.
    pub requested_buffer_frames: Option<usize>,
    /// Claim the endpoint exclusively (WASAPI Exclusive). An explicit
    /// user opt-in, never a default: a refused claim degrades observably
    /// to the shared path, and a backend without an exclusive mode opens
    /// shared and says so rather than failing.
    pub exclusive: bool,
    /// Optional user-selected output endpoint by stable device ID.
    pub requested_output_device: Option<RequestedAudioDevice>,
    /// Optional user-preferred output sample rate in Hz; `None` keeps the
    /// device's default sample rate.
    pub preferred_sample_rate: Option<u32>,
}

/// What the open negotiated: the facts the engine must build its scheduler
/// and render callback around before any audio flows.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct NegotiatedOutput {
    pub sample_rate: f32,
    pub channels: usize,
    pub granted_buffer_frames: Option<usize>,
    pub supported_buffer_size_range: Option<BufferSizeRange>,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub fallback_notice: Option<OutputDeviceFallbackNotice>,
    pub supported_sample_rates: Vec<u32>,
}

/// Why opening a specific output endpoint by ID failed.
pub(crate) enum OutputOpenByIdError {
    Missing,
    Failed(OutputDeviceError),
}

/// The engine's render callback: fill `data` — interleaved f32, whose
/// length is a whole number of frames — for a device currently running
/// `channels` channels. The channel count travels per call because a
/// device-invalidation recovery may resume the same callback on an
/// endpoint with a different layout. `OutputTiming::output_path_frames` is the frames
/// between this callback's invocation and the instant its first sample
/// reaches the device, as the backend reports it for *this* callback — on
/// cpal, the playback timestamp minus the callback timestamp — or zero when
/// the backend has no figure. Runs on the audio thread: it must not
/// allocate, lock, or block, and neither may the backend code around its
/// invocation. `presentation_end` dates this buffer's exclusive end with the
/// platform's prediction (or is absent); it must travel with that buffer.
pub(crate) type RenderFn = Box<dyn FnMut(&mut [f32], usize, OutputTiming) + Send + 'static>;

/// Mid-stream error notification — device invalidation included. Backends
/// map their native error codes onto [`StreamErrorKind`] before calling
/// this; it may be invoked from real-time context, so implementations
/// must be wait-free (the engine's is a push into a bounded SPSC ring).
pub(crate) type StreamErrorFn = Box<dyn FnMut(StreamErrorKind) + Send + 'static>;

/// A platform's way of opening the default output device.
pub(crate) trait OutputBackend {
    type Open: OpenOutput;

    /// Open the default output and negotiate period and format. No audio
    /// flows yet: the caller reads [`OpenOutput::negotiated`], builds its
    /// scheduler and callback on those facts, then starts the stream.
    fn open_default_output(request: DeviceOpenRequest) -> Result<Self::Open, OutputDeviceError>;

    /// Open a specific output device by stable ID.
    fn open_output_by_id(
        _device_id: &str,
        _request: DeviceOpenRequest,
    ) -> Result<Self::Open, OutputOpenByIdError> {
        Err(OutputOpenByIdError::Missing)
    }

    /// Enumerate available output endpoints on the host.
    fn enumerate_outputs() -> Vec<AudioDeviceDescriptor> {
        Vec::new()
    }
}

/// An opened, negotiated, not-yet-running output stream.
pub(crate) trait OpenOutput {
    /// The running stream. Stopping is dropping — every backend releases
    /// the device when this value goes away, which is what lets the
    /// audio owner thread's teardown stay a single `drop`.
    type Stream;

    fn negotiated(&self) -> NegotiatedOutput;

    /// Start the stream: `render` fills every device buffer from here on,
    /// and `on_error` receives every mid-stream error the backend sees.
    fn start(
        self,
        render: RenderFn,
        on_error: StreamErrorFn,
    ) -> Result<Self::Stream, OutputDeviceError>;
}

/// What the caller asks of the platform when opening the default input.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct InputOpenRequest {
    /// The rate the output stream already opened at. Capture is refused on
    /// any other rate — see [`InputOpenRefusal::SampleRateMismatch`].
    pub engine_sample_rate: f32,
    /// Optional user-selected input endpoint by stable device ID.
    pub requested_input_device: Option<RequestedAudioDevice>,
}

/// What an input open negotiated: the three facts the capture ring is built
/// from before any audio arrives.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct NegotiatedInput {
    pub sample_rate: f32,
    pub channels: usize,
    /// The most frames one capture callback can carry: the maximum the
    /// device advertises, never a period the engine would have preferred. A
    /// device that advertises no bound is refused rather than assigned one,
    /// so this is a ceiling a ring can be sized against — see
    /// [`CaptureFn`].
    pub period_frames: usize,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
}

/// Why an input open refused.
///
/// Named variants rather than a message string, because every one of these
/// is a condition the layer above reacts to differently, and because the
/// refusal has to reach the engine's fixed stream-error vocabulary without
/// anything parsing prose to get there. Public for the same reason: "there
/// is no capture" is only actionable for a host that can say why.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum InputOpenRefusal {
    /// The backend cannot prove a common clock and engine correlation.
    UnqualifiedClock,
    /// This build's device backend has no capture path at all.
    CaptureUnsupportedOnPlatform,
    /// The machine exposes no default input device.
    NoDefaultInputDevice,
    /// The requested input device ID is not present on the host.
    RequestedDeviceNotFound,
    /// The device does not run at the rate the output stream opened at. The
    /// engine never resamples capture, so this is a refusal rather than a
    /// conversion.
    SampleRateMismatch { device_hz: u32, engine_hz: u32 },
    /// The device offers no f32 stream, or reports a layout the engine
    /// cannot shape a ring around.
    UnsupportedConfiguration,
    /// The backend refused, in its own vocabulary.
    Backend(StreamErrorKind),
}

impl InputOpenRefusal {
    /// The refusal in the engine's stream-error vocabulary, so a capture that
    /// never opened is reported on the route every other device failure
    /// already travels rather than through a second mechanism.
    pub fn stream_error_kind(self) -> StreamErrorKind {
        match self {
            Self::NoDefaultInputDevice | Self::RequestedDeviceNotFound => {
                StreamErrorKind::DeviceNotAvailable
            }
            Self::SampleRateMismatch { .. } | Self::UnsupportedConfiguration => {
                StreamErrorKind::StreamInvalidated
            }
            Self::CaptureUnsupportedOnPlatform | Self::UnqualifiedClock => {
                StreamErrorKind::BackendSpecific
            }
            Self::Backend(kind) => kind,
        }
    }
}

/// Accept a device's shape for the engine, or name what makes it unusable.
///
/// Capture admission applies this check before it sizes the ring or starts
/// a stream, regardless of how the backend obtained the device shape.
pub(crate) fn accept_input(
    device: NegotiatedInput,
    request: InputOpenRequest,
) -> Result<NegotiatedInput, InputOpenRefusal> {
    if device.sample_rate != request.engine_sample_rate {
        return Err(InputOpenRefusal::SampleRateMismatch {
            device_hz: device.sample_rate as u32,
            engine_hz: request.engine_sample_rate as u32,
        });
    }

    if device.channels == 0 || device.period_frames == 0 {
        return Err(InputOpenRefusal::UnsupportedConfiguration);
    }

    Ok(device)
}

/// A source sample coordinate on the backend's declared continuous sample clock.
/// Domain frames are sample-clock coordinates, not callback arrival times.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct InputClockObservation {
    pub domain_id: u64,
    pub domain_frame: u64,
    pub source_frame: u64,
    pub stream_epoch: u64,
    pub valid: bool,
}

/// An engine sample coordinate observed against a common clock domain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct EngineClockObservation {
    pub domain_id: u64,
    pub domain_frame: u64,
    pub engine_frame: u64,
    pub engine_epoch: u64,
    pub valid: bool,
}

/// Source identity and first source frame for one callback block.
/// None on the callback means the backend has no qualified date. An invalid
/// stamp must not be used even if its identity matches the opened stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SourceBlock {
    pub domain_id: u64,
    pub engine_epoch: u64,
    pub stream_epoch: u64,
    pub first_frame: u64,
    pub valid: bool,
}

/// The engine's capture callback: take `data` — interleaved f32 carrying a
/// whole number of frames of a device currently running `channels` channels.
/// The channel count travels per call for the reason it does on
/// [`RenderFn`]. Runs on the capture thread: it must not allocate, lock, or
/// block, and neither may the backend code around its invocation.
///
/// A block carries at most [`NegotiatedInput::period_frames`] frames. That
/// is the contract a capture ring is sized against, so a backend owes a
/// figure the device can actually deliver rather than one the engine would
/// have preferred. A block above it is not corruption — the ring refuses
/// what it cannot hold and counts the refusal — but it is lost audio, which
/// makes the bound worth stating rather than discovering.
pub(crate) type CaptureFn = Box<dyn FnMut(&[f32], usize, Option<SourceBlock>) + Send + 'static>;

/// A platform's way of opening the default input device.
pub(crate) trait InputBackend {
    type Open: OpenInput;

    /// Open the default input and negotiate format. No audio flows yet: the
    /// caller validates [`OpenInput::negotiated`] before sizing its capture
    /// ring and starting the stream.
    fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal>;

    /// Open a specific input device by stable ID.
    fn open_input_by_id(
        _device_id: &str,
        _request: InputOpenRequest,
    ) -> Result<Self::Open, InputOpenRefusal> {
        Err(InputOpenRefusal::RequestedDeviceNotFound)
    }

    /// Enumerate available input endpoints on the host.
    fn enumerate_inputs() -> Vec<AudioDeviceDescriptor> {
        Vec::new()
    }

    /// Refuse before device work unless this backend can qualify project input.
    fn open_project_input(
        _request: InputOpenRequest,
        _endpoint: &str,
        _engine_epoch: u64,
    ) -> Result<Self::Open, InputOpenRefusal> {
        Err(InputOpenRefusal::UnqualifiedClock)
    }
}

/// An opened, negotiated, not-yet-running input stream.
pub(crate) trait OpenInput {
    /// The running stream. Stopping is dropping, as on the output side.
    type Stream;

    fn negotiated(&self) -> NegotiatedInput;

    /// Evidence supplied by the backend for this particular opened stream.
    fn qualification(&self) -> Option<InputClockObservation> {
        None
    }

    /// Start the stream: `capture` receives every device buffer from here on,
    /// and `on_error` every mid-stream error the backend sees.
    fn start(
        self,
        capture: CaptureFn,
        on_error: StreamErrorFn,
    ) -> Result<Self::Stream, InputOpenRefusal>;
}

/// An input admitted against the engine format before any stream starts.
pub(crate) struct PreparedInput<O: OpenInput> {
    open: O,
    negotiated: NegotiatedInput,
}

impl<O: OpenInput> PreparedInput<O> {
    pub(crate) fn new(open: O, request: InputOpenRequest) -> Result<Self, InputOpenRefusal> {
        let negotiated = accept_input(open.negotiated(), request)?;
        Ok(Self { open, negotiated })
    }
    pub(crate) fn negotiated(&self) -> NegotiatedInput {
        self.negotiated.clone()
    }
    pub(crate) fn qualification(&self) -> Option<InputClockObservation> {
        self.open.qualification()
    }
    pub(crate) fn start(
        self,
        capture: CaptureFn,
        on_error: StreamErrorFn,
    ) -> Result<O::Stream, InputOpenRefusal> {
        self.open.start(capture, on_error)
    }
}

/// The backend this build routes device opens through: Windows compiles
/// the IAudioClient3/WASAPI backend, everything else keeps cpal.
#[cfg(windows)]
pub(crate) type PlatformOutputBackend = wasapi::backend::WasapiOutputBackend;
#[cfg(not(windows))]
pub(crate) type PlatformOutputBackend = cpal_backend::CpalOutputBackend;

/// Why the platform backend could not open or start the default output.
/// Built control-side only: the open and the start both run before the
/// buffer loop does, and mid-stream failures travel as [`StreamErrorKind`].
#[cfg(windows)]
pub type OutputDeviceError = wasapi::backend::WasapiOutputError;
#[cfg(not(windows))]
pub type OutputDeviceError = cpal_backend::CpalOutputError;

/// The capture counterpart. Windows capture is out of scope (the Windows device
/// layer covers the output path only), so that build answers by name instead
/// of opening a stream it has no negotiation for.
#[cfg(windows)]
pub(crate) type PlatformInputBackend = wasapi::policy::WasapiInputBackend;
#[cfg(not(windows))]
pub(crate) type PlatformInputBackend = cpal_backend::CpalInputBackend;

/// The stream type the platform backend produces.
pub(crate) type PlatformStream =
    <<PlatformOutputBackend as OutputBackend>::Open as OpenOutput>::Stream;

/// The input stream type the platform backend produces.
pub(crate) type PlatformInputStream =
    <<PlatformInputBackend as InputBackend>::Open as OpenInput>::Stream;

pub(crate) fn enumerate_audio_devices_with<O: OutputBackend, I: InputBackend>(
) -> AudioDeviceInventory {
    AudioDeviceInventory {
        outputs: O::enumerate_outputs(),
        inputs: I::enumerate_inputs(),
    }
}

/// Enumerate available output and input devices on the current host.
pub fn enumerate_audio_devices() -> AudioDeviceInventory {
    enumerate_audio_devices_with::<PlatformOutputBackend, PlatformInputBackend>()
}

#[cfg(test)]
mod tests {
    use super::{accept_input, InputOpenRefusal, InputOpenRequest, NegotiatedInput};
    use crate::engine_events::StreamErrorKind;

    const DEVICE: NegotiatedInput = NegotiatedInput {
        sample_rate: 48_000.0,
        channels: 2,
        period_frames: 512,
        device_id: None,
        device_name: None,
    };

    #[test]
    fn an_input_sample_rate_the_engine_cannot_carry_refuses_observably() {
        let request = InputOpenRequest {
            engine_sample_rate: 48_000.0,
            requested_input_device: None,
        };
        let device = NegotiatedInput {
            sample_rate: 44_100.0,
            ..DEVICE
        };

        let refusal = accept_input(device, request).expect_err(
            "an input clock the engine does not run on must refuse rather than be resampled",
        );

        assert_eq!(
            refusal,
            InputOpenRefusal::SampleRateMismatch {
                device_hz: 44_100,
                engine_hz: 48_000,
            }
        );
        // Observably: the refusal reaches the same vocabulary the engine
        // already publishes device failures through.
        assert_eq!(
            refusal.stream_error_kind(),
            StreamErrorKind::StreamInvalidated
        );
    }

    #[test]
    fn an_input_running_the_engine_s_rate_is_accepted_unchanged() {
        let request = InputOpenRequest {
            engine_sample_rate: 48_000.0,
            requested_input_device: None,
        };

        assert_eq!(accept_input(DEVICE.clone(), request), Ok(DEVICE));
    }

    #[test]
    fn a_device_with_no_channels_or_no_period_cannot_shape_a_ring() {
        let request = InputOpenRequest {
            engine_sample_rate: 48_000.0,
            requested_input_device: None,
        };

        for device in [
            NegotiatedInput {
                channels: 0,
                ..DEVICE
            },
            NegotiatedInput {
                period_frames: 0,
                ..DEVICE
            },
        ] {
            assert_eq!(
                accept_input(device, request.clone()),
                Err(InputOpenRefusal::UnsupportedConfiguration)
            );
        }
    }
}
