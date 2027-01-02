//! The Windows COM plumbing behind the device seam: IAudioClient3 shared
//! low-latency by default, WASAPI Exclusive on explicit opt-in.
//!
//! A per-stream MTA owner negotiates and owns the COM objects. The render
//! thread borrows the mandatory interfaces in the same MTA while optional
//! clock observations run on the owner, outside the render deadline. The
//! decisions themselves (period arithmetic, format ladder, HRESULT taxonomy,
//! exclusive degrade) are pure policy, and this plumbing only carries them to
//! the API.

use super::clock::{clock_pair, ClockConsumer, ClockPosition, ClockProducer, StreamContext};
use super::devices;
use super::policy::{
    self, negotiate_windows_stream, stream_error_kind_for_hresult, CandidateSource,
    DeviceNegotiation, FormatCandidate, MixFormatReport, NegotiatedPlan, NegotiationFailure,
    SampleLayout, SharedEnginePeriods, WindowsStreamPath,
};
use super::transaction::{run_buffer_transaction, BufferTransaction};
use crate::capture_clock::PresentationTime;
use crate::device::{
    AudioDeviceDescriptor, BufferSizeRange, DeviceOpenRequest, NegotiatedOutput, OpenOutput,
    OutputBackend, OutputDeviceError, OutputOpenByIdError, OutputTiming, RenderFn,
    RequestedAudioDevice, StreamErrorFn,
};
use crate::engine_events::StreamErrorKind;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;
use windows::core::{w, Interface, GUID, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, S_OK, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::Media::Audio::{
    eRender, IAudioClient, IAudioClient3, IAudioClock, IAudioRenderClient, IMMDevice,
    IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT,
    AUDCLNT_SHAREMODE_EXCLUSIVE, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
    AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, WAVEFORMATEX,
    WAVEFORMATEXTENSIBLE, WAVEFORMATEXTENSIBLE_0,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{
    AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW, GetCurrentThread,
    SetThreadPriority, WaitForSingleObject, THREAD_PRIORITY_TIME_CRITICAL,
};

/// The Windows ABI format tags and subformat GUIDs, restated here so the
/// crate does not pull two extra Windows feature families for three constants
/// that have been ABI-frozen since Windows 2000.
const WAVE_FORMAT_TAG_PCM: u16 = 0x0001;
const WAVE_FORMAT_TAG_IEEE_FLOAT: u16 = 0x0003;
const WAVE_FORMAT_TAG_EXTENSIBLE: u16 = 0xFFFE;
const KSDATAFORMAT_SUBTYPE_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
    GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);

/// How long one event wait may sit before the loop re-checks the stop flag
/// and probes stream health. A healthy event-driven stream signals every
/// engine period (milliseconds), so this bound is only reached when the
/// stream has gone silent.
const EVENT_WAIT_SLICE_MS: u32 = 100;

/// Control-side recovery budget after a device invalidation: how many
/// reopen attempts, and the pause between them. Five seconds total —
/// enough for a default-device switch or a driver restart to settle,
/// short enough that a truly gone device reports out promptly. The pause
/// is slept in slices so a shutdown mid-recovery returns inside the
/// engine's 100 ms teardown budget instead of holding it for a full
/// interval.
const REOPEN_ATTEMPTS: u32 = 20;
const REOPEN_INTERVAL: Duration = Duration::from_millis(250);
const REOPEN_POLL_SLICE: Duration = Duration::from_millis(25);

/// `E_FAIL`: the code this backend reports for a failure that has no
/// WASAPI HRESULT of its own — a panicking render callback, a wait API
/// refusing the buffer event handle. The taxonomy maps it to
/// [`StreamErrorKind::BackendSpecific`], which ends the stream without
/// the device-invalidation reopen campaign.
const E_FAIL: i32 = 0x8000_4005_u32 as i32;

pub(crate) struct WasapiOutputBackend;

/// Why WASAPI could not open or start the default output.
///
/// Built on the caller's thread or on the stream thread before its buffer
/// loop runs — never inside the loop, which reports through the `Copy`
/// [`StreamErrorKind`] alone.
#[derive(Debug)]
pub enum WasapiOutputError {
    /// The operating system refused to spawn the stream thread.
    SpawnStreamThread(std::io::Error),
    /// The stream thread ended before it answered the open.
    ExitedBeforeNegotiating,
    /// The stream thread was gone when the start was sent.
    ExitedBeforeStart,
    /// The stream thread ended before it answered the start.
    ExitedBeforeStartingStream,
    /// A required borrowed interface was unexpectedly absent.
    InvalidLease,
    /// `CoInitializeEx` refused the stream thread.
    ComInitialize(windows::core::HRESULT),
    /// `CreateEventW` refused the buffer event.
    CreateEvent(ComCause),
    /// `SetEventHandle` refused the buffer event.
    SetEventHandle(ComCause),
    /// `GetBufferSize` failed.
    GetBufferSize(ComCause),
    /// `GetService(IAudioRenderClient)` failed.
    GetRenderClient(ComCause),
    /// The silent pre-fill could not acquire the buffer.
    PrefillGetBuffer(ComCause),
    /// The silent pre-fill could not release the buffer.
    PrefillReleaseBuffer(ComCause),
    /// `Start` refused the stream.
    Play(ComCause),
    /// The device enumerator could not be created.
    DeviceEnumerator(ComCause),
    /// No default render endpoint exists.
    NoDefaultDevice(ComCause),
    /// The requested output device ID was not found or is inactive.
    RequestedDeviceNotFound,
    /// The format and mode ladder found nothing the endpoint accepts.
    Negotiation(NegotiationError),
    /// Negotiation succeeded without leaving an initialised client.
    NegotiationWithoutClient,
}

impl core::fmt::Display for WasapiOutputError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::SpawnStreamThread(error) => {
                write!(f, "Failed to spawn the WASAPI stream thread: {error}")
            }
            Self::ExitedBeforeNegotiating => {
                f.write_str("The WASAPI stream thread exited before negotiating a stream")
            }
            Self::ExitedBeforeStart => {
                f.write_str("The WASAPI stream thread exited before starting")
            }
            Self::ExitedBeforeStartingStream => {
                f.write_str("The WASAPI stream thread exited before starting the stream")
            }
            Self::InvalidLease => f.write_str("The WASAPI interface lease was invalid"),
            Self::ComInitialize(hr) => write!(f, "CoInitializeEx failed: {hr:?}"),
            Self::CreateEvent(cause) => write!(f, "CreateEventW failed: {cause}"),
            Self::SetEventHandle(cause) => write!(f, "SetEventHandle failed: {cause}"),
            Self::GetBufferSize(cause) => write!(f, "GetBufferSize failed: {cause}"),
            Self::GetRenderClient(cause) => {
                write!(f, "GetService(IAudioRenderClient) failed: {cause}")
            }
            Self::PrefillGetBuffer(cause) => write!(f, "Pre-fill GetBuffer failed: {cause}"),
            Self::PrefillReleaseBuffer(cause) => {
                write!(f, "Pre-fill ReleaseBuffer failed: {cause}")
            }
            Self::Play(cause) => write!(f, "Failed to play stream: {cause}"),
            Self::DeviceEnumerator(cause) => {
                write!(f, "Failed to reach the audio device enumerator: {cause}")
            }
            Self::NoDefaultDevice(cause) => {
                write!(f, "No default audio output device found ({cause})")
            }
            Self::RequestedDeviceNotFound => {
                f.write_str("Requested audio output device was not found")
            }
            Self::Negotiation(error) => write!(f, "{error}"),
            Self::NegotiationWithoutClient => {
                f.write_str("Negotiation reported success without an initialized client")
            }
        }
    }
}

impl std::error::Error for WasapiOutputError {}

/// The text of a failed COM call, read where the call failed.
///
/// A `windows::core::Error` prints through the error-info object the failing
/// call left on its thread, and that object is read with COM calls. The
/// stream thread uninitialises COM when it exits, which happens before any
/// caller prints an open failure, so the text is read on the stream thread
/// while COM is still initialised there and carried as text.
#[derive(Debug)]
pub struct ComCause(String);

impl ComCause {
    pub(super) fn of(error: &windows::core::Error) -> Self {
        Self(error.to_string())
    }
}

impl core::fmt::Display for ComCause {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Why the negotiation ladder ended without a stream.
#[derive(Debug)]
pub struct NegotiationError(NegotiationFailure);

impl core::fmt::Display for NegotiationError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match &self.0 {
            NegotiationFailure::Fatal { hresult } => write!(
                f,
                "The audio endpoint cannot be negotiated with (HRESULT {hresult:#010X}: {:?})",
                stream_error_kind_for_hresult(*hresult)
            ),
            NegotiationFailure::Exhausted { refusals } => {
                f.write_str("Every offered stream format was refused by the device:")?;
                for refusal in refusals {
                    write!(
                        f,
                        " [{:?}/{:?} {:#010X}]",
                        refusal.source, refusal.stage, refusal.hresult
                    )?;
                }
                Ok(())
            }
        }
    }
}

enum StartMessage {
    Start {
        render: RenderFn,
        on_error: StreamErrorFn,
        ack: Sender<Result<(), WasapiOutputError>>,
    },
    Abort,
}

pub(crate) struct WasapiOpenOutput {
    negotiated: NegotiatedOutput,
    start_tx: Sender<StartMessage>,
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

pub(crate) struct WasapiStream {
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

impl OutputBackend for WasapiOutputBackend {
    type Open = WasapiOpenOutput;

    fn open_default_output(
        request: DeviceOpenRequest,
    ) -> Result<WasapiOpenOutput, OutputDeviceError> {
        let stop = Arc::new(AtomicBool::new(false));
        let (start_tx, start_rx) = mpsc::channel();
        let (negotiated_tx, negotiated_rx) = mpsc::channel();

        let thread_stop = Arc::clone(&stop);
        let join = thread::Builder::new()
            .name("sourdaw-wasapi-output".to_string())
            .spawn(move || stream_thread_main(request, thread_stop, negotiated_tx, start_rx))
            .map_err(WasapiOutputError::SpawnStreamThread)?;

        match negotiated_rx.recv() {
            Ok(Ok(negotiated)) => Ok(WasapiOpenOutput {
                negotiated,
                start_tx,
                stop,
                join: Some(join),
            }),
            Ok(Err(error)) => {
                let _ = join.join();
                Err(error)
            }
            Err(_) => {
                let _ = join.join();
                Err(WasapiOutputError::ExitedBeforeNegotiating)
            }
        }
    }

    fn open_output_by_id(
        device_id: &str,
        mut request: DeviceOpenRequest,
    ) -> Result<WasapiOpenOutput, OutputOpenByIdError> {
        request.requested_output_device = Some(RequestedAudioDevice {
            id: device_id.to_string(),
            name: None,
        });
        Self::open_default_output(request).map_err(|error| match error {
            WasapiOutputError::RequestedDeviceNotFound => OutputOpenByIdError::Missing,
            other => OutputOpenByIdError::Failed(other),
        })
    }

    fn enumerate_outputs() -> Vec<AudioDeviceDescriptor> {
        devices::enumerate_wasapi_devices(eRender)
    }
}

impl OpenOutput for WasapiOpenOutput {
    type Stream = WasapiStream;

    fn negotiated(&self) -> NegotiatedOutput {
        self.negotiated.clone()
    }

    fn start(
        mut self,
        render: RenderFn,
        on_error: StreamErrorFn,
    ) -> Result<WasapiStream, OutputDeviceError> {
        let (ack_tx, ack_rx) = mpsc::channel();
        self.start_tx
            .send(StartMessage::Start {
                render,
                on_error,
                ack: ack_tx,
            })
            .map_err(|_| WasapiOutputError::ExitedBeforeStart)?;

        match ack_rx.recv() {
            Ok(Ok(())) => Ok(WasapiStream {
                stop: Arc::clone(&self.stop),
                // Taking the handle disarms this Open's Drop: the running
                // stream now owns the thread.
                join: self.join.take(),
            }),
            Ok(Err(error)) => Err(error),
            Err(_) => Err(WasapiOutputError::ExitedBeforeStartingStream),
        }
    }
}

impl Drop for WasapiOpenOutput {
    fn drop(&mut self) {
        // Only a never-started open still owns the thread here; a started
        // one handed its join to the stream.
        if let Some(join) = self.join.take() {
            self.stop.store(true, Ordering::Release);
            let _ = self.start_tx.send(StartMessage::Abort);
            let _ = join.join();
        }
    }
}

impl Drop for WasapiStream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

/// Per-process COM initialization scope for the stream thread.
struct ComGuard;

impl ComGuard {
    fn initialize() -> Result<Self, WasapiOutputError> {
        // S_FALSE (already initialized on this thread) is success here.
        // SAFETY: the reserved argument is `None` (null), as the API requires,
        // and nothing else is passed; the matching `CoUninitialize` runs only
        // from this guard's `Drop`, on the same thread, after a success.
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr.is_err() {
            return Err(WasapiOutputError::ComInitialize(hr));
        }
        Ok(Self)
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        // SAFETY: a `ComGuard` exists only after `CoInitializeEx` succeeded
        // (S_OK or S_FALSE, both of which need this balancing call), and it
        // is a local of `stream_thread_main`, so this runs on that same
        // thread, after the later-declared stream runtime has released its
        // COM objects.
        unsafe { CoUninitialize() };
    }
}

/// MMCSS "Pro Audio" registration scope for the stream thread: the OS
/// scheduling class every Windows DAW runs its render thread in. Without
/// it the event-driven loop competes at default priority and misses
/// periods under ordinary desktop load. Registration is control-side,
/// before any buffer is served; a refusal degrades — time-critical
/// priority, then default — and is reported on the same channel as the
/// negotiated-plan report, never treated as a hard failure.
struct MmcssGuard(Option<HANDLE>);

impl MmcssGuard {
    fn register() -> Self {
        let mut task_index = 0u32;
        // SAFETY: `w!` yields a static NUL-terminated UTF-16 task name, and
        // `task_index` is a live, aligned `u32` the call may write.
        match unsafe { AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut task_index) } {
            Ok(task) => Self(Some(task)),
            Err(avrt_error) => {
                // SAFETY: `GetCurrentThread` takes nothing and returns this
                // thread's pseudo-handle, which needs no closing.
                let current_thread = unsafe { GetCurrentThread() };
                // SAFETY: `current_thread` is the calling thread's valid
                // pseudo-handle, and the priority is a defined constant.
                match unsafe { SetThreadPriority(current_thread, THREAD_PRIORITY_TIME_CRITICAL) } {
                    Ok(()) => eprintln!(
                        "[Engine] MMCSS Pro Audio registration refused ({avrt_error}); \
                         running the stream thread at time-critical priority instead"
                    ),
                    Err(priority_error) => eprintln!(
                        "[Engine] MMCSS Pro Audio registration refused ({avrt_error}) and \
                         SetThreadPriority refused ({priority_error}); the stream thread \
                         runs at default priority"
                    ),
                }
                Self(None)
            }
        }
    }
}

impl Drop for MmcssGuard {
    fn drop(&mut self) {
        if let Some(task) = self.0.take() {
            // SAFETY: `task` is the handle a successful
            // `AvSetMmThreadCharacteristicsW` returned in `register`, taken
            // out so it is reverted once, and this guard is a local of
            // `stream_thread_main`, so the revert runs on the registering
            // thread as the API requires.
            let _ = unsafe { AvRevertMmThreadCharacteristics(task) };
        }
    }
}

/// An owned Win32 event handle.
struct EventHandle(HANDLE);

impl EventHandle {
    fn create() -> Result<Self, WasapiOutputError> {
        // SAFETY: no security attributes (`None`) and a null name are both
        // documented as valid; the call reads no memory of ours.
        let handle = unsafe { CreateEventW(None, false, false, PCWSTR::null()) }
            .map_err(|error| WasapiOutputError::CreateEvent(ComCause::of(&error)))?;
        Ok(Self(handle))
    }
}

impl Drop for EventHandle {
    fn drop(&mut self) {
        // SAFETY: `self.0` is the handle `CreateEventW` returned in `create`;
        // this owner never copies it out and closes it exactly once, here.
        let _ = unsafe { CloseHandle(self.0) };
    }
}

/// One owned `WAVEFORMATEX(TENSIBLE)` blob plus the facts the engine and
/// the buffer loop need from it.
#[derive(Clone)]
struct DeviceFormat {
    bytes: Vec<u8>,
    layout: SampleLayout,
    rate: u32,
    channels: u16,
}

impl DeviceFormat {
    fn as_wave_format(&self) -> *const WAVEFORMATEX {
        self.bytes.as_ptr().cast::<WAVEFORMATEX>()
    }

    fn bytes_per_sample(&self) -> usize {
        match self.layout {
            SampleLayout::F32 => 4,
            SampleLayout::I16 => 2,
        }
    }
}

/// Build the extensible blob for one of the engine's own ladder rungs.
fn engine_format_blob(layout: SampleLayout, rate: u32, channels: u16) -> DeviceFormat {
    let bits: u16 = match layout {
        SampleLayout::F32 => 32,
        SampleLayout::I16 => 16,
    };
    let block_align = channels * (bits / 8);
    let extensible = WAVEFORMATEXTENSIBLE {
        Format: WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_TAG_EXTENSIBLE,
            nChannels: channels,
            nSamplesPerSec: rate,
            nAvgBytesPerSec: rate * u32::from(block_align),
            nBlockAlign: block_align,
            wBitsPerSample: bits,
            cbSize: 22,
        },
        Samples: WAVEFORMATEXTENSIBLE_0 {
            wValidBitsPerSample: bits,
        },
        dwChannelMask: channel_mask(channels),
        SubFormat: match layout {
            SampleLayout::F32 => KSDATAFORMAT_SUBTYPE_IEEE_FLOAT,
            SampleLayout::I16 => KSDATAFORMAT_SUBTYPE_PCM,
        },
    };
    // SAFETY: the pointer is to the live local `extensible`, read for exactly
    // its own size; `WAVEFORMATEXTENSIBLE` is `repr(C, packed(1))` with no
    // padding, so every byte is initialised, `u8` has no alignment need, and
    // the slice is copied out by `to_vec` while `extensible` is still alive.
    let bytes = unsafe {
        std::slice::from_raw_parts(
            (&extensible as *const WAVEFORMATEXTENSIBLE).cast::<u8>(),
            std::mem::size_of::<WAVEFORMATEXTENSIBLE>(),
        )
    }
    .to_vec();
    DeviceFormat {
        bytes,
        layout,
        rate,
        channels,
    }
}

/// The standard speaker masks for the common layouts; a plain low-bit
/// fill for anything wider, which the audio engine accepts for any
/// configuration.
fn channel_mask(channels: u16) -> u32 {
    match channels {
        1 => 0x4, // SPEAKER_FRONT_CENTER
        2 => 0x3, // FRONT_LEFT | FRONT_RIGHT
        _ => (1u32 << channels.min(31)) - 1,
    }
}

/// Copy the device-owned mix format into an owned blob and classify it.
///
/// Returns the blob (always — its rate and channel count seed the ladder
/// even when its layout is not renderable) and the parsed report.
///
/// # Safety
/// `raw` must point to a live, initialised `WAVEFORMATEX` followed by its
/// `cbSize` extension bytes, readable for the duration of the call — the
/// block `IAudioClient::GetMixFormat` returns, before `CoTaskMemFree`.
unsafe fn parse_mix_format(raw: *const WAVEFORMATEX) -> (Vec<u8>, MixFormatReport) {
    // SAFETY: the `# Safety` contract makes `raw` a readable, initialised
    // `WAVEFORMATEX`; `read_unaligned` needs no alignment.
    let header = unsafe { std::ptr::read_unaligned(raw) };
    let total_len = std::mem::size_of::<WAVEFORMATEX>() + usize::from(header.cbSize);
    // SAFETY: the `# Safety` contract makes the header plus its `cbSize`
    // extension bytes — exactly `total_len` — readable and initialised for the
    // call; `u8` has no alignment need, and `to_vec` copies them out at once.
    let bytes = unsafe { std::slice::from_raw_parts(raw.cast::<u8>(), total_len) }.to_vec();

    let renderable = match header.wFormatTag {
        WAVE_FORMAT_TAG_IEEE_FLOAT if header.wBitsPerSample == 32 => Some(SampleLayout::F32),
        WAVE_FORMAT_TAG_PCM if header.wBitsPerSample == 16 => Some(SampleLayout::I16),
        WAVE_FORMAT_TAG_EXTENSIBLE if total_len >= std::mem::size_of::<WAVEFORMATEXTENSIBLE>() => {
            // SAFETY: this arm runs only when `total_len` covers a whole
            // `WAVEFORMATEXTENSIBLE`, and the `# Safety` contract makes those
            // `total_len` bytes readable and initialised; `read_unaligned`
            // needs no alignment.
            let extensible =
                unsafe { std::ptr::read_unaligned(raw.cast::<WAVEFORMATEXTENSIBLE>()) };
            // Copies, not references: the struct is packed, and a reference
            // to an unaligned field is undefined behavior (E0793).
            // SAFETY: every variant of the `Samples` union is a `u16`, so
            // reading it as `wValidBitsPerSample` is valid for any bits the
            // device wrote; the read is a by-value copy, never a reference.
            let valid_bits = unsafe { extensible.Samples.wValidBitsPerSample };
            let sub_format = { extensible.SubFormat };
            if sub_format == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && header.wBitsPerSample == 32 {
                Some(SampleLayout::F32)
            } else if sub_format == KSDATAFORMAT_SUBTYPE_PCM
                && header.wBitsPerSample == 16
                && valid_bits == 16
            {
                Some(SampleLayout::I16)
            } else {
                None
            }
        }
        _ => None,
    };

    (
        bytes,
        MixFormatReport {
            rate: header.nSamplesPerSec,
            channels: header.nChannels,
            renderable,
        },
    )
}

fn hresult_of(error: &windows::core::Error) -> i32 {
    error.code().0
}

/// A stream that `Initialize` (or `InitializeSharedAudioStream`) has
/// accepted, before the event handle and render client are attached.
struct InitializedClient {
    client: IAudioClient,
    format: DeviceFormat,
    exclusive: bool,
}

/// The live counterpart of the policy's negotiation seam: each call is
/// the corresponding WASAPI method on a fresh `IAudioClient` activation —
/// fresh because `Initialize` is one-shot per client instance and a
/// refused instance must not be reused.
struct LiveNegotiation {
    device: IMMDevice,
    mix_blob: Option<Vec<u8>>,
    mix_report: Option<MixFormatReport>,
    initialized: Option<InitializedClient>,
}

impl LiveNegotiation {
    fn new(device: IMMDevice) -> Self {
        Self {
            device,
            mix_blob: None,
            mix_report: None,
            initialized: None,
        }
    }

    fn activate_client(&self) -> Result<IAudioClient, i32> {
        // SAFETY: `self.device` is a live `IMMDevice`, used only on the
        // COM-initialised stream thread that obtained it (`open_stream_runtime`);
        // no activation parameters are passed, which the API permits.
        unsafe { self.device.Activate::<IAudioClient>(CLSCTX_ALL, None) }
            .map_err(|error| hresult_of(&error))
    }

    fn format_for(&self, candidate: &FormatCandidate) -> Result<DeviceFormat, i32> {
        match candidate.source {
            CandidateSource::DeviceMix => {
                let bytes = self
                    .mix_blob
                    .clone()
                    .ok_or(policy::AUDCLNT_E_UNSUPPORTED_FORMAT)?;
                Ok(DeviceFormat {
                    bytes,
                    layout: candidate.spec.layout,
                    rate: candidate.spec.rate,
                    channels: candidate.spec.channels,
                })
            }
            CandidateSource::EngineF32 | CandidateSource::EngineI16 => Ok(engine_format_blob(
                candidate.spec.layout,
                candidate.spec.rate,
                candidate.spec.channels,
            )),
        }
    }
}

impl DeviceNegotiation for LiveNegotiation {
    fn mix_format(&mut self) -> Result<MixFormatReport, i32> {
        if let Some(report) = self.mix_report {
            return Ok(report);
        }
        let client = self.activate_client()?;
        // SAFETY: `client` is a live `IAudioClient` just activated on this
        // COM-initialised stream thread; the call takes no pointer of ours.
        let raw = unsafe { client.GetMixFormat() }.map_err(|error| hresult_of(&error))?;
        // SAFETY: on success `GetMixFormat` returns a `CoTaskMemAlloc`ed
        // `WAVEFORMATEX` plus its `cbSize` extension, not yet freed — exactly
        // `parse_mix_format`'s `# Safety` contract.
        let (bytes, report) = unsafe { parse_mix_format(raw) };
        // SAFETY: `raw` is the `CoTaskMemAlloc`ed block `GetMixFormat` handed
        // over, freed once here after `parse_mix_format` copied what it needs;
        // nothing reads it afterwards.
        unsafe { CoTaskMemFree(Some(raw.cast())) };
        self.mix_blob = Some(bytes);
        self.mix_report = Some(report);
        Ok(report)
    }

    fn shared_engine_periods(
        &mut self,
        candidate: &FormatCandidate,
    ) -> Result<SharedEnginePeriods, i32> {
        let format = self.format_for(candidate)?;
        let client = self.activate_client()?;
        let client3: IAudioClient3 = client.cast().map_err(|error| hresult_of(&error))?;
        let mut periods = SharedEnginePeriods {
            default: 0,
            fundamental: 0,
            min: 0,
            max: 0,
        };
        // SAFETY: `client3` is a live interface on this COM-initialised stream
        // thread; `format.as_wave_format()` points at `format`'s owned blob — a
        // complete `WAVEFORMATEX` plus its `cbSize` extension (see
        // `DeviceFormat`), byte-aligned as the packed struct needs — alive for
        // the call; the four outputs are live, aligned `u32`s.
        unsafe {
            client3.GetSharedModeEnginePeriod(
                format.as_wave_format(),
                &mut periods.default,
                &mut periods.fundamental,
                &mut periods.min,
                &mut periods.max,
            )
        }
        .map_err(|error| hresult_of(&error))?;
        Ok(periods)
    }

    fn init_shared_low_latency(
        &mut self,
        candidate: &FormatCandidate,
        period_frames: u32,
    ) -> Result<(), i32> {
        let format = self.format_for(candidate)?;
        let client = self.activate_client()?;
        let client3: IAudioClient3 = client.cast().map_err(|error| hresult_of(&error))?;
        // SAFETY: `client3` is a live interface on this COM-initialised stream
        // thread; the format pointer is `format`'s owned, complete blob, alive
        // for the call (the API copies what it keeps), and no session GUID is
        // passed, which the API permits.
        unsafe {
            client3.InitializeSharedAudioStream(
                AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                period_frames,
                format.as_wave_format(),
                None,
            )
        }
        .map_err(|error| hresult_of(&error))?;
        self.initialized = Some(InitializedClient {
            client,
            format,
            exclusive: false,
        });
        Ok(())
    }

    fn init_shared_default(&mut self, candidate: &FormatCandidate) -> Result<(), i32> {
        let format = self.format_for(candidate)?;
        let client = self.activate_client()?;
        // The engine rungs offer a non-mix format, which shared mode
        // refuses without the system converter. Plain `Initialize` is the
        // only shared init that may carry these flags, which is why the
        // ladder routes converting rungs here.
        let mut stream_flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
        if policy::shared_mode_needs_autoconvert(candidate) {
            stream_flags |=
                AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        }
        // SAFETY: `client` is a live interface on this COM-initialised stream
        // thread; the format pointer is `format`'s owned, complete blob, alive
        // for the call (the API copies what it keeps), and no session GUID is
        // passed, which the API permits.
        unsafe {
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                stream_flags,
                0,
                0,
                format.as_wave_format(),
                None,
            )
        }
        .map_err(|error| hresult_of(&error))?;
        self.initialized = Some(InitializedClient {
            client,
            format,
            exclusive: false,
        });
        Ok(())
    }

    fn init_exclusive(&mut self, candidate: &FormatCandidate) -> Result<(), i32> {
        let format = self.format_for(candidate)?;
        let probe = self.activate_client()?;

        let mut default_period_hns: i64 = 0;
        let mut minimum_period_hns: i64 = 0;
        // SAFETY: `probe` is a live interface on this COM-initialised stream
        // thread, and both outputs are live, aligned `i64` locals.
        unsafe {
            probe.GetDevicePeriod(Some(&mut default_period_hns), Some(&mut minimum_period_hns))
        }
        .map_err(|error| hresult_of(&error))?;

        // Exclusive is the explicit lowest-latency opt-in: the claim is at
        // the device's minimum period, not its default. A refusal confined
        // to the period falls back to the default period once, reported on
        // the plan-report channel.
        match self.init_exclusive_at_period(&format, minimum_period_hns) {
            Ok(client) => {
                self.initialized = Some(InitializedClient {
                    client,
                    format,
                    exclusive: true,
                });
                Ok(())
            }
            Err(hresult)
                if !policy::is_fatal_negotiation_hresult(hresult)
                    && minimum_period_hns != default_period_hns =>
            {
                eprintln!(
                    "[Engine] Exclusive minimum period refused (HRESULT {hresult:#010X}); \
                     retrying at the default device period"
                );
                let client = self.init_exclusive_at_period(&format, default_period_hns)?;
                self.initialized = Some(InitializedClient {
                    client,
                    format,
                    exclusive: true,
                });
                Ok(())
            }
            Err(hresult) => Err(hresult),
        }
    }
}

impl LiveNegotiation {
    /// One exclusive `Initialize` attempt at a period, with the documented
    /// `AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED` realignment retry: read the
    /// aligned buffer size, convert it back to a period, and retry once on
    /// a fresh client (a refused Initialize consumes the instance).
    fn init_exclusive_at_period(
        &self,
        format: &DeviceFormat,
        period_hns: i64,
    ) -> Result<IAudioClient, i32> {
        // Event-driven exclusive requires equal buffer duration and period.
        let attempt = |client: &IAudioClient, period_hns: i64| -> Result<(), i32> {
            // SAFETY: `client` is a live interface on this COM-initialised
            // stream thread; the format pointer is `format`'s owned, complete
            // blob, alive for the call (the API copies what it keeps), and no
            // session GUID is passed, which the API permits.
            unsafe {
                client.Initialize(
                    AUDCLNT_SHAREMODE_EXCLUSIVE,
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    period_hns,
                    period_hns,
                    format.as_wave_format(),
                    None,
                )
            }
            .map_err(|error| hresult_of(&error))
        };

        let client = self.activate_client()?;
        match attempt(&client, period_hns) {
            Ok(()) => Ok(client),
            Err(hresult) if hresult == policy::AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED => {
                // SAFETY: `client` is a live interface on this COM-initialised
                // stream thread; the call takes no pointer of ours.
                let aligned_frames =
                    unsafe { client.GetBufferSize() }.map_err(|error| hresult_of(&error))?;
                let aligned_period_hns = ((10_000_000.0 * f64::from(aligned_frames)
                    / f64::from(format.rate))
                    + 0.5) as i64;
                let fresh = self.activate_client()?;
                attempt(&fresh, aligned_period_hns)?;
                Ok(fresh)
            }
            Err(hresult) => Err(hresult),
        }
    }
}

// The optional clock-only permit admits one service at a time. A replacement
// stream renders undated while it retries; a driver that never returns cannot
// strand an unbounded number of owners in optional COM calls or Release.
static CLOCK_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
const CLOCK_SAMPLE_INTERVAL: Duration = Duration::from_millis(2);

struct ClockAdmission;

impl ClockAdmission {
    fn try_acquire() -> Option<Self> {
        CLOCK_IN_FLIGHT
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for ClockAdmission {
    fn drop(&mut self) {
        CLOCK_IN_FLIGHT.store(false, Ordering::Release);
    }
}

struct LeaseState {
    started: AtomicBool,
    retired: AtomicBool,
}

// The owner keeps the counted COM references and event alive until this lease
// is dropped. Both threads enter the process MTA; COM permits direct interface
// pointers within that apartment. No reference is acquired or released here.
struct RenderLease {
    client: *mut core::ffi::c_void,
    render_client: *mut core::ffi::c_void,
    event: HANDLE,
    state: Arc<LeaseState>,
}

// SAFETY: the pointers remain owned by the MTA owner through retirement, and
// the recipient initializes the same MTA before accessing them. Only that owner
// releases the interfaces, after the renderer signals retirement.
unsafe impl Send for RenderLease {}

impl RenderLease {
    fn client(&self) -> Option<&IAudioClient> {
        // SAFETY: the owner retains its reference until this lease retires;
        // the borrowed wrapper neither AddRefs nor Releases it.
        unsafe { IAudioClient::from_raw_borrowed(&self.client) }
    }

    fn render_client(&self) -> Option<&IAudioRenderClient> {
        // SAFETY: as above, with the owner's render service reference.
        unsafe { IAudioRenderClient::from_raw_borrowed(&self.render_client) }
    }
}

impl Drop for RenderLease {
    fn drop(&mut self) {
        self.state.retired.store(true, Ordering::Release);
    }
}

// The render lease may outlive a panic on this thread. Wait for its retirement
// before releasing any referenced COM object, including during unwinding.
struct OwnerResources {
    _render_client: IAudioRenderClient,
    client: IAudioClient,
    _event: EventHandle,
    state: Arc<LeaseState>,
}

impl Drop for OwnerResources {
    fn drop(&mut self) {
        while !self.state.retired.load(Ordering::Acquire) {
            thread::sleep(CLOCK_SAMPLE_INTERVAL);
        }
        // Fields drop in declaration order: render service, client, event.
    }
}

/// A fully attached stream; COM interfaces remain owned by the MTA owner.
struct StreamRuntime {
    lease: RenderLease,
    format: DeviceFormat,
    buffer_frames: u32,
    supported_buffer_size_range: Option<BufferSizeRange>,
    device_id: Option<String>,
    device_name: Option<String>,
    exclusive: bool,
    scratch: Vec<f32>,
    submitted_frames: Arc<AtomicU64>,
    clock: ClockConsumer,
    context: StreamContext,
}

enum LoopExit {
    Stopped,
    Error(i32),
}

impl StreamRuntime {
    fn start(&mut self) -> Result<(), WasapiOutputError> {
        // One silent period before Start: an exclusive stream otherwise
        // plays whatever the DMA buffer held, and a shared one opens on an
        // underrun. SILENT zero-fills on release, so the returned pointer
        // is never written.
        // SAFETY: `render_client` is a live interface on this COM-initialised
        // stream thread; the returned pointer is discarded unread.
        unsafe {
            self.lease
                .render_client()
                .ok_or(WasapiOutputError::InvalidLease)?
                .GetBuffer(self.buffer_frames)
        }
        .map_err(|error| WasapiOutputError::PrefillGetBuffer(ComCause::of(&error)))?;
        // SAFETY: as above; this releases the same frame count the `GetBuffer`
        // above just acquired, and nothing wrote through its pointer.
        unsafe {
            self.lease
                .render_client()
                .ok_or(WasapiOutputError::InvalidLease)?
                .ReleaseBuffer(self.buffer_frames, AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)
        }
        .map_err(|error| WasapiOutputError::PrefillReleaseBuffer(ComCause::of(&error)))?;
        self.submitted_frames
            .store(u64::from(self.buffer_frames), Ordering::Release);
        // SAFETY: `client` is a live, initialised interface on this
        // COM-initialised stream thread; the call takes no pointer of ours.
        unsafe {
            self.lease
                .client()
                .ok_or(WasapiOutputError::InvalidLease)?
                .Start()
        }
        .map_err(|error| WasapiOutputError::Play(ComCause::of(&error)))?;
        self.lease.state.started.store(true, Ordering::Release);
        Ok(())
    }

    fn negotiated(&self) -> NegotiatedOutput {
        NegotiatedOutput {
            sample_rate: self.format.rate as f32,
            channels: usize::from(self.format.channels),
            granted_buffer_frames: Some(self.buffer_frames as usize),
            supported_buffer_size_range: self.supported_buffer_size_range,
            device_id: self.device_id.clone(),
            device_name: self.device_name.clone(),
            fallback_notice: None,
            supported_sample_rates: crate::device::collect_supported_sample_rates(
                &[],
                Some(self.format.rate),
            ),
        }
    }

    /// How many frames this wakeup may write. Shared mode fills whatever
    /// the engine has consumed; event-driven exclusive owns the whole
    /// buffer each period.
    fn writable_frames(&self) -> Result<u32, i32> {
        if self.exclusive {
            return Ok(self.buffer_frames);
        }
        // SAFETY: `client` is a live, initialised interface on this
        // COM-initialised stream thread; the call takes no pointer of ours.
        let padding = unsafe { self.lease.client().ok_or(E_FAIL)?.GetCurrentPadding() }
            .map_err(|error| hresult_of(&error))?;
        Ok(self.buffer_frames.saturating_sub(padding))
    }

    /// A control-rate liveliness probe for a stream whose event has gone
    /// silent: any client call surfaces `AUDCLNT_E_DEVICE_INVALIDATED`.
    fn health_probe(&self) -> Result<(), i32> {
        // SAFETY: `client` is a live, initialised interface on this
        // COM-initialised stream thread; the call takes no pointer of ours.
        unsafe { self.lease.client().ok_or(E_FAIL)?.GetCurrentPadding() }
            .map(|_| ())
            .map_err(|error| hresult_of(&error))
    }

    /// The event-driven buffer loop.
    ///
    /// RT LAW — this loop and the render callback it invokes run on the
    /// audio path: they allocate nothing, lock nothing, and block on
    /// nothing but the WASAPI buffer event itself. The scratch buffer is
    /// preallocated at attach time; the sample conversion writes in place;
    /// every error exits the loop so that negotiation and recovery — the
    /// things that do allocate — happen control-side, outside it.
    fn run_buffer_loop(&mut self, stop: &AtomicBool, render: &mut RenderFn) -> LoopExit {
        let channels = usize::from(self.format.channels);
        loop {
            if stop.load(Ordering::Acquire) {
                return LoopExit::Stopped;
            }

            // SAFETY: the owner retains the event until the render lease
            // retires; this call touches no memory of ours.
            let wait = unsafe { WaitForSingleObject(self.lease.event, EVENT_WAIT_SLICE_MS) };
            if wait == WAIT_TIMEOUT {
                // A healthy stream signals every period; silence this long
                // means the device may be gone. Probe so a dead endpoint
                // reports as an HRESULT instead of an eternal quiet loop.
                if let Err(hresult) = self.health_probe() {
                    return LoopExit::Error(hresult);
                }
                continue;
            }
            if wait != WAIT_OBJECT_0 {
                // WAIT_FAILED / WAIT_ABANDONED are handle or programming
                // faults, not a vanished device: report backend-specific
                // and end the stream without the reopen campaign.
                return LoopExit::Error(E_FAIL);
            }

            let frames = match self.writable_frames() {
                Ok(frames) => frames.min(self.buffer_frames),
                Err(hresult) => return LoopExit::Error(hresult),
            };
            if frames == 0 {
                continue;
            }

            let mut transaction = LiveBufferTransaction {
                runtime: self,
                render,
                buffer: std::ptr::null_mut(),
                channels,
            };
            if let Err(hresult) = run_buffer_transaction(&mut transaction, frames) {
                return LoopExit::Error(hresult);
            }
        }
    }
}

struct LiveBufferTransaction<'a> {
    runtime: &'a mut StreamRuntime,
    render: &'a mut RenderFn,
    buffer: *mut u8,
    channels: usize,
}

impl BufferTransaction for LiveBufferTransaction<'_> {
    type Error = i32;
    fn acquire(&mut self, frames: u32) -> Result<(), Self::Error> {
        // SAFETY: `render_client` is a live interface on this
        // COM-initialised stream thread; the call takes no pointer of ours,
        // and `frames` is at most what `writable_frames` reported free.
        let buffer = match unsafe {
            self.runtime
                .lease
                .render_client()
                .ok_or(E_FAIL)?
                .GetBuffer(frames)
        } {
            Ok(buffer) => buffer,
            Err(error) => return Err(hresult_of(&error)),
        };
        self.buffer = buffer;
        Ok(())
    }
    fn clock(&mut self) -> (&mut ClockConsumer, StreamContext) {
        (&mut self.runtime.clock, self.runtime.context)
    }
    fn fill(
        &mut self,
        frames: u32,
        presentation_end: Option<PresentationTime>,
    ) -> Result<(), Self::Error> {
        let samples = frames as usize * self.channels;
        let channels = self.channels;
        let buffer = self.buffer;
        let interleaved = &mut self.runtime.scratch[..samples];
        // A panicking render callback must end the stream audibly —
        // through the error path and its taxonomy — not by silently
        // killing this thread while the engine believes audio flows.
        // The cursor's separate settled latency slot retains its existing
        // unavailable value; recording carries its dated device-clock edge.
        if catch_unwind(AssertUnwindSafe(|| {
            (self.render)(
                &mut *interleaved,
                channels,
                OutputTiming {
                    output_path_frames: 0,
                    presentation_end,
                },
            )
        }))
        .is_err()
        {
            return Err(E_FAIL);
        }

        match self.runtime.format.layout {
            // SAFETY: the source is `interleaved`, `samples` initialised
            // `f32`s, so `samples * 4` readable bytes. The destination is
            // the `GetBuffer(frames)` area, valid for `frames * nBlockAlign`
            // bytes until `ReleaseBuffer`; an F32 format has `nBlockAlign`
            // equal to `channels * 4` (set so in `engine_format_blob`, and
            // required of a 32-bit float mix format by `WAVEFORMATEX`), so
            // the `samples * 4` bytes written fit. The scratch `Vec` and the
            // device buffer are separate allocations, and `u8` copies need
            // no alignment.
            SampleLayout::F32 => unsafe {
                std::ptr::copy_nonoverlapping(
                    interleaved.as_ptr().cast::<u8>(),
                    buffer,
                    samples * self.runtime.format.bytes_per_sample(),
                );
            },
            SampleLayout::I16 => {
                let out = buffer.cast::<i16>();
                for (index, sample) in interleaved.iter().enumerate() {
                    let value = (sample.clamp(-1.0, 1.0) * f32::from(i16::MAX)) as i16;
                    // SAFETY: `interleaved` is `scratch[..samples]` with
                    // `samples = frames * channels`, so `index < samples`.
                    // The `GetBuffer(frames)` area spans `frames *
                    // nBlockAlign` bytes, and a 16-bit PCM format has
                    // `nBlockAlign` equal to `channels * 2` (set so in
                    // `engine_format_blob`, and required of 16-bit PCM by
                    // `WAVEFORMATEX`), i.e. `samples` `i16`s, so the
                    // offset stays inside that one allocation.
                    let slot = unsafe { out.add(index) };
                    // SAFETY: `slot` is inside the `GetBuffer` area, which
                    // is valid for writes of `samples` `i16`s until the
                    // `ReleaseBuffer` below and which nothing else accesses
                    // meanwhile. WASAPI documents no alignment for that
                    // pointer, and `write_unaligned` requires none.
                    unsafe { slot.write_unaligned(value) };
                }
            }
        }

        Ok(())
    }
    fn release(&mut self, frames: u32) -> Result<(), Self::Error> {
        // SAFETY: `render_client` is a live interface on this
        // COM-initialised stream thread; this releases exactly the
        // `frames` the `GetBuffer` above acquired, and `buffer` is not
        // touched after it.
        if let Err(error) = unsafe {
            self.runtime
                .lease
                .render_client()
                .ok_or(E_FAIL)?
                .ReleaseBuffer(frames, 0)
        } {
            return Err(hresult_of(&error));
        }
        let committed = self.runtime.submitted_frames.load(Ordering::Relaxed);
        self.runtime.submitted_frames.store(
            committed.saturating_add(u64::from(frames)),
            Ordering::Release,
        );
        Ok(())
    }
}

impl Drop for StreamRuntime {
    fn drop(&mut self) {
        if let Some(client) = self.lease.client() {
            // SAFETY: the owner keeps this interface alive until the lease
            // retires, and the render thread remains in the same MTA here.
            let _ = unsafe { client.Stop() };
        }
    }
}

/// Negotiate on a dedicated owner so all services and the client are released
/// on the thread that acquired them. The render thread only borrows them.
fn open_stream_runtime(
    request: &DeviceOpenRequest,
    epoch: u64,
) -> Result<StreamRuntime, WasapiOutputError> {
    let request = request.clone();
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .name("sourdaw-wasapi-owner".to_string())
        .spawn(move || owner_thread(request, epoch, tx))
        .map_err(WasapiOutputError::SpawnStreamThread)?;
    rx.recv()
        .unwrap_or(Err(WasapiOutputError::ExitedBeforeNegotiating))
}

fn owner_thread(
    request: DeviceOpenRequest,
    epoch: u64,
    tx: Sender<Result<StreamRuntime, WasapiOutputError>>,
) {
    let _com = match ComGuard::initialize() {
        Ok(com) => com,
        Err(error) => {
            let _ = tx.send(Err(error));
            return;
        }
    };
    let (owner, runtime, producer) = match attach_owned_stream(&request, epoch) {
        Ok(value) => value,
        Err(error) => {
            let _ = tx.send(Err(error));
            return;
        }
    };
    let runtime_period = Duration::from_secs_f64(
        f64::from(runtime.buffer_frames) / f64::from(runtime.format.rate) / 2.0,
    )
    .clamp(Duration::from_millis(1), Duration::from_millis(5));
    if tx.send(Ok(runtime)).is_err() {
        return;
    }
    sample_clock(&owner, producer, runtime_period);
}

fn attach_owned_stream(
    request: &DeviceOpenRequest,
    epoch: u64,
) -> Result<(OwnerResources, StreamRuntime, ClockProducer), WasapiOutputError> {
    // Declared first so every failure after SetEventHandle drops the client
    // before closing the event it may still signal.
    let event = EventHandle::create()?;
    // SAFETY: the caller has initialized COM in the MTA, with no outer object.
    let enumerator: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .map_err(|error| WasapiOutputError::DeviceEnumerator(ComCause::of(&error)))?;
    let (device, device_id, device_name) =
        devices::resolve_output_device(&enumerator, request.requested_output_device.as_ref())?;
    let mut negotiation = LiveNegotiation::new(device);
    let plan = negotiate_windows_stream(
        &mut negotiation,
        request.exclusive,
        request.force_default_period,
        request.requested_buffer_frames,
        request.preferred_sample_rate,
    )
    .map_err(|failure| WasapiOutputError::Negotiation(NegotiationError(failure)))?;
    let supported_buffer_size_range =
        policy::supported_buffer_size_range_from_periods(plan.supported_periods);
    report_negotiated_plan(&plan);
    let initialized = negotiation
        .initialized
        .take()
        .ok_or(WasapiOutputError::NegotiationWithoutClient)?;
    // SAFETY: client and event are live; the owner retains the event until
    // after it releases the client.
    unsafe { initialized.client.SetEventHandle(event.0) }
        .map_err(|error| WasapiOutputError::SetEventHandle(ComCause::of(&error)))?;
    // SAFETY: initialized client is live in the current apartment.
    let buffer_frames = unsafe { initialized.client.GetBufferSize() }
        .map_err(|error| WasapiOutputError::GetBufferSize(ComCause::of(&error)))?;
    // SAFETY: initialized client is live; the service is released here on the
    // same thread as this acquisition and the client release.
    let render_client = unsafe { initialized.client.GetService::<IAudioRenderClient>() }
        .map_err(|error| WasapiOutputError::GetRenderClient(ComCause::of(&error)))?;
    let state = Arc::new(LeaseState {
        started: AtomicBool::new(false),
        retired: AtomicBool::new(false),
    });
    let context = StreamContext {
        epoch,
        exclusive: initialized.exclusive,
        sample_rate: initialized.format.rate,
        buffer_frames,
    };
    let submitted_frames = Arc::new(AtomicU64::new(0));
    let (producer, clock) = clock_pair(context, Arc::clone(&submitted_frames));
    let scratch = vec![0.0; buffer_frames as usize * usize::from(initialized.format.channels)];
    let lease = RenderLease {
        client: Interface::as_raw(&initialized.client),
        render_client: Interface::as_raw(&render_client),
        event: event.0,
        state: Arc::clone(&state),
    };
    let owner = OwnerResources {
        _render_client: render_client,
        client: initialized.client,
        _event: event,
        state,
    };
    let runtime = StreamRuntime {
        lease,
        format: initialized.format,
        buffer_frames,
        supported_buffer_size_range,
        device_id,
        device_name,
        exclusive: initialized.exclusive,
        scratch,
        submitted_frames,
        clock,
        context,
    };
    Ok((owner, runtime, producer))
}

fn sample_clock(owner: &OwnerResources, mut producer: ClockProducer, sample_interval: Duration) {
    while !owner.state.started.load(Ordering::Acquire) {
        if owner.state.retired.load(Ordering::Acquire) {
            return;
        }
        thread::sleep(sample_interval);
    }
    // Keep admission while the optional service is alive, including its
    // Release, to bound a stuck setup, sample or driver release to one owner.
    while !owner.state.retired.load(Ordering::Acquire) {
        let Some(_admission) = ClockAdmission::try_acquire() else {
            thread::sleep(REOPEN_POLL_SLICE);
            continue;
        };
        // SAFETY: the initialized client belongs to this MTA owner and the
        // returned service is dropped on this same thread before the client.
        let clock = match unsafe { owner.client.GetService::<IAudioClock>() } {
            Ok(clock) => clock,
            Err(_) => {
                thread::sleep(REOPEN_POLL_SLICE);
                continue;
            }
        };
        // SAFETY: clock is live and owned by this thread. Frequency and position
        // use compatible units in both shared and exclusive mode, not frames/s.
        let frequency = match unsafe { clock.GetFrequency() } {
            Ok(value) if value > 0 => value,
            _ => {
                thread::sleep(REOPEN_POLL_SLICE);
                continue;
            }
        };
        while !owner.state.retired.load(Ordering::Acquire) {
            producer.sample(|| {
                let mut position = 0u64;
                // SAFETY: the live service belongs to this thread; position is
                // writable and the unused QPC output may be null. S_FALSE is a
                // degraded reading and is intentionally withheld.
                let status = unsafe {
                    (Interface::vtable(&clock).GetPosition)(
                        Interface::as_raw(&clock),
                        &mut position,
                        std::ptr::null_mut(),
                    )
                };
                if status == S_OK {
                    Some(ClockPosition {
                        position,
                        frequency,
                    })
                } else {
                    None
                }
            });
            thread::sleep(sample_interval);
        }
        return;
    }
}

/// The native-side diagnostics line for which path this stream actually
/// runs on — IAudioClient3 low-latency vs plain shared vs Exclusive — plus
/// every recorded refusal and any exclusive-claim degrade. Control-side only,
/// never in the buffer loop.
fn report_negotiated_plan(plan: &NegotiatedPlan) {
    let path = match plan.path {
        WindowsStreamPath::Exclusive => "WASAPI Exclusive".to_string(),
        WindowsStreamPath::SharedLowLatency { period_frames } => {
            format!("IAudioClient3 shared low-latency, {period_frames}-frame period")
        }
        WindowsStreamPath::SharedDefaultPeriod => {
            "shared default period (IAudioClient3 negotiation unavailable or bypassed)".to_string()
        }
    };
    eprintln!(
        "[Engine] Windows audio path: {path}; format {:?} {} Hz {} ch",
        plan.format.spec.layout, plan.format.spec.rate, plan.format.spec.channels
    );
    for refusal in &plan.refusals {
        eprintln!(
            "[Engine] Windows audio negotiation refusal: {:?} at {:?} (HRESULT {:#010X})",
            refusal.source, refusal.stage, refusal.hresult
        );
    }
    if let Some(hresult) = plan.exclusive_degraded {
        eprintln!(
            "[Engine] Exclusive claim refused (HRESULT {hresult:#010X}); degraded to the shared path"
        );
    }
}

/// The stream thread: negotiate, answer the open, run the buffer loop,
/// and recover control-side when the device is invalidated mid-stream.
fn stream_thread_main(
    request: DeviceOpenRequest,
    stop: Arc<AtomicBool>,
    negotiated_tx: Sender<Result<NegotiatedOutput, WasapiOutputError>>,
    start_rx: Receiver<StartMessage>,
) {
    let _com = match ComGuard::initialize() {
        Ok(guard) => guard,
        Err(error) => {
            let _ = negotiated_tx.send(Err(error));
            return;
        }
    };
    let _mmcss = MmcssGuard::register();

    let mut runtime = match open_stream_runtime(&request, 1) {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = negotiated_tx.send(Err(error));
            return;
        }
    };

    if negotiated_tx.send(Ok(runtime.negotiated())).is_err() {
        return;
    }

    let (mut render, mut on_error) = match start_rx.recv() {
        Ok(StartMessage::Start {
            render,
            on_error,
            ack,
        }) => match runtime.start() {
            Ok(()) => {
                let _ = ack.send(Ok(()));
                (render, on_error)
            }
            Err(error) => {
                let _ = ack.send(Err(error));
                return;
            }
        },
        Ok(StartMessage::Abort) | Err(_) => return,
    };

    let original_rate = runtime.negotiated().sample_rate;

    loop {
        match runtime.run_buffer_loop(&stop, &mut render) {
            LoopExit::Stopped => return,
            LoopExit::Error(hresult) => {
                let kind = stream_error_kind_for_hresult(hresult);
                on_error(kind);
                if kind != StreamErrorKind::DeviceNotAvailable {
                    // Not a vanished device: the stream is over, the engine
                    // session above survives and has been told why.
                    return;
                }

                // Control-side re-negotiation (AUDCLNT_E_DEVICE_INVALIDATED
                // family): the engine session — scheduler, graph, the render
                // callback itself — stays alive; only the device stack below
                // it is rebuilt, against whatever the default endpoint now
                // is. All of this allocates freely: we are outside the
                // buffer loop.
                let next_epoch = runtime.context.epoch.saturating_add(1);
                drop(runtime);
                match reopen_after_invalidation(&request, &stop, original_rate, next_epoch) {
                    ReopenOutcome::Reopened(new_runtime) => {
                        runtime = *new_runtime;
                        on_error(StreamErrorKind::DeviceChanged);
                    }
                    ReopenOutcome::RateChanged => {
                        // The new endpoint runs at a different rate; resuming
                        // would replay the whole session at the wrong speed.
                        // Report and end the stream; the engine session and
                        // its diagnostics survive.
                        on_error(StreamErrorKind::StreamInvalidated);
                        return;
                    }
                    ReopenOutcome::Stopped | ReopenOutcome::Gone => return,
                }
            }
        }
    }
}

enum ReopenOutcome {
    Reopened(Box<StreamRuntime>),
    RateChanged,
    Stopped,
    Gone,
}

fn reopen_after_invalidation(
    request: &DeviceOpenRequest,
    stop: &AtomicBool,
    original_rate: f32,
    epoch: u64,
) -> ReopenOutcome {
    let mut recovery_request = request.clone();
    recovery_request.requested_output_device = None;
    for _ in 0..REOPEN_ATTEMPTS {
        if stop.load(Ordering::Acquire) {
            return ReopenOutcome::Stopped;
        }
        match open_stream_runtime(&recovery_request, epoch) {
            Ok(mut runtime) => {
                if (runtime.negotiated().sample_rate - original_rate).abs() > f32::EPSILON {
                    return ReopenOutcome::RateChanged;
                }
                if runtime.start().is_err() {
                    if sleep_between_reopen_attempts(stop) {
                        return ReopenOutcome::Stopped;
                    }
                    continue;
                }
                return ReopenOutcome::Reopened(Box::new(runtime));
            }
            Err(_) => {
                if sleep_between_reopen_attempts(stop) {
                    return ReopenOutcome::Stopped;
                }
            }
        }
    }
    ReopenOutcome::Gone
}

/// One reopen pause, slept in stop-checkable slices: teardown during
/// recovery must return promptly, not after a whole interval. Returns
/// whether the stop flag was raised while waiting.
fn sleep_between_reopen_attempts(stop: &AtomicBool) -> bool {
    let slices = REOPEN_INTERVAL.as_millis() / REOPEN_POLL_SLICE.as_millis();
    for _ in 0..slices {
        if stop.load(Ordering::Acquire) {
            return true;
        }
        thread::sleep(REOPEN_POLL_SLICE);
    }
    stop.load(Ordering::Acquire)
}

#[cfg(test)]
mod tests {
    use super::{NegotiationError, WasapiOutputError, E_FAIL};
    use crate::device::wasapi::policy::{
        CandidateSource, FormatRefusal, NegotiationFailure, NegotiationStage,
    };

    /// The open and start messages, pinned exactly: they reach the renderer
    /// as the engine-start failure text.
    #[test]
    fn wasapi_output_errors_print_their_messages() {
        let cases = [
            (
                WasapiOutputError::ExitedBeforeNegotiating,
                "The WASAPI stream thread exited before negotiating a stream".to_string(),
            ),
            (
                WasapiOutputError::ExitedBeforeStart,
                "The WASAPI stream thread exited before starting".to_string(),
            ),
            (
                WasapiOutputError::ExitedBeforeStartingStream,
                "The WASAPI stream thread exited before starting the stream".to_string(),
            ),
            (
                WasapiOutputError::NegotiationWithoutClient,
                "Negotiation reported success without an initialized client".to_string(),
            ),
            (
                WasapiOutputError::Negotiation(NegotiationError(NegotiationFailure::Fatal {
                    hresult: E_FAIL,
                })),
                "The audio endpoint cannot be negotiated with (HRESULT 0x80004005: \
                 BackendSpecific)"
                    .to_string(),
            ),
            (
                WasapiOutputError::Negotiation(NegotiationError(NegotiationFailure::Exhausted {
                    refusals: vec![FormatRefusal {
                        source: CandidateSource::EngineF32,
                        stage: NegotiationStage::ExclusiveClaim,
                        hresult: E_FAIL,
                    }],
                })),
                "Every offered stream format was refused by the device: \
                 [EngineF32/ExclusiveClaim 0x80004005]"
                    .to_string(),
            ),
        ];
        for (error, message) in cases {
            assert_eq!(error.to_string(), message);
        }
    }
}
