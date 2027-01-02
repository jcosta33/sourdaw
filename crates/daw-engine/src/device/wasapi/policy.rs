//! Pure Windows device-negotiation policy — no Windows API imports.
//!
//! Everything here is arithmetic and decision logic: which shared engine
//! period to ask IAudioClient3 for, in which order formats are offered,
//! how a WASAPI `HRESULT` maps onto the engine's fixed stream-error
//! vocabulary, and when a refused Exclusive claim degrades to the shared
//! path versus failing outright. The COM plumbing behind these decisions
//! implements [`DeviceNegotiation`]; hosts without a Windows SDK exercise
//! this module directly under `cfg(test)` with a scripted fake, which is why
//! nothing here may name a `windows`-crate type.

use super::super::{
    AudioDeviceDescriptor, BufferSizeRange, CaptureFn, InputBackend, InputOpenRefusal,
    InputOpenRequest, NegotiatedInput, OpenInput, StreamErrorFn,
};
use crate::audio_thread::{MAX_CALLBACK_FRAMES, PREFERRED_BUFFER_FRAMES};
use crate::engine_events::StreamErrorKind;

// AUDCLNT_E_* facility codes:
// `AUDCLNT_ERR(n)` is `MAKE_HRESULT(SEVERITY_ERROR, FACILITY_AUDCLNT, n)`
// with `FACILITY_AUDCLNT = 0x889`, i.e. `0x8889_0000 | n`. Mirrored as
// plain `i32` values so the taxonomy is testable on every host; the
// Windows backend feeds `HRESULT.0` straight in.
pub(crate) const AUDCLNT_E_DEVICE_INVALIDATED: i32 = 0x8889_0004_u32 as i32;
pub(crate) const AUDCLNT_E_UNSUPPORTED_FORMAT: i32 = 0x8889_0008_u32 as i32;
pub(crate) const AUDCLNT_E_DEVICE_IN_USE: i32 = 0x8889_000A_u32 as i32;
pub(crate) const AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED: i32 = 0x8889_000E_u32 as i32;
pub(crate) const AUDCLNT_E_SERVICE_NOT_RUNNING: i32 = 0x8889_0010_u32 as i32;
pub(crate) const AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED: i32 = 0x8889_0019_u32 as i32;

/// Map a WASAPI `HRESULT` family onto the engine's fixed stream-error
/// vocabulary ([`StreamErrorKind`], the same enum the cpal path publishes
/// through the engine event ring).
///
/// - device invalidated → the device went away
///   ([`StreamErrorKind::DeviceNotAvailable`]);
/// - busy / in use / exclusive claim held elsewhere → another client owns
///   the endpoint ([`StreamErrorKind::DeviceBusy`]);
/// - format unsupported → the stream configuration must be rebuilt
///   ([`StreamErrorKind::StreamInvalidated`]);
/// - audio service not running → nothing on the machine can produce
///   sound, indistinguishable in consequence from a device that is gone
///   ([`StreamErrorKind::DeviceNotAvailable`]);
/// - anything else → [`StreamErrorKind::BackendSpecific`], reported
///   rather than silently discarded.
pub(crate) fn stream_error_kind_for_hresult(hresult: i32) -> StreamErrorKind {
    match hresult {
        AUDCLNT_E_DEVICE_INVALIDATED => StreamErrorKind::DeviceNotAvailable,
        AUDCLNT_E_DEVICE_IN_USE | AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED => {
            StreamErrorKind::DeviceBusy
        }
        AUDCLNT_E_UNSUPPORTED_FORMAT => StreamErrorKind::StreamInvalidated,
        AUDCLNT_E_SERVICE_NOT_RUNNING => StreamErrorKind::DeviceNotAvailable,
        _ => StreamErrorKind::BackendSpecific,
    }
}

/// An `HRESULT` after which no further negotiation on this endpoint can
/// succeed: the device is gone or the audio service is down, so retrying
/// with another format or mode would only re-observe the same condition.
pub(crate) fn is_fatal_negotiation_hresult(hresult: i32) -> bool {
    matches!(
        hresult,
        AUDCLNT_E_DEVICE_INVALIDATED | AUDCLNT_E_SERVICE_NOT_RUNNING
    )
}

/// What `IAudioClient3::GetSharedModeEnginePeriod` reported, in frames at
/// the queried format's rate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SharedEnginePeriods {
    pub default: u32,
    pub fundamental: u32,
    pub min: u32,
    pub max: u32,
}

/// The period to ask `InitializeSharedAudioStream` for: the engine's
/// preferred period ([`PREFERRED_BUFFER_FRAMES`], the same number the cpal
/// side requests), clamped into the driver's reported `[min, max]` range —
/// not the driver minimum. The engine's own reason for 512 holds here too:
/// a bridged plugin chain must not be woken more often than it can serve.
/// The driver minimum is reserved for the future explicit low-latency
/// opt-in and must not become the default request.
///
/// The driver contract says `min` is itself a supported period, but a
/// misaligned or zeroed report from a defective driver must not turn into
/// a request the API rejects: the minimum is rounded up to the nearest
/// fundamental multiple, and a report whose alignment lands past `max`
/// falls back to the driver's own default period rather than asking for
/// something the range says is impossible.
#[cfg(test)]
pub(crate) fn negotiated_shared_period(periods: &SharedEnginePeriods) -> u32 {
    negotiated_shared_period_for(periods, None)
}

pub(crate) fn negotiated_shared_period_for(
    periods: &SharedEnginePeriods,
    requested_buffer_frames: Option<usize>,
) -> u32 {
    let fundamental = periods.fundamental.max(1);
    let minimum = periods.min.max(1);
    let aligned_minimum = minimum.div_ceil(fundamental) * fundamental;
    let Some(requested) = requested_buffer_frames.filter(|&frames| frames > 0) else {
        if periods.max != 0 && aligned_minimum > periods.max {
            return periods.default;
        }
        let preferred = PREFERRED_BUFFER_FRAMES.div_ceil(fundamental) * fundamental;
        let floored = preferred.max(aligned_minimum);
        return if periods.max != 0 {
            // `max` is a driver-reported supported period, so clamping onto it
            // needs no further alignment.
            floored.min(periods.max)
        } else {
            floored
        };
    };

    let effective_max = if periods.max != 0 {
        periods.max.min(MAX_CALLBACK_FRAMES as u32)
    } else {
        MAX_CALLBACK_FRAMES as u32
    };
    if aligned_minimum > effective_max {
        return periods.default;
    }
    BufferSizeRange::new(
        minimum as usize,
        effective_max as usize,
        fundamental as usize,
    )
    .and_then(|range| range.clamp_request(requested, MAX_CALLBACK_FRAMES))
    .map_or(periods.default, |frames| frames as u32)
}

pub(crate) fn supported_buffer_size_range_from_periods(
    periods: Option<SharedEnginePeriods>,
) -> Option<BufferSizeRange> {
    let periods = periods?;
    BufferSizeRange::new(
        periods.min.max(1) as usize,
        periods.max as usize,
        periods.fundamental.max(1) as usize,
    )
}

/// The sample layouts the engine's render callback can fill without a
/// resampler: its native f32, and i16 by quantization.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SampleLayout {
    F32,
    I16,
}

/// A concrete format offer: layout at a rate and channel count. The rate
/// is always the device's own mix rate — the shared engine cannot be
/// asked to run at another one, and offering it would add a resampler the
/// engine does not have.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FormatSpec {
    pub layout: SampleLayout,
    pub rate: u32,
    pub channels: u16,
}

/// Where a candidate came from, which is also its rung on the ladder.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum CandidateSource {
    /// The device's own mix format — the zero-conversion path.
    DeviceMix,
    /// The engine's native f32 at the device rate.
    EngineF32,
    /// i16 at the device rate — the layout every endpoint accepts.
    EngineI16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FormatCandidate {
    pub source: CandidateSource,
    pub spec: FormatSpec,
}

/// What `GetMixFormat` reported, reduced to what the ladder needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct MixFormatReport {
    pub rate: u32,
    pub channels: u16,
    /// `None` when the mix layout is one the engine cannot fill (for
    /// example 24-bit-in-32 PCM); the mix rung is then skipped and the
    /// skip recorded as a refusal.
    pub renderable: Option<SampleLayout>,
}

/// The deterministic format ladder: device mix format first, then f32 at
/// the device rate, then i16 at the device rate. A later rung identical
/// to an earlier one is dropped rather than probed twice, so each refusal
/// in the record names a distinct offer.
pub(crate) fn format_ladder(mix: &MixFormatReport) -> Vec<FormatCandidate> {
    let mut candidates: Vec<FormatCandidate> = Vec::with_capacity(3);
    if let Some(layout) = mix.renderable {
        candidates.push(FormatCandidate {
            source: CandidateSource::DeviceMix,
            spec: FormatSpec {
                layout,
                rate: mix.rate,
                channels: mix.channels,
            },
        });
    }
    for (source, layout) in [
        (CandidateSource::EngineF32, SampleLayout::F32),
        (CandidateSource::EngineI16, SampleLayout::I16),
    ] {
        let spec = FormatSpec {
            layout,
            rate: mix.rate,
            channels: mix.channels,
        };
        if candidates.iter().all(|candidate| candidate.spec != spec) {
            candidates.push(FormatCandidate { source, spec });
        }
    }
    candidates
}

/// Whether shared-mode initialization of this candidate must carry the
/// system engine's format converter
/// (`AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY`).
///
/// Shared mode without those flags accepts only the mix format, so the
/// engine rungs — which exist precisely for a mix format the engine
/// cannot fill — are unreachable without them. The flags are legal on
/// plain `IAudioClient::Initialize` only: `InitializeSharedAudioStream`
/// documents `AUDCLNT_STREAMFLAGS_EVENTCALLBACK` as its sole supported
/// stream flag, so a converting candidate skips period negotiation and
/// routes through plain shared `Initialize` instead.
pub(crate) fn shared_mode_needs_autoconvert(candidate: &FormatCandidate) -> bool {
    matches!(
        candidate.source,
        CandidateSource::EngineF32 | CandidateSource::EngineI16
    )
}

/// Which negotiation step refused, so the record reads as a path through
/// the ladder rather than a bag of HRESULTs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NegotiationStage {
    /// The mix format uses a layout the engine cannot fill; the rung was
    /// skipped without a device round trip (`hresult` is 0).
    MixLayoutUnrenderable,
    /// The Exclusive-mode claim on this format was refused.
    ExclusiveClaim,
    /// `GetSharedModeEnginePeriod` failed — IAudioClient3 missing or the
    /// format refused period negotiation.
    PeriodNegotiation,
    /// `InitializeSharedAudioStream` at the negotiated period failed.
    LowLatencyInitialize,
    /// Plain shared `IAudioClient::Initialize` failed.
    SharedInitialize,
}

/// One recorded refusal: which offer, at which step, with which code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FormatRefusal {
    pub source: CandidateSource,
    pub stage: NegotiationStage,
    pub hresult: i32,
}

/// The path a successful negotiation ended on — what the diagnostics line
/// reports so the engine says which mode it is actually running in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WindowsStreamPath {
    /// WASAPI Exclusive — the endpoint is claimed by this stream alone.
    Exclusive,
    /// IAudioClient3 shared mode at a negotiated small engine period.
    SharedLowLatency { period_frames: u32 },
    /// Plain shared `Initialize` at the engine's default period — the
    /// fallback when IAudioClient3 is unsupported or the negotiated
    /// period was refused, and the whole path when the caller forced the
    /// default period.
    SharedDefaultPeriod,
}

/// A completed negotiation: the mode and format the stream initialized
/// with, plus everything that was refused on the way there.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct NegotiatedPlan {
    pub path: WindowsStreamPath,
    pub format: FormatCandidate,
    pub refusals: Vec<FormatRefusal>,
    /// `Some(hresult)` when Exclusive was requested and every claim was
    /// refused: the stream degraded to the shared path, observably —
    /// the caller must report it — and carries the last refusal's code.
    pub exclusive_degraded: Option<i32>,
    pub supported_periods: Option<SharedEnginePeriods>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum NegotiationFailure {
    /// The endpoint cannot be negotiated with at all (device gone,
    /// service down); retrying other formats or modes is pointless.
    Fatal { hresult: i32 },
    /// Every rung of the ladder was refused; the record says why.
    Exhausted { refusals: Vec<FormatRefusal> },
}

/// What one refused Exclusive claim means for the open as a whole.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ExclusiveClaimOutcome {
    UseExclusive,
    /// The claim was refused for a reason confined to Exclusive mode —
    /// device busy, format not endpoint-native — so the same device is
    /// still perfectly usable shared. A refused claim degrades to the
    /// shared default, never silently and never fatally.
    DegradeToShared {
        hresult: i32,
    },
    /// The refusal says the endpoint itself is gone; shared would fail
    /// the same way.
    Fail {
        hresult: i32,
    },
}

pub(crate) fn exclusive_claim_outcome(claim: Result<(), i32>) -> ExclusiveClaimOutcome {
    match claim {
        Ok(()) => ExclusiveClaimOutcome::UseExclusive,
        Err(hresult) if is_fatal_negotiation_hresult(hresult) => {
            ExclusiveClaimOutcome::Fail { hresult }
        }
        Err(hresult) => ExclusiveClaimOutcome::DegradeToShared { hresult },
    }
}

/// The narrow seam over the Windows API. The live implementation holds
/// COM interfaces and turns each call into the corresponding WASAPI
/// method; the test implementation is a script. Nothing beyond this
/// trait is mocked — the policy is tested against the seam it actually
/// drives.
pub(crate) trait DeviceNegotiation {
    fn mix_format(&mut self) -> Result<MixFormatReport, i32>;
    fn shared_engine_periods(
        &mut self,
        candidate: &FormatCandidate,
    ) -> Result<SharedEnginePeriods, i32>;
    fn init_shared_low_latency(
        &mut self,
        candidate: &FormatCandidate,
        period_frames: u32,
    ) -> Result<(), i32>;
    fn init_shared_default(&mut self, candidate: &FormatCandidate) -> Result<(), i32>;
    fn init_exclusive(&mut self, candidate: &FormatCandidate) -> Result<(), i32>;
}

/// Drive one whole negotiation: the Exclusive opt-in first when asked
/// for, then the shared ladder — IAudioClient3 low-latency period where
/// the interface and the driver allow it, plain shared `Initialize`
/// otherwise. Deterministic order, first success wins, every refusal
/// recorded.
pub(crate) fn negotiate_windows_stream(
    session: &mut impl DeviceNegotiation,
    exclusive: bool,
    force_default_period: bool,
    requested_buffer_frames: Option<usize>,
    preferred_sample_rate: Option<u32>,
) -> Result<NegotiatedPlan, NegotiationFailure> {
    let mix = session
        .mix_format()
        .map_err(|hresult| NegotiationFailure::Fatal { hresult })?;

    let mut refusals: Vec<FormatRefusal> = Vec::new();
    if mix.renderable.is_none() {
        refusals.push(FormatRefusal {
            source: CandidateSource::DeviceMix,
            stage: NegotiationStage::MixLayoutUnrenderable,
            hresult: 0,
        });
    }
    let candidates = format_ladder(&mix);

    let mut exclusive_degraded = None;
    if exclusive {
        let mut exclusive_candidates = Vec::new();
        if let Some(rate) = preferred_sample_rate.filter(|&rate| rate > 0 && rate != mix.rate) {
            for (source, layout) in [
                (CandidateSource::EngineF32, SampleLayout::F32),
                (CandidateSource::EngineI16, SampleLayout::I16),
            ] {
                exclusive_candidates.push(FormatCandidate {
                    source,
                    spec: FormatSpec {
                        layout,
                        rate,
                        channels: mix.channels,
                    },
                });
            }
        }
        exclusive_candidates.extend_from_slice(&candidates);

        for candidate in &exclusive_candidates {
            match exclusive_claim_outcome(session.init_exclusive(candidate)) {
                ExclusiveClaimOutcome::UseExclusive => {
                    return Ok(NegotiatedPlan {
                        path: WindowsStreamPath::Exclusive,
                        format: *candidate,
                        refusals,
                        exclusive_degraded: None,
                        supported_periods: None,
                    });
                }
                ExclusiveClaimOutcome::Fail { hresult } => {
                    return Err(NegotiationFailure::Fatal { hresult });
                }
                ExclusiveClaimOutcome::DegradeToShared { hresult } => {
                    refusals.push(FormatRefusal {
                        source: candidate.source,
                        stage: NegotiationStage::ExclusiveClaim,
                        hresult,
                    });
                    exclusive_degraded = Some(hresult);
                }
            }
        }
    }

    for candidate in &candidates {
        // A converting candidate cannot take the IAudioClient3 path:
        // `InitializeSharedAudioStream` supports the event-callback flag
        // alone, so the autoconvert flags it needs only exist on plain
        // shared `Initialize` (see `shared_mode_needs_autoconvert`).
        if !force_default_period && !shared_mode_needs_autoconvert(candidate) {
            match session.shared_engine_periods(candidate) {
                Ok(periods) => {
                    let period_frames =
                        negotiated_shared_period_for(&periods, requested_buffer_frames);
                    match session.init_shared_low_latency(candidate, period_frames) {
                        Ok(()) => {
                            return Ok(NegotiatedPlan {
                                path: WindowsStreamPath::SharedLowLatency { period_frames },
                                format: *candidate,
                                refusals,
                                exclusive_degraded,
                                supported_periods: Some(periods),
                            });
                        }
                        Err(hresult) if is_fatal_negotiation_hresult(hresult) => {
                            return Err(NegotiationFailure::Fatal { hresult });
                        }
                        Err(hresult) => {
                            refusals.push(FormatRefusal {
                                source: candidate.source,
                                stage: NegotiationStage::LowLatencyInitialize,
                                hresult,
                            });
                        }
                    }
                }
                Err(hresult) if is_fatal_negotiation_hresult(hresult) => {
                    return Err(NegotiationFailure::Fatal { hresult });
                }
                Err(hresult) => {
                    // IAudioClient3 missing (E_NOINTERFACE) or the driver
                    // refused to negotiate a period for this format: the
                    // fallback is plain shared Initialize.
                    refusals.push(FormatRefusal {
                        source: candidate.source,
                        stage: NegotiationStage::PeriodNegotiation,
                        hresult,
                    });
                }
            }
        }

        if try_shared_default(session, candidate, &mut refusals)? {
            return Ok(NegotiatedPlan {
                path: WindowsStreamPath::SharedDefaultPeriod,
                format: *candidate,
                refusals,
                exclusive_degraded,
                supported_periods: None,
            });
        }
    }

    Err(NegotiationFailure::Exhausted { refusals })
}

/// One plain shared `Initialize` attempt: `Ok(true)` on success,
/// `Ok(false)` with the refusal recorded when the ladder should move on,
/// `Err` when the endpoint is beyond negotiating with.
fn try_shared_default(
    session: &mut impl DeviceNegotiation,
    candidate: &FormatCandidate,
    refusals: &mut Vec<FormatRefusal>,
) -> Result<bool, NegotiationFailure> {
    match session.init_shared_default(candidate) {
        Ok(()) => Ok(true),
        Err(hresult) if is_fatal_negotiation_hresult(hresult) => {
            Err(NegotiationFailure::Fatal { hresult })
        }
        Err(hresult) => {
            refusals.push(FormatRefusal {
                source: candidate.source,
                stage: NegotiationStage::SharedInitialize,
                hresult,
            });
            Ok(false)
        }
    }
}

/// The Windows capture backend: a refusal by name.
///
/// The Windows device layer commits the *output* path to IAudioClient3 and
/// Exclusive mode; nothing there negotiates a capture endpoint, and Windows
/// capture is out of scope. Answering the seam with a named refusal rather
/// than leaving Windows without an implementation keeps capture from becoming
/// a compile-time fork of the engine: a Windows session starts exactly as it
/// does today and reports the absence instead of pretending to have opened
/// something.
pub(crate) struct WasapiInputBackend;

/// Uninhabited: [`WasapiInputBackend`] never returns an open input, so no
/// value of this type is ever constructed. It gives the seam an associated
/// type on a platform that has no capture stream to name.
pub(crate) enum NoWasapiInput {}

impl InputBackend for WasapiInputBackend {
    type Open = NoWasapiInput;

    fn open_default_input(_request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
        Err(InputOpenRefusal::CaptureUnsupportedOnPlatform)
    }

    fn open_input_by_id(
        _device_id: &str,
        _request: InputOpenRequest,
    ) -> Result<Self::Open, InputOpenRefusal> {
        Err(InputOpenRefusal::CaptureUnsupportedOnPlatform)
    }

    fn enumerate_inputs() -> Vec<AudioDeviceDescriptor> {
        #[cfg(windows)]
        {
            super::devices::enumerate_wasapi_devices(windows::Win32::Media::Audio::eCapture)
        }
        #[cfg(not(windows))]
        {
            Vec::new()
        }
    }
}

impl OpenInput for NoWasapiInput {
    type Stream = Self;

    fn negotiated(&self) -> NegotiatedInput {
        match *self {}
    }

    fn start(
        self,
        _capture: CaptureFn,
        _on_error: StreamErrorFn,
    ) -> Result<Self::Stream, InputOpenRefusal> {
        match self {}
    }
}

#[cfg(test)]
mod tests {
    use super::{
        exclusive_claim_outcome, format_ladder, negotiate_windows_stream, negotiated_shared_period,
        negotiated_shared_period_for, shared_mode_needs_autoconvert, stream_error_kind_for_hresult,
        supported_buffer_size_range_from_periods, CandidateSource, DeviceNegotiation,
        ExclusiveClaimOutcome, FormatCandidate, FormatRefusal, FormatSpec, MixFormatReport,
        NegotiationFailure, NegotiationStage, SampleLayout, SharedEnginePeriods, WindowsStreamPath,
        AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED, AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_E_DEVICE_IN_USE,
        AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED, AUDCLNT_E_SERVICE_NOT_RUNNING,
        AUDCLNT_E_UNSUPPORTED_FORMAT,
    };
    use super::{InputBackend, InputOpenRefusal, InputOpenRequest, WasapiInputBackend};
    use crate::engine_events::StreamErrorKind;
    use std::collections::HashMap;

    #[test]
    fn the_wasapi_input_backend_refuses_by_name() {
        let refusal = WasapiInputBackend::open_default_input(InputOpenRequest {
            engine_sample_rate: 48_000.0,
            requested_input_device: None,
        })
        .err()
        .expect("the Windows build has no capture endpoint to open");

        assert_eq!(refusal, InputOpenRefusal::CaptureUnsupportedOnPlatform);
        // Named, and reportable: the absence travels the same vocabulary as
        // every other device failure rather than a message nobody parses.
        assert_eq!(
            refusal.stream_error_kind(),
            StreamErrorKind::BackendSpecific
        );
    }

    /// `E_NOINTERFACE` — what `QueryInterface` for `IAudioClient3` returns
    /// on a system that only offers the plain `IAudioClient`.
    const E_NOINTERFACE: i32 = 0x8000_4002_u32 as i32;

    const MIX_F32_STEREO_48K: MixFormatReport = MixFormatReport {
        rate: 48_000,
        channels: 2,
        renderable: Some(SampleLayout::F32),
    };

    /// A scripted device: each `(source, stage)` step answers from its
    /// script, and every call is logged in order.
    struct FakeSession {
        mix: Result<MixFormatReport, i32>,
        periods: HashMap<CandidateSource, Result<SharedEnginePeriods, i32>>,
        low_latency: HashMap<CandidateSource, Result<(), i32>>,
        shared_default: HashMap<CandidateSource, Result<(), i32>>,
        exclusive: HashMap<CandidateSource, Result<(), i32>>,
        exclusive_by_rate: HashMap<(u32, CandidateSource), Result<(), i32>>,
        calls: Vec<String>,
    }

    impl FakeSession {
        fn new(mix: MixFormatReport) -> Self {
            Self {
                mix: Ok(mix),
                periods: HashMap::new(),
                low_latency: HashMap::new(),
                shared_default: HashMap::new(),
                exclusive: HashMap::new(),
                exclusive_by_rate: HashMap::new(),
                calls: Vec::new(),
            }
        }
    }

    const HEALTHY_PERIODS: SharedEnginePeriods = SharedEnginePeriods {
        default: 480,
        fundamental: 8,
        min: 128,
        max: 480,
    };

    impl DeviceNegotiation for FakeSession {
        fn mix_format(&mut self) -> Result<MixFormatReport, i32> {
            self.calls.push("mix_format".to_string());
            self.mix
        }

        fn shared_engine_periods(
            &mut self,
            candidate: &FormatCandidate,
        ) -> Result<SharedEnginePeriods, i32> {
            self.calls.push(format!("periods {:?}", candidate.source));
            *self
                .periods
                .get(&candidate.source)
                .unwrap_or(&Ok(HEALTHY_PERIODS))
        }

        fn init_shared_low_latency(
            &mut self,
            candidate: &FormatCandidate,
            period_frames: u32,
        ) -> Result<(), i32> {
            self.calls.push(format!(
                "low_latency {:?} {period_frames}",
                candidate.source
            ));
            *self.low_latency.get(&candidate.source).unwrap_or(&Ok(()))
        }

        fn init_shared_default(&mut self, candidate: &FormatCandidate) -> Result<(), i32> {
            self.calls
                .push(format!("shared_default {:?}", candidate.source));
            *self
                .shared_default
                .get(&candidate.source)
                .unwrap_or(&Ok(()))
        }

        fn init_exclusive(&mut self, candidate: &FormatCandidate) -> Result<(), i32> {
            self.calls.push(format!(
                "exclusive {:?} {}Hz",
                candidate.source, candidate.spec.rate
            ));
            *self
                .exclusive_by_rate
                .get(&(candidate.spec.rate, candidate.source))
                .or_else(|| self.exclusive.get(&candidate.source))
                .unwrap_or(&Ok(()))
        }
    }

    #[test]
    fn the_preferred_period_is_chosen_when_the_range_contains_it() {
        // Not the driver minimum: that stays reserved for the explicit
        // low-latency opt-in. 512 sits inside [128, 1024] → 512.
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 480,
                fundamental: 8,
                min: 128,
                max: 1024,
            }),
            512
        );
    }

    #[test]
    fn the_range_edges_admit_the_preferred_period_exactly() {
        // min == 512: the preferred period is still in range and wins.
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 960,
                fundamental: 8,
                min: 512,
                max: 1024,
            }),
            512
        );
        // max == 512: likewise from the other edge.
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 480,
                fundamental: 8,
                min: 128,
                max: 512,
            }),
            512
        );
    }

    #[test]
    fn a_minimum_above_the_preferred_period_wins_over_it() {
        // One frame over: min 513 (fundamental 1) → 513, not 512.
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 960,
                fundamental: 1,
                min: 513,
                max: 1024,
            }),
            513
        );
    }

    #[test]
    fn a_maximum_below_the_preferred_period_caps_it() {
        // One frame under: max 511 → 511, not 512. Also the common real
        // shape (max 480 on a 48 kHz engine) → 480.
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 480,
                fundamental: 1,
                min: 128,
                max: 511,
            }),
            511
        );
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 480,
                fundamental: 8,
                min: 128,
                max: 480,
            }),
            480
        );
    }

    #[test]
    fn a_preferred_period_off_the_fundamental_grid_is_rounded_up_to_it() {
        // Fundamental 48 does not divide 512: 512/48 rounds up to 11 → 528.
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 480,
                fundamental: 48,
                min: 96,
                max: 1008,
            }),
            528
        );
    }

    #[test]
    fn a_misaligned_minimum_is_rounded_up_to_the_next_fundamental_multiple() {
        // min 600 with fundamental 16 aligns to 608, above the preferred
        // period, so the aligned minimum is the request.
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 960,
                fundamental: 16,
                min: 600,
                max: 1024,
            }),
            608
        );
    }

    #[test]
    fn a_zero_fundamental_report_does_not_divide_by_zero() {
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 480,
                fundamental: 0,
                min: 144,
                max: 1024,
            }),
            512
        );
    }

    #[test]
    fn an_alignment_that_lands_past_the_maximum_falls_back_to_the_default_period() {
        // min 470 aligned to fundamental 64 is 512 > max 480: the range is
        // self-contradictory, so the driver default is the request.
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 448,
                fundamental: 64,
                min: 470,
                max: 480,
            }),
            448
        );
    }

    #[test]
    fn a_zeroed_minimum_never_becomes_a_zero_frame_request() {
        assert_eq!(
            negotiated_shared_period(&SharedEnginePeriods {
                default: 480,
                fundamental: 8,
                min: 0,
                max: 1024,
            }),
            512
        );
    }

    #[test]
    fn the_ladder_offers_mix_then_f32_then_i16_without_duplicating_the_mix_rung() {
        // A float mix format IS the f32 rung; probing it twice would record
        // the same refusal under two names.
        let candidates = format_ladder(&MIX_F32_STEREO_48K);

        assert_eq!(
            candidates
                .iter()
                .map(|candidate| candidate.source)
                .collect::<Vec<_>>(),
            vec![CandidateSource::DeviceMix, CandidateSource::EngineI16]
        );
        assert_eq!(candidates[0].spec.layout, SampleLayout::F32);
        assert_eq!(candidates[1].spec.layout, SampleLayout::I16);
    }

    #[test]
    fn an_unrenderable_mix_format_leaves_the_engine_rungs_at_the_device_rate() {
        let candidates = format_ladder(&MixFormatReport {
            rate: 44_100,
            channels: 6,
            renderable: None,
        });

        assert_eq!(
            candidates,
            vec![
                FormatCandidate {
                    source: CandidateSource::EngineF32,
                    spec: FormatSpec {
                        layout: SampleLayout::F32,
                        rate: 44_100,
                        channels: 6,
                    },
                },
                FormatCandidate {
                    source: CandidateSource::EngineI16,
                    spec: FormatSpec {
                        layout: SampleLayout::I16,
                        rate: 44_100,
                        channels: 6,
                    },
                },
            ]
        );
    }

    #[test]
    fn a_healthy_device_negotiates_the_preferred_engine_period_on_its_mix_format() {
        // HEALTHY_PERIODS reaches [128, 480]: the preferred 512 caps at 480,
        // and the driver minimum is not requested.
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);

        let plan =
            negotiate_windows_stream(&mut session, false, false, None, None).expect("a stream");

        assert_eq!(
            plan.path,
            WindowsStreamPath::SharedLowLatency { period_frames: 480 }
        );
        assert_eq!(plan.format.source, CandidateSource::DeviceMix);
        assert!(plan.refusals.is_empty());
        assert_eq!(plan.exclusive_degraded, None);
        // First success stops the ladder: the i16 rung is never probed.
        assert!(!session.calls.iter().any(|call| call.contains("EngineI16")));
    }

    #[test]
    fn negotiation_stops_at_the_first_accepted_format_and_records_each_refusal() {
        // A mix format the shared engine refuses at both period shapes: the
        // ladder moves to the next rung carrying both refusals with it.
        let mut session = FakeSession::new(MixFormatReport {
            rate: 48_000,
            channels: 2,
            renderable: Some(SampleLayout::I16),
        });
        session.low_latency.insert(
            CandidateSource::DeviceMix,
            Err(AUDCLNT_E_UNSUPPORTED_FORMAT),
        );
        session.shared_default.insert(
            CandidateSource::DeviceMix,
            Err(AUDCLNT_E_UNSUPPORTED_FORMAT),
        );

        let plan =
            negotiate_windows_stream(&mut session, false, false, None, None).expect("a stream");

        assert_eq!(plan.format.source, CandidateSource::EngineF32);
        assert_eq!(
            plan.refusals,
            vec![
                FormatRefusal {
                    source: CandidateSource::DeviceMix,
                    stage: NegotiationStage::LowLatencyInitialize,
                    hresult: AUDCLNT_E_UNSUPPORTED_FORMAT,
                },
                FormatRefusal {
                    source: CandidateSource::DeviceMix,
                    stage: NegotiationStage::SharedInitialize,
                    hresult: AUDCLNT_E_UNSUPPORTED_FORMAT,
                },
            ]
        );
        // The accepted rung ends the ladder: i16 was never offered.
        assert!(!session.calls.iter().any(|call| call.contains("EngineI16")));
    }

    #[test]
    fn a_system_without_iaudioclient3_falls_back_to_plain_shared_initialize() {
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);
        session
            .periods
            .insert(CandidateSource::DeviceMix, Err(E_NOINTERFACE));

        let plan =
            negotiate_windows_stream(&mut session, false, false, None, None).expect("a stream");

        assert_eq!(plan.path, WindowsStreamPath::SharedDefaultPeriod);
        assert_eq!(
            plan.refusals,
            vec![FormatRefusal {
                source: CandidateSource::DeviceMix,
                stage: NegotiationStage::PeriodNegotiation,
                hresult: E_NOINTERFACE,
            }]
        );
    }

    #[test]
    fn the_forced_default_period_skips_period_negotiation_entirely() {
        // The engine's retry lever: a failed first build retries with the
        // default period, so this path must not re-run the negotiation that
        // may have caused the failure.
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);

        let plan =
            negotiate_windows_stream(&mut session, false, true, None, None).expect("a stream");

        assert_eq!(plan.path, WindowsStreamPath::SharedDefaultPeriod);
        assert!(!session.calls.iter().any(|call| call.starts_with("periods")));
        assert!(!session
            .calls
            .iter()
            .any(|call| call.starts_with("low_latency")));
    }

    #[test]
    fn a_ladder_refused_whole_reports_every_refusal_rather_than_a_stream() {
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);
        for source in [CandidateSource::DeviceMix, CandidateSource::EngineI16] {
            session
                .low_latency
                .insert(source, Err(AUDCLNT_E_UNSUPPORTED_FORMAT));
            session
                .shared_default
                .insert(source, Err(AUDCLNT_E_UNSUPPORTED_FORMAT));
        }

        let failure = negotiate_windows_stream(&mut session, false, false, None, None)
            .expect_err("no format was accepted");

        let NegotiationFailure::Exhausted { refusals } = failure else {
            panic!("an exhausted ladder is not a fatal endpoint");
        };
        // Mix rung: low-latency then plain shared. i16 rung: plain shared
        // only — a converting rung never reaches the low-latency path.
        assert_eq!(refusals.len(), 3);
    }

    #[test]
    fn the_engine_rungs_carry_the_autoconvert_intent_and_the_mix_rung_does_not() {
        // Without the system converter, shared mode accepts only the mix
        // format: an engine rung offered without this intent is a rung the
        // ladder can never land on.
        let candidates = format_ladder(&MixFormatReport {
            rate: 48_000,
            channels: 2,
            renderable: None,
        });

        assert!(candidates.iter().all(shared_mode_needs_autoconvert));

        let mix_rung = format_ladder(&MIX_F32_STEREO_48K)[0];
        assert_eq!(mix_rung.source, CandidateSource::DeviceMix);
        assert!(!shared_mode_needs_autoconvert(&mix_rung));
    }

    #[test]
    fn a_converting_rung_skips_period_negotiation_and_initializes_plain_shared() {
        // `InitializeSharedAudioStream` supports the event-callback flag
        // alone, so the autoconvert flags an engine rung needs can only
        // ride plain shared `Initialize`.
        let mut session = FakeSession::new(MixFormatReport {
            rate: 48_000,
            channels: 2,
            renderable: None,
        });

        let plan =
            negotiate_windows_stream(&mut session, false, false, None, None).expect("a stream");

        assert_eq!(plan.path, WindowsStreamPath::SharedDefaultPeriod);
        assert_eq!(plan.format.source, CandidateSource::EngineF32);
        assert!(!session.calls.iter().any(|call| call.starts_with("periods")));
        assert!(!session
            .calls
            .iter()
            .any(|call| call.starts_with("low_latency")));
    }

    #[test]
    fn a_device_that_vanishes_during_shared_negotiation_is_fatal() {
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);
        session.low_latency.insert(
            CandidateSource::DeviceMix,
            Err(AUDCLNT_E_DEVICE_INVALIDATED),
        );

        assert_eq!(
            negotiate_windows_stream(&mut session, false, false, None, None),
            Err(NegotiationFailure::Fatal {
                hresult: AUDCLNT_E_DEVICE_INVALIDATED
            })
        );
    }

    #[test]
    fn an_accepted_exclusive_claim_takes_the_exclusive_path() {
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);

        let plan =
            negotiate_windows_stream(&mut session, true, false, None, None).expect("a stream");

        assert_eq!(plan.path, WindowsStreamPath::Exclusive);
        assert_eq!(plan.exclusive_degraded, None);
    }

    #[test]
    fn a_busy_device_refusing_every_exclusive_claim_degrades_observably_to_shared() {
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);
        for source in [CandidateSource::DeviceMix, CandidateSource::EngineI16] {
            session
                .exclusive
                .insert(source, Err(AUDCLNT_E_DEVICE_IN_USE));
        }

        let plan = negotiate_windows_stream(&mut session, true, false, None, None)
            .expect("a shared stream");

        // Degraded, not silent: the plan carries the refusal for the caller
        // to report, and the shared path still opened.
        assert_eq!(plan.exclusive_degraded, Some(AUDCLNT_E_DEVICE_IN_USE));
        assert_eq!(
            plan.path,
            WindowsStreamPath::SharedLowLatency { period_frames: 480 }
        );
        assert_eq!(
            plan.refusals
                .iter()
                .filter(|refusal| refusal.stage == NegotiationStage::ExclusiveClaim)
                .count(),
            2
        );
    }

    #[test]
    fn an_exclusive_format_refusal_degrades_to_shared_rather_than_failing() {
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);
        for source in [CandidateSource::DeviceMix, CandidateSource::EngineI16] {
            session
                .exclusive
                .insert(source, Err(AUDCLNT_E_UNSUPPORTED_FORMAT));
        }

        let plan = negotiate_windows_stream(&mut session, true, false, None, None)
            .expect("a shared stream");

        assert_eq!(plan.exclusive_degraded, Some(AUDCLNT_E_UNSUPPORTED_FORMAT));
        assert_ne!(plan.path, WindowsStreamPath::Exclusive);
    }

    #[test]
    fn a_device_that_vanished_during_the_exclusive_claim_is_fatal_not_degraded() {
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);
        session.exclusive.insert(
            CandidateSource::DeviceMix,
            Err(AUDCLNT_E_DEVICE_INVALIDATED),
        );

        assert_eq!(
            negotiate_windows_stream(&mut session, true, false, None, None),
            Err(NegotiationFailure::Fatal {
                hresult: AUDCLNT_E_DEVICE_INVALIDATED
            })
        );
    }

    #[test]
    fn the_exclusive_degrade_decision_separates_confined_refusals_from_a_dead_endpoint() {
        assert_eq!(
            exclusive_claim_outcome(Ok(())),
            ExclusiveClaimOutcome::UseExclusive
        );
        for confined in [
            AUDCLNT_E_DEVICE_IN_USE,
            AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED,
            AUDCLNT_E_UNSUPPORTED_FORMAT,
        ] {
            assert_eq!(
                exclusive_claim_outcome(Err(confined)),
                ExclusiveClaimOutcome::DegradeToShared { hresult: confined }
            );
        }
        for dead in [AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_E_SERVICE_NOT_RUNNING] {
            assert_eq!(
                exclusive_claim_outcome(Err(dead)),
                ExclusiveClaimOutcome::Fail { hresult: dead }
            );
        }
    }

    #[test]
    fn each_hresult_family_maps_onto_its_engine_stream_error_kind() {
        assert_eq!(
            stream_error_kind_for_hresult(AUDCLNT_E_DEVICE_INVALIDATED),
            StreamErrorKind::DeviceNotAvailable
        );
        assert_eq!(
            stream_error_kind_for_hresult(AUDCLNT_E_DEVICE_IN_USE),
            StreamErrorKind::DeviceBusy
        );
        assert_eq!(
            stream_error_kind_for_hresult(AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED),
            StreamErrorKind::DeviceBusy
        );
        assert_eq!(
            stream_error_kind_for_hresult(AUDCLNT_E_UNSUPPORTED_FORMAT),
            StreamErrorKind::StreamInvalidated
        );
        assert_eq!(
            stream_error_kind_for_hresult(AUDCLNT_E_SERVICE_NOT_RUNNING),
            StreamErrorKind::DeviceNotAvailable
        );
        // The realignment retry consumes this code inside the backend; one
        // that still surfaces is a backend fault, not a device state.
        assert_eq!(
            stream_error_kind_for_hresult(AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED),
            StreamErrorKind::BackendSpecific
        );
    }

    #[test]
    fn an_unmapped_hresult_reports_as_backend_specific_rather_than_vanishing() {
        // E_FAIL and a made-up code: both must surface, not disappear.
        assert_eq!(
            stream_error_kind_for_hresult(0x8000_4005_u32 as i32),
            StreamErrorKind::BackendSpecific
        );
        assert_eq!(
            stream_error_kind_for_hresult(0x8889_00FF_u32 as i32),
            StreamErrorKind::BackendSpecific
        );
    }

    #[test]
    fn explicit_shared_period_requests_align_clamp_and_report_supported_periods() {
        let bounded = SharedEnginePeriods {
            default: 480,
            fundamental: 128,
            min: 128,
            max: 2048,
        };
        assert_eq!(negotiated_shared_period_for(&bounded, Some(64)), 128);
        assert_eq!(negotiated_shared_period_for(&bounded, Some(256)), 256);
        assert_eq!(negotiated_shared_period_for(&bounded, Some(300)), 384);
        assert_eq!(negotiated_shared_period_for(&bounded, Some(4096)), 2048);
        assert_eq!(negotiated_shared_period_for(&bounded, Some(0)), 512);

        let unbounded_max = SharedEnginePeriods {
            default: 480,
            fundamental: 128,
            min: 128,
            max: 0,
        };
        assert_eq!(negotiated_shared_period_for(&unbounded_max, Some(256)), 256);
        assert_eq!(
            negotiated_shared_period_for(&unbounded_max, Some(8192)),
            crate::audio_thread::MAX_CALLBACK_FRAMES as u32
        );

        let non_multiple_max = SharedEnginePeriods {
            default: 480,
            fundamental: 48,
            min: 48,
            max: 4096,
        };
        assert_eq!(
            negotiated_shared_period_for(&non_multiple_max, Some(4096)),
            4080
        );

        let wide = SharedEnginePeriods {
            default: 480,
            fundamental: 8,
            min: 128,
            max: 8192,
        };
        assert_eq!(
            negotiated_shared_period_for(&wide, Some(8192)),
            crate::audio_thread::MAX_CALLBACK_FRAMES as u32
        );

        let mut session = FakeSession::new(MIX_F32_STEREO_48K);
        session
            .periods
            .insert(CandidateSource::DeviceMix, Ok(bounded));
        let plan = negotiate_windows_stream(&mut session, false, false, Some(256), None)
            .expect("a stream");
        assert_eq!(
            plan.path,
            WindowsStreamPath::SharedLowLatency { period_frames: 256 }
        );
        assert_eq!(plan.supported_periods, Some(bounded));
        assert_eq!(
            supported_buffer_size_range_from_periods(plan.supported_periods),
            super::super::super::BufferSizeRange::new(128, 2048, 128)
        );
    }

    #[test]
    fn shared_mode_ignores_unsupported_preferred_sample_rate_and_opens_at_mix_rate() {
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);

        let plan = negotiate_windows_stream(&mut session, false, false, None, Some(96_000))
            .expect("shared stream opens at mix rate");

        assert_eq!(
            plan.path,
            WindowsStreamPath::SharedLowLatency { period_frames: 480 }
        );
        assert_eq!(plan.format.spec.rate, 48_000);
        assert!(plan.refusals.is_empty());
    }

    #[test]
    fn exclusive_mode_tries_preferred_sample_rate_first_and_falls_back_to_mix_rate_on_refusal() {
        let mut session = FakeSession::new(MIX_F32_STEREO_48K);
        let plan = negotiate_windows_stream(&mut session, true, false, None, Some(96_000))
            .expect("exclusive stream opens at preferred rate");
        assert_eq!(plan.path, WindowsStreamPath::Exclusive);
        assert_eq!(plan.format.spec.rate, 96_000);
        assert_eq!(plan.format.source, CandidateSource::EngineF32);
        assert!(plan.refusals.is_empty());

        let mut fallback_session = FakeSession::new(MIX_F32_STEREO_48K);
        fallback_session.exclusive_by_rate.insert(
            (96_000, CandidateSource::EngineF32),
            Err(AUDCLNT_E_UNSUPPORTED_FORMAT),
        );
        fallback_session.exclusive_by_rate.insert(
            (96_000, CandidateSource::EngineI16),
            Err(AUDCLNT_E_UNSUPPORTED_FORMAT),
        );

        let fallback_plan =
            negotiate_windows_stream(&mut fallback_session, true, false, None, Some(96_000))
                .expect("exclusive stream falls back to mix rate");
        assert_eq!(fallback_plan.path, WindowsStreamPath::Exclusive);
        assert_eq!(fallback_plan.format.spec.rate, 48_000);
        assert_eq!(fallback_plan.format.source, CandidateSource::DeviceMix);
        assert_eq!(
            fallback_session.calls,
            vec![
                "mix_format".to_string(),
                "exclusive EngineF32 96000Hz".to_string(),
                "exclusive EngineI16 96000Hz".to_string(),
                "exclusive DeviceMix 48000Hz".to_string(),
            ]
        );
    }
}
