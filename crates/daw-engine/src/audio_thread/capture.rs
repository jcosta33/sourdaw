use super::{
    reclaim_retired, spawn_worker_error, AudioThreadError, AudioWorker, MAX_CALLBACK_FRAMES,
    RETIREMENT_RECLAIMER_POLL_INTERVAL,
};
use crate::capture::{capture_ring, CaptureRingReader, CaptureShape};
use crate::device::{
    CaptureFn, InputBackend, InputOpenRefusal, InputOpenRequest, OpenInput, RequestedAudioDevice,
    StreamErrorFn,
};
use crate::engine_events::{EngineEvent, StreamErrorKind};
use crate::retrospective::RetrospectiveWriter;
use rtrb::{Consumer, Producer};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
#[cfg(test)]
use std::sync::mpsc::Receiver;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread;

/// Hands a take's completion service to the capture reclaimer worker.
type CaptureServiceSender = Sender<Box<dyn CaptureCompletionService>>;

/// Completion work for one native take, visited only off the audio callbacks.
/// Implementations retain pending work on contention and must never reenter the
/// engine from `engine_stopped`, which can run while its owner holds its lock.
pub trait CaptureCompletionService: Send {
    fn service(&mut self) -> CaptureServiceProgress;
    fn engine_stopped(&mut self);
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CaptureServiceProgress {
    Pending,
    Complete,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CaptureFirstInput {
    pub position_frames: u64,
    pub frames: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CapturePeriodSnapshot {
    pub opened: bool,
    pub first_served: Option<CaptureFirstInput>,
    pub failure: Option<StreamErrorKind>,
    pub closed: bool,
}

#[derive(Debug)]
struct CapturePeriodState {
    opened: AtomicBool,
    monitored: AtomicBool,
    first_position: AtomicU64,
    first_frames: AtomicUsize,
    owner_failure: AtomicU8,
    runtime_failure: AtomicU8,
    closed: AtomicBool,
}

/// Identity and independently published witnesses for one input open period.
/// Clones preserve identity; a reopened input receives a fresh observation.
#[derive(Clone, Debug)]
pub struct CapturePeriodObservation(Arc<CapturePeriodState>);

impl CapturePeriodObservation {
    pub(crate) fn new() -> Self {
        Self(Arc::new(CapturePeriodState {
            opened: AtomicBool::new(false),
            monitored: AtomicBool::new(false),
            first_position: AtomicU64::new(0),
            first_frames: AtomicUsize::new(0),
            owner_failure: AtomicU8::new(0),
            runtime_failure: AtomicU8::new(0),
            closed: AtomicBool::new(false),
        }))
    }

    pub(crate) fn same_period(&self, expected: &Self) -> bool {
        Arc::ptr_eq(&self.0, &expected.0)
    }

    pub(crate) fn monitor_ready(&self) -> bool {
        self.0.monitored.load(Ordering::Acquire)
    }

    /// Each field has its own producer and publication. This is a bounded
    /// observation, not an atomic transaction over the whole period.
    pub fn snapshot(&self) -> CapturePeriodSnapshot {
        let frames = self.0.first_frames.load(Ordering::Acquire);
        CapturePeriodSnapshot {
            opened: self.0.opened.load(Ordering::Acquire),
            first_served: (frames != 0).then(|| CaptureFirstInput {
                position_frames: self.0.first_position.load(Ordering::Relaxed),
                frames,
            }),
            failure: StreamErrorKind::from_slot(self.0.owner_failure.load(Ordering::Acquire))
                .or_else(|| {
                    StreamErrorKind::from_slot(self.0.runtime_failure.load(Ordering::Acquire))
                }),
            closed: self.0.closed.load(Ordering::Acquire),
        }
    }

    fn opened(&self) {
        self.0.opened.store(true, Ordering::Release);
    }

    pub(super) fn refused(&self, kind: StreamErrorKind) {
        self.0
            .owner_failure
            .store(kind.to_slot(), Ordering::Release);
    }

    pub(super) fn runtime_failed(&self, kind: StreamErrorKind) {
        if !matches!(kind, StreamErrorKind::Xrun | StreamErrorKind::DeviceChanged) {
            self.0
                .runtime_failure
                .store(kind.to_slot(), Ordering::Release);
        }
    }

    pub(super) fn first_served(&self, position_frames: u64, frames: usize) {
        // Only the one renderer writes this period's first-input witness.
        if frames != 0 && self.0.first_frames.load(Ordering::Relaxed) == 0 {
            self.0
                .first_position
                .store(position_frames, Ordering::Relaxed);
            self.0.first_frames.store(frames, Ordering::Release);
        }
    }

    pub(super) fn closed(&self) {
        self.0.closed.store(true, Ordering::Release);
    }
}

pub(super) struct CaptureServiceAdoption {
    pub(super) sender: CaptureServiceSender,
    // Device-backed workers stop with the output callback. A detached fixture
    // has no callback and owns its worker shutdown here instead.
    pub(super) detached_shutdown: Option<Sender<()>>,
}

impl Drop for CaptureServiceAdoption {
    fn drop(&mut self) {
        if let Some(shutdown) = self.detached_shutdown.take() {
            let _ = shutdown.send(());
        }
    }
}

pub(crate) struct CapturePeriod {
    pub events: Producer<EngineEvent>,
    pub latency: Arc<AtomicUsize>,
    pub refusal: Arc<AtomicU8>,
    pub retrospective: RetrospectiveWriter,
    pub revoked: Arc<AtomicBool>,
    pub observation: CapturePeriodObservation,
}

/// This worker owns only capture buffers and bounded native take services.
/// Plugin destructors remain on their separate reclaimer, so one cannot stall
/// capture completion. Adoption occurs on the control thread, never on RT.
pub(super) fn spawn_capture_feed_reclaimer(
    mut retired: Consumer<CaptureFeed>,
) -> Result<(Sender<()>, CaptureServiceSender), AudioThreadError> {
    let (shutdown_tx, shutdown_rx) = mpsc::channel();
    let (adopt_tx, adopt_rx) = mpsc::channel::<Box<dyn CaptureCompletionService>>();
    thread::Builder::new()
        .name("sourdaw-capture-reclaimer".to_string())
        .spawn(move || {
            let mut services: Vec<Box<dyn CaptureCompletionService>> = Vec::new();
            loop {
                services.extend(adopt_rx.try_iter());
                while let Ok(feed) = retired.pop() {
                    reclaim_retired(feed);
                }
                let mut index = 0;
                while index < services.len() {
                    let result = catch_unwind(AssertUnwindSafe(|| services[index].service()));
                    match result {
                        Ok(CaptureServiceProgress::Pending) => index += 1,
                        Ok(CaptureServiceProgress::Complete) => {
                            reclaim_retired(services.swap_remove(index));
                        }
                        Err(_) => {
                            let mut service = services.swap_remove(index);
                            let _ = catch_unwind(AssertUnwindSafe(|| service.engine_stopped()));
                            reclaim_retired(service);
                        }
                    }
                }
                match shutdown_rx.recv_timeout(RETIREMENT_RECLAIMER_POLL_INTERVAL) {
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => {
                        services.extend(adopt_rx.try_iter());
                        for mut service in services {
                            let _ = catch_unwind(AssertUnwindSafe(|| service.engine_stopped()));
                            reclaim_retired(service);
                        }
                        while let Ok(feed) = retired.pop() {
                            reclaim_retired(feed);
                        }
                        break;
                    }
                    Err(RecvTimeoutError::Timeout) => {}
                }
            }
        })
        .map_err(spawn_worker_error(AudioWorker::CaptureReclaimer))?;
    Ok((shutdown_tx, adopt_tx))
}

/// The capture ring's reader plus every buffer the render callback needs to
/// turn a device's interleaved block into the engine's stereo pair.
///
/// It exists as one value because it travels as one: the reader has to reach
/// a renderer the output stream already owns, and a lock is not open to the
/// callback, so the whole feed crosses ownership slots in a triple buffer. Every
/// buffer here is allocated where the feed is built — on the thread that opens
/// the stream — because the callback that uses them may allocate nothing.
pub(crate) struct CaptureFeed {
    pub(super) reader: CaptureRingReader,
    pub(super) monitor_reader: Option<CaptureRingReader>,
    /// One render chunk of the device's own interleaved layout.
    interleaved: Box<[f32]>,
    pub(super) left: Box<[f32; MAX_CALLBACK_FRAMES]>,
    pub(super) right: Box<[f32; MAX_CALLBACK_FRAMES]>,
    /// The input device's channel count, which is not the output device's.
    channels: usize,
    pub(super) active: Option<Arc<AtomicBool>>,
    /// Independent of owner readiness: a delayed open cannot undo revocation.
    pub(super) revoked: Option<Arc<AtomicBool>>,
    pub(super) period: Option<CapturePeriodObservation>,
    #[cfg(test)]
    pub(super) publication_gate: Option<FeedPublicationGate>,
    #[cfg(test)]
    pub(super) drop_notice: Option<CaptureFeedDropNotice>,
}

#[cfg(test)]
pub(super) struct FeedPublicationGate {
    pub(super) reached: Sender<()>,
    pub(super) proceed: Receiver<()>,
}

#[cfg(test)]
pub(super) struct CaptureFeedDropNotice(pub(super) Sender<thread::ThreadId>);

#[cfg(test)]
impl Drop for CaptureFeedDropNotice {
    fn drop(&mut self) {
        let _ = self.0.send(thread::current().id());
    }
}

impl CaptureFeed {
    pub(super) fn new(reader: CaptureRingReader, channels: usize) -> Self {
        // Stood up the way `CaptureShape` stands its own lanes up, so a
        // defensive zero cannot reach the deinterleave as a division by zero.
        let channels = channels.max(1);
        Self {
            reader,
            monitor_reader: None,
            interleaved: vec![0.0f32; MAX_CALLBACK_FRAMES * channels].into_boxed_slice(),
            left: Box::new([0.0f32; MAX_CALLBACK_FRAMES]),
            right: Box::new([0.0f32; MAX_CALLBACK_FRAMES]),
            channels,
            active: None,
            revoked: None,
            period: None,
            #[cfg(test)]
            publication_gate: None,
            #[cfg(test)]
            drop_notice: None,
        }
    }

    /// Serve `frames` of captured audio into the deinterleaved pair, or leave
    /// both silent and report that this chunk has none.
    ///
    /// A mono device duplicates its one channel into both sides — the
    /// conventional treatment of a mono source on a stereo recorder, and what
    /// keeps a single-input interface from recording a take that only exists
    /// on the left. A device carrying more than two channels contributes its
    /// first two: the engine opens the default input, and its stereo front is
    /// what a record feed means.
    #[inline]
    pub(super) fn serve(&mut self, frames: usize) -> bool {
        if !self
            .reader
            .read_into(&mut self.interleaved[..frames * self.channels])
        {
            self.left[..frames].fill(0.0);
            self.right[..frames].fill(0.0);
            return false;
        }
        self.deinterleave(frames);
        true
    }

    pub(super) fn serve_monitor(&mut self, frames: usize) -> bool {
        let Some(reader) = &mut self.monitor_reader else {
            return false;
        };
        if !reader.read_monitor_into(&mut self.interleaved[..frames * self.channels]) {
            return false;
        }
        self.deinterleave(frames);
        if let Some(period) = &self.period {
            period.0.monitored.store(true, Ordering::Release);
        }
        true
    }

    fn deinterleave(&mut self, frames: usize) {
        for (index, frame) in self.interleaved[..frames * self.channels]
            .chunks_exact(self.channels)
            .enumerate()
        {
            self.left[index] = frame[0];
            self.right[index] = if self.channels == 1 {
                frame[0]
            } else {
                frame[1]
            };
        }
    }
}

pub(super) type CaptureFeedSender = triple_buffer::Input<Option<CaptureFeed>>;
pub(super) type CaptureFeedReceiver = triple_buffer::Output<Option<CaptureFeed>>;

pub(super) fn capture_feed_channel() -> (CaptureFeedSender, CaptureFeedReceiver) {
    triple_buffer::TripleBuffer::<Option<CaptureFeed>>::default().split()
}

pub(super) fn take_capture_feed(receiver: &mut CaptureFeedReceiver) -> Option<CaptureFeed> {
    receiver.update();
    receiver.output_buffer_mut().take()
}

/// Open the capture side and build the ring it feeds.
///
/// Generic over the backend for the reason the output seam is: the decisions
/// here — which bounds the ring takes, which refusals are named, what the
/// published latency is — have to be provable without a device attached.
///
/// Both figures the ring is built with are ceilings, and deliberately so. The
/// negotiated period is the largest block the device said it may hand back,
/// not the one it runs; the read ceiling is the largest callback the engine
/// accepts anywhere, because the period the render callback is handed belongs
/// to the output device and is not known here. The ring settles on the
/// cadence it observes at runtime, so a ceiling far above the running rate
/// costs capacity and nothing else — no depth, no latency, no shed quantum.
pub(super) fn attach_capture<B: InputBackend>(
    engine_sample_rate: f32,
    requested_input_device: Option<RequestedAudioDevice>,
    on_error: StreamErrorFn,
    input_latency_slot: Arc<AtomicUsize>,
    mut retrospective: RetrospectiveWriter,
) -> Result<(<B::Open as OpenInput>::Stream, CaptureFeed), InputOpenRefusal> {
    // There is one refusal route and it is not the ring: `on_error` is
    // `FnMut`, so once it is handed to `open.start` below it may already be
    // consumed by the backend it was handed to — a stream that failed to
    // build or play drops it along with everything else the failed attempt
    // owned, with no way to call it back. An open refusal here holds the
    // callback un-consumed, and a start refusal never does, so calling
    // `on_error` from exactly one of those two places would report one
    // refusal shape and silently drop the other. Every refusal instead
    // crosses through `capture_side`'s capture-refusal slot, which needs no
    // callback at all: see its doc.
    let request = InputOpenRequest {
        engine_sample_rate,
        requested_input_device,
    };
    let open_device = match &request.requested_input_device {
        Some(device) => B::open_input_by_id(&device.id, request.clone())?,
        None => B::open_default_input(request.clone())?,
    };
    let open = crate::device::PreparedInput::new(open_device, request)?;
    let negotiated = open.negotiated();
    let shape = CaptureShape {
        input_block_ceiling: negotiated.period_frames,
        output_read_ceiling: MAX_CALLBACK_FRAMES,
        channels: negotiated.channels,
    };
    let (mut writer, reader) = capture_ring(shape, input_latency_slot);
    let (mut monitor, monitor_reader) = capture_ring(shape, Arc::new(AtomicUsize::new(0)));

    // The capture thread's whole job: copy the device's block into the device
    // FIFO and, when retrospective retention is armed, into that ring too.
    // No allocation, no lock, no logging.
    let capture: CaptureFn = Box::new(move |data: &[f32], channels: usize, _source| {
        writer.write_block(data, channels);
        monitor.write_monitor_block(data, channels);
        retrospective.write_block(data, channels);
    });

    // Built here, on the thread that opens the stream, because the render
    // callback that deinterleaves through it may not allocate.
    let mut feed = CaptureFeed::new(reader, negotiated.channels);
    feed.monitor_reader = Some(monitor_reader);

    open.start(capture, on_error).map(|stream| (stream, feed))
}

/// Accept a capture attempt and never fail the engine over it.
///
/// Capture is additive. An engine that refuses to start because the machine
/// has no input device — or because its input device runs at another rate —
/// leaves the musician with no playback either, which is strictly worse than
/// starting without a record feed. So a refusal is named on the way past, the
/// latency slot is left at zero (how the layer above reads "no capture"), and
/// the kind is stored into `capture_refusal_slot` as `kind.to_slot()` — the
/// encoding [`crate::engine_events::StreamErrorKind::from_slot`] decodes.
/// This runs synchronously on the owner thread in both of this function's
/// `Err` branches, which is what lets it report a refusal `attach_capture`
/// cannot: see its doc. [`crate::EngineHandle::drain_engine_events`] is what
/// turns a stored kind into the one `EngineEvent::StreamError` a host
/// observes — never here, and never more than once per refusal.
///
/// Backend start is published before the feed handoff. What the ring costs
/// depends on the block the device turns out to deliver and the slice the
/// render callback turns out to ask for, neither of which is known until
/// audio is flowing, so the reader publishes the figure itself once it
/// settles.
///
/// The feed handoff coalesces completed periods on owner-private storage;
/// it cannot refuse a device open because the renderer has not run yet.
pub(super) fn capture_side<Stream>(
    attempt: Result<(Stream, CaptureFeed), InputOpenRefusal>,
    feed_tx: &mut CaptureFeedSender,
    input_latency_slot: &AtomicUsize,
    capture_refusal_slot: &AtomicU8,
) -> Option<Stream> {
    #[allow(unused_mut)]
    let (stream, mut feed) = match attempt {
        Ok(attached) => attached,
        Err(refusal) => {
            // The owner thread, not the audio thread: reporting costs a
            // stderr lock here and would be forbidden inside the callback.
            eprintln!("[Engine] Audio capture unavailable: {refusal:?}");
            input_latency_slot.store(0, Ordering::Relaxed);
            capture_refusal_slot.store(refusal.stream_error_kind().to_slot(), Ordering::Relaxed);
            return None;
        }
    };

    if let Some(period) = &feed.period {
        period.opened();
    }
    #[cfg(test)]
    if let Some(gate) = feed.publication_gate.take() {
        let _ = gate.reached.send(());
        let _ = gate.proceed.recv();
    }
    // Publishing replaces only an owner-private slot. Multiple completed
    // periods before a render coalesce to the latest feed; superseded boxed
    // buffers are freed by this owner, never by the render callback.
    feed_tx.write(Some(feed));

    Some(stream)
}
