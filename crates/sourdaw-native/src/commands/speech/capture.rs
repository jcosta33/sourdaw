use super::errors::CaptureError;
use super::sensitive::{SensitiveCaptureBuffer, SensitiveCaptureSlots};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, AtomicUsize, Ordering};
use std::sync::Arc;

// ── Internal helpers ────────────────────────────────────────────────────

/// The CPAL error kinds a capture failure is reported as, in the order the
/// error callback publishes them. That callback runs on the stream's own
/// thread, so it may publish nothing but an index into this table; the
/// control thread turns the index back into a message once the stream is
/// dropped. `ErrorKind` is `#[non_exhaustive]`, so a kind this table does not
/// name still fails the capture, only without its detail.
pub(crate) const CAPTURE_FAILURE_KINDS: &[cpal::ErrorKind] = &[
    cpal::ErrorKind::DeviceBusy,
    cpal::ErrorKind::DeviceChanged,
    cpal::ErrorKind::DeviceNotAvailable,
    cpal::ErrorKind::HostUnavailable,
    cpal::ErrorKind::InvalidInput,
    cpal::ErrorKind::PermissionDenied,
    cpal::ErrorKind::RealtimeDenied,
    cpal::ErrorKind::ResourceExhausted,
    cpal::ErrorKind::StreamInvalidated,
    cpal::ErrorKind::UnsupportedConfig,
    cpal::ErrorKind::UnsupportedOperation,
    cpal::ErrorKind::Xrun,
    cpal::ErrorKind::BackendError,
    cpal::ErrorKind::Other,
];

/// Published codes are one-based so this one can mean "no kind published",
/// which a reader must be able to tell apart from the table's first entry.
pub(crate) const NO_CAPTURE_FAILURE: u8 = 0;

pub(crate) fn capture_failure_code(kind: cpal::ErrorKind) -> u8 {
    CAPTURE_FAILURE_KINDS
        .iter()
        .position(|known| *known == kind)
        .and_then(|index| u8::try_from(index + 1).ok())
        .unwrap_or(u8::MAX)
}

pub(crate) fn capture_failure_kind(code: u8) -> Option<cpal::ErrorKind> {
    code.checked_sub(1)
        .and_then(|index| CAPTURE_FAILURE_KINDS.get(usize::from(index)))
        .copied()
}

pub(crate) fn cpal_runtime_failure_callback(
    stream_failed: Arc<AtomicBool>,
    failure_code: Arc<AtomicU8>,
) -> impl FnMut(cpal::Error) + Send + 'static {
    move |error| {
        // CPAL calls this on the stream's own thread, so an atomic store is
        // the only thing it may do: composing the message belongs to the
        // control thread, after the stream is dropped. The first failure
        // keeps the kind, because later ones are consequences of it.
        let _ = failure_code.compare_exchange(
            NO_CAPTURE_FAILURE,
            capture_failure_code(error.kind()),
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
        stream_failed.store(true, Ordering::SeqCst);
    }
}

/// A fixed-capacity single-producer single-consumer queue of microphone
/// samples. Samples live as `f32` bits in atomic slots, so the producer half
/// publishes from the OS audio thread without waiting on the control thread,
/// and the slots are erased once both halves have dropped.
pub(crate) struct CaptureRing {
    storage: SensitiveCaptureSlots<Box<[AtomicU32]>>,
    published: AtomicUsize,
    consumed: AtomicUsize,
}

impl CaptureRing {
    pub(crate) fn slots(&self) -> &[AtomicU32] {
        &self.storage.0
    }
}

/// The write half, owned by the CPAL data callback.
pub(crate) struct CaptureProducer(pub(crate) Arc<CaptureRing>);

/// The read half, owned by the control thread.
pub(crate) struct CaptureConsumer(pub(crate) Arc<CaptureRing>);

/// Allocates every slot the capture bound needs, so neither half ever
/// allocates again and no sample outlives the last half unerased.
pub(crate) fn capture_ring(capacity: usize) -> (CaptureProducer, CaptureConsumer) {
    let ring = Arc::new(CaptureRing {
        storage: SensitiveCaptureSlots((0..capacity).map(|_| AtomicU32::new(0)).collect()),
        published: AtomicUsize::new(0),
        consumed: AtomicUsize::new(0),
    });
    (CaptureProducer(Arc::clone(&ring)), CaptureConsumer(ring))
}

impl CaptureProducer {
    /// The whole of what the CPAL data callback does: copy into slots that
    /// already exist and abandon whatever does not fit. Returns how many
    /// samples were accepted. Nothing here waits for the control thread or
    /// grows storage, which is what the OS audio thread requires of it.
    pub(crate) fn push_partial(&mut self, data: &[f32]) -> usize {
        let ring = &*self.0;
        let published = ring.published.load(Ordering::Relaxed);
        let free = ring.slots().len() - (published - ring.consumed.load(Ordering::Acquire));
        let accepted = data.len().min(free);
        for (offset, sample) in data.iter().take(accepted).enumerate() {
            let slot = &ring.slots()[(published + offset) % ring.slots().len()];
            slot.store(sample.to_bits(), Ordering::Relaxed);
        }
        ring.published
            .store(published + accepted, Ordering::Release);
        accepted
    }
}

impl CaptureConsumer {
    /// Appends up to `limit` published samples, oldest first, and returns
    /// their slots to the producer.
    pub(crate) fn drain_into(&mut self, out: &mut Vec<f32>, limit: usize) {
        let ring = &*self.0;
        let consumed = ring.consumed.load(Ordering::Relaxed);
        let taken = (ring.published.load(Ordering::Acquire) - consumed).min(limit);
        for offset in 0..taken {
            let slot = &ring.slots()[(consumed + offset) % ring.slots().len()];
            out.push(f32::from_bits(slot.load(Ordering::Relaxed)));
        }
        ring.consumed.store(consumed + taken, Ordering::Release);
    }
}

/// Moves what the callback published into the owned capture buffer, stopping
/// at the capture bound so its preallocated storage never grows. The control
/// thread is the only side that runs this.
pub(crate) fn drain_capture_ring(
    captured_rx: &mut CaptureConsumer,
    buffer: &mut SensitiveCaptureBuffer,
    capacity: usize,
) {
    let room = capacity.saturating_sub(buffer.0.len());
    captured_rx.drain_into(&mut buffer.0, room);
}

/// Record audio from the default input device until the stop flag is set
/// or 15 seconds elapse. Returns (samples, sample_rate, channels).
pub(crate) fn record_mic(stop: &AtomicBool) -> Result<(Vec<f32>, u32, u16), CaptureError> {
    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or(CaptureError::NoMicrophone)?;

    let config = device
        .default_input_config()
        .map_err(CaptureError::Config)?;

    let sample_rate = config.sample_rate();
    let channels = config.channels();
    let capacity = sample_rate as usize * 15 * channels as usize;
    // The ring carries the whole capture bound, so a drain the OS deschedules
    // costs no sample this session would have kept: the callback is refused
    // only once the 15 seconds are already in hand. Both halves unwind with
    // this frame, and the last of them to drop erases every slot.
    let (mut captured_tx, mut captured_rx) = capture_ring(capacity);
    let mut buffer = SensitiveCaptureBuffer(Vec::with_capacity(capacity));
    let stream_failed = Arc::new(AtomicBool::new(false));
    let failure_code = Arc::new(AtomicU8::new(NO_CAPTURE_FAILURE));

    let stream = device
        .build_input_stream(
            config.into(),
            move |data: &[f32], _: &cpal::InputCallbackInfo| {
                captured_tx.push_partial(data);
            },
            cpal_runtime_failure_callback(stream_failed.clone(), failure_code.clone()),
            None,
        )
        .map_err(CaptureError::BuildStream)?;

    stream.play().map_err(CaptureError::Play)?;

    // Poll the stop flag every 50ms, up to 15 seconds
    let max_iters = 15_000 / 50;
    for _ in 0..max_iters {
        if stop.load(Ordering::SeqCst) || stream_failed.load(Ordering::SeqCst) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
        drain_capture_ring(&mut captured_rx, &mut buffer, capacity);
    }

    drop(stream);
    drain_capture_ring(&mut captured_rx, &mut buffer, capacity);

    let samples = finish_capture_after_stream_status(buffer, &stream_failed, &failure_code)?;

    Ok((samples, sample_rate, channels))
}

/// CPAL's error callback is authoritative: do not extract a partial capture
/// after it fired. Dropping the owned buffer on this error path zeroizes its
/// contents before the dictation worker can resample or transcribe anything,
/// and a stream that died after `play()` reaches the worker as an error
/// rather than as a successful silent recording.
pub(crate) fn finish_capture_after_stream_status(
    mut buffer: SensitiveCaptureBuffer,
    stream_failed: &AtomicBool,
    failure_code: &AtomicU8,
) -> Result<Vec<f32>, CaptureError> {
    if stream_failed.load(Ordering::SeqCst) {
        return Err(CaptureError::StreamFailed(capture_failure_kind(
            failure_code.load(Ordering::SeqCst),
        )));
    }

    Ok(std::mem::take(&mut buffer.0))
}
