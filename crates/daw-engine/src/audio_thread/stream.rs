#[cfg(test)]
use super::capture::FeedPublicationGate;
use super::capture::{
    attach_capture, capture_feed_channel, capture_side, spawn_capture_feed_reclaimer,
    CaptureCompletionService, CaptureFeedSender, CapturePeriodObservation,
};
#[cfg(any(not(windows), test))]
use super::MAX_CALLBACK_FRAMES;
use super::{AudioThreadError, DeviceRenderer, OwnerCommand, RenderLiveness};
use crate::capture_clock::CaptureClock;
#[cfg(any(not(windows), test))]
use crate::device::BufferSizeRange;
use crate::device::{
    DeviceOpenRequest, InputBackend, NegotiatedOutput, OpenInput, OpenOutput, OutputBackend,
    OutputDeviceFallbackNotice, OutputFallbackReason, OutputOpenByIdError, OutputTiming,
    PlatformInputStream, PlatformOutputBackend, PlatformStream, RenderFn, RequestedAudioDevice,
    StreamErrorFn,
};
use crate::engine_events::{EngineEvent, StreamErrorKind, StreamSide};
use crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot;
use crate::retrospective::RetrospectiveWriter;
use crate::scheduler::{
    AudioScheduler, GraphCommand, GraphProgressSnapshot, MeterSnapshot, RetiredGraphObjects,
    TransportPositionSnapshot,
};
use crate::timeline::TimelineRtDiagnosticsSnapshot;
use rtrb::{Consumer, Producer, RingBuffer};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, OnceLock};
use triple_buffer::Input;

/// The period the engine asks a device for when the device lets it choose.
/// 512 frames is the common professional default (Live, Logic, Reaper all ship
/// a buffer of this order): low enough for playable monitoring latency, high
/// enough that the graph is not woken more often than it can serve.
/// One constant for every backend: the cpal buffer-size negotiation and the
/// Windows shared-period negotiation must not drift apart on this number.
pub(crate) const PREFERRED_BUFFER_FRAMES: u32 = 512;

pub(super) struct StreamWithReclaimerShutdown<Stream>(
    pub(super) Option<Stream>,
    pub(super) Sender<()>,
);

impl<Stream> Drop for StreamWithReclaimerShutdown<Stream> {
    fn drop(&mut self) {
        drop(self.0.take());
        let _ = self.1.send(());
    }
}

/// Pick the period the engine asks the device for, intervening as rarely as it
/// can get away with.
///
/// Asking for a period is not free and not local. On CoreAudio a `Fixed`
/// request writes `kAudioDevicePropertyBufferFrameSize`, which is device-global:
/// it changes the period for every client of that device, it is the same value
/// the user set in Audio MIDI Setup or another DAW, and nothing here restores it
/// afterwards. A DAW that silently rewrites a user-facing device preference has
/// to be paying for it.
///
/// What it buys is bounded. A period above `MAX_CALLBACK_FRAMES` does not
/// overrun anything: the callback chunks its fixed scratch and renders the
/// period in as many chunks as it takes.
///
/// So the engine intervenes on exactly one shape of device: one whose advertised
/// range reaches above the callback's limit *and* can be asked for something at
/// or below it. A device that cannot exceed the limit keeps its preference
/// untouched; a device whose whole range sits above the limit cannot be helped
/// and keeps it too.
#[cfg(any(not(windows), test))]
pub(crate) fn negotiated_buffer_size(supported: &cpal::SupportedBufferSize) -> cpal::BufferSize {
    let cpal::SupportedBufferSize::Range { min, max } = *supported else {
        return cpal::BufferSize::Default;
    };

    let limit = MAX_CALLBACK_FRAMES as cpal::FrameCount;
    if max <= limit || min > limit {
        return cpal::BufferSize::Default;
    }

    cpal::BufferSize::Fixed(super::PREFERRED_BUFFER_FRAMES.clamp(min.max(1), limit))
}

/// The period actually requested for a given stream build.
///
/// `force_default` is the retry path's lever: a `Fixed` request reaches backend
/// code a `Default` request never runs, so a build can fail for the negotiated
/// period alone. `EngineHandle::new` then rebuilds with this set, trading the
/// negotiation for an engine that starts.
#[cfg(any(not(windows), test))]
pub(crate) fn effective_buffer_size(
    supported: &cpal::SupportedBufferSize,
    requested_buffer_frames: Option<usize>,
    force_default: bool,
) -> cpal::BufferSize {
    if force_default {
        return cpal::BufferSize::Default;
    }

    if let Some(requested) = requested_buffer_frames.filter(|&frames| frames > 0) {
        return match *supported {
            cpal::SupportedBufferSize::Range { min, max } => {
                BufferSizeRange::new(min as usize, max as usize, 1)
                    .and_then(|range| range.clamp_request(requested, MAX_CALLBACK_FRAMES))
                    .map_or(cpal::BufferSize::Default, |frames| {
                        cpal::BufferSize::Fixed(frames as cpal::FrameCount)
                    })
            }
            cpal::SupportedBufferSize::Unknown => cpal::BufferSize::Default,
        };
    }

    super::negotiated_buffer_size(supported)
}

#[derive(Default)]
pub(crate) struct AudioThreadOpenConfig {
    pub requested_buffer_frames: Option<usize>,
    pub force_default_buffer: bool,
    pub requested_output_device: Option<RequestedAudioDevice>,
    pub requested_input_device: Option<RequestedAudioDevice>,
    pub preferred_sample_rate: Option<u32>,
}

/// Everything an input open still needs once the output stream is running.
///
/// It is built while the output stream is, because these are the ends that
/// have nowhere else to live: the feed producer's consumer goes into the
/// renderer the output stream owns, and the event producer is this side's
/// half of an SPSC ring the two backends cannot share. The open itself waits
/// for a consumer to ask for it.
pub(super) struct PendingCapture {
    pub(super) capture_event_tx: Option<Producer<EngineEvent>>,
    pub(super) sample_rate: f32,
    pub(super) requested_input_device: Option<RequestedAudioDevice>,
    pub(super) feed_tx: CaptureFeedSender,
    pub(super) input_latency_slot: Arc<AtomicUsize>,
    pub(super) capture_refusal_slot: Arc<AtomicU8>,
    pub(super) output_stream_fault_slot: Arc<AtomicU8>,
    pub(super) retrospective: Option<RetrospectiveWriter>,
    pub(super) active: Arc<AtomicBool>,
    pub(super) revoked: Arc<AtomicBool>,
    pub(super) observation: CapturePeriodObservation,
    #[cfg(test)]
    pub(super) publication_gate: Option<FeedPublicationGate>,
}

/// Open the capture side of an engine whose output stream is already running.
///
/// The order is load-bearing rather than incidental. An output that cannot
/// start is the engine failing, and opening an input device on the way to
/// that failure asks the OS — and on macOS the musician — for microphone
/// access a session that is about to die will never use. Nothing here has to
/// be trusted to keep that order: this runs only from the owner thread's
/// command loop, and that loop exists only once the stream factory returned
/// `Ok`, so an engine that never started has no thread to ask.
///
/// Capture is attempted at all only when the caller asked for it by handing
/// over an event ring of its own — a caller that handed none leaves no
/// [`PendingCapture`] to open.
pub(super) fn open_pending_capture<B: InputBackend>(
    pending: &mut PendingCapture,
) -> Option<<B::Open as OpenInput>::Stream> {
    let events = pending.capture_event_tx.take()?;
    let retrospective = pending.retrospective.take()?;
    let period = pending.observation.clone();
    let mut report_error = stream_error_sink(
        StreamSide::Input,
        events,
        Arc::clone(&pending.output_stream_fault_slot),
    );
    let attempt = attach_capture::<B>(
        pending.sample_rate,
        pending.requested_input_device.clone(),
        Box::new(move |kind| {
            period.runtime_failed(kind);
            report_error(kind);
        }),
        Arc::clone(&pending.input_latency_slot),
        retrospective,
    )
    .map(|(stream, mut feed)| {
        feed.active = Some(Arc::clone(&pending.active));
        feed.revoked = Some(Arc::clone(&pending.revoked));
        feed.period = Some(pending.observation.clone());
        #[cfg(test)]
        {
            feed.publication_gate = pending.publication_gate.take();
        }
        (stream, feed)
    });
    if let Err(refusal) = &attempt {
        pending.observation.refused(refusal.stream_error_kind());
    }
    capture_side(
        attempt,
        &mut pending.feed_tx,
        &pending.input_latency_slot,
        &pending.capture_refusal_slot,
    )
}

/// Consume the period's attempt before entering foreign device code. Refusal
/// and panic do not retry until a later accepted period supplies fresh ends.
pub(super) fn open_requested_capture<B: InputBackend>(
    capture: &mut Option<<B::Open as OpenInput>::Stream>,
    pending: &mut Option<PendingCapture>,
) {
    let Some(request) = pending.as_mut() else {
        return;
    };
    if request.capture_event_tx.is_none() {
        return;
    }
    request.active.store(true, Ordering::Release);
    match catch_unwind(AssertUnwindSafe(|| open_pending_capture::<B>(request))) {
        Ok(stream) => *capture = stream,
        Err(_) => {
            request
                .observation
                .refused(StreamErrorKind::BackendSpecific);
            request.capture_refusal_slot.store(
                StreamErrorKind::BackendSpecific.to_slot(),
                Ordering::Relaxed,
            );
            *capture = None;
        }
    }
}

pub(super) fn answer_project_or_capture<B: InputBackend>(
    take: &mut Option<crate::project_take::ProjectTakeController<<B::Open as OpenInput>::Stream>>,
    sample_rate: f32,
    engine_clock: Option<crate::device::EngineClockObservation>,
    capture: &mut Option<<B::Open as OpenInput>::Stream>,
    pending_capture: &mut Option<PendingCapture>,
    command: OwnerCommand,
) {
    match command {
        OwnerCommand::StartProjectTake(pending) => {
            if take.is_some() {
                pending.active.store(false, Ordering::Release);
                let _ = pending.result.send(Err(crate::ProjectTakeError::Busy));
            } else {
                let active = Arc::clone(&pending.active);
                let reply = pending.result.clone();
                match catch_unwind(AssertUnwindSafe(|| {
                    crate::project_take::ProjectTakeController::start_from_request::<B>(
                        pending,
                        sample_rate,
                        engine_clock,
                    )
                })) {
                    Ok(controller) => *take = controller,
                    Err(_) => {
                        active.store(false, Ordering::Release);
                        let _ = reply.send(Err(crate::ProjectTakeError::InputFailed));
                    }
                }
            }
        }
        OwnerCommand::ProjectTakeTick => {
            if let Some(controller) = take.take() {
                let (active, reply) = controller.panic_receipt();
                match catch_unwind(AssertUnwindSafe(|| controller.poll())) {
                    Ok(controller) => *take = controller,
                    Err(_) => {
                        active.store(false, Ordering::Release);
                        let _ = reply.send(Err(crate::ProjectTakeError::InputFailed));
                    }
                }
            }
        }
        other => answer_capture_command::<B>(capture, pending_capture, other),
    }
}

pub(super) fn answer_capture_command<B: InputBackend>(
    capture: &mut Option<<B::Open as OpenInput>::Stream>,
    pending: &mut Option<PendingCapture>,
    command: OwnerCommand,
) {
    match command {
        OwnerCommand::OpenCapture => open_requested_capture::<B>(capture, pending),
        OwnerCommand::CloseCapture => {
            drop(capture.take());
            if let Some(request) = pending.as_mut() {
                request.active.store(false, Ordering::Release);
                request.observation.closed();
                request.input_latency_slot.store(0, Ordering::Relaxed);
            }
        }
        OwnerCommand::PrepareCapture(period) => {
            if let Some(request) = pending.as_mut() {
                request.capture_event_tx = Some(period.events);
                request.input_latency_slot = period.latency;
                request.capture_refusal_slot = period.refusal;
                request.retrospective = Some(period.retrospective);
                request.active = Arc::new(AtomicBool::new(false));
                request.revoked = period.revoked;
                request.observation = period.observation;
            }
        }
        _ => {}
    }
}

/// The wait-free error sink a backend's error callback is handed.
///
/// The backend may call it from the real-time thread — ALSA reports from its
/// xrun path and WASAPI from inside the output run loop — so it does the one
/// wait-free thing open to it and nothing else: push a fixed-size `Copy`
/// event into a preallocated ring. No formatting, no stderr lock, no
/// allocation, no wait; a full ring drops the report rather than stalling the
/// audio side. Reporting the error is the drain side's job.
///
/// The side is bound here, where the stream it belongs to is known, because
/// nothing downstream can recover it: the event is drained long after the
/// callback that pushed it.
///
/// `output_stream_fault_slot` is threaded into both sides' sink rather than
/// only the output's, because `build_audio_stream` builds this closure from
/// one function for both streams. The input side is simply never the one
/// that writes it below — a lost capture stream costs the take being
/// recorded, not the engine's ability to render, so it stays on the ring
/// like any other input-side event. Giving the input sink a clone it never
/// writes is simpler than splitting this function in two for one `if`.
///
/// This slot is detail beside [`RenderLiveness::rendering`], not the verdict
/// on whether the stream renders: an xrun never lands here (it is a report
/// from a stream that keeps running), and every other kind overwrites
/// whatever the slot held, last-wins, with a plain `store`. WASAPI reports
/// `DeviceNotAvailable` and then `DeviceChanged` on a recovery, and the
/// newest report is the one that still describes the stream.
pub(super) fn stream_error_sink(
    side: StreamSide,
    mut engine_event_tx: Producer<EngineEvent>,
    output_stream_fault_slot: Arc<AtomicU8>,
) -> StreamErrorFn {
    Box::new(move |kind: StreamErrorKind| {
        let _ = engine_event_tx.push(EngineEvent::StreamError { side, kind });

        if side == StreamSide::Output && kind != StreamErrorKind::Xrun {
            output_stream_fault_slot.store(kind.to_slot(), Ordering::Relaxed);
        }
    })
}

/// The device streams one engine owns for the life of its audio thread, plus
/// the ends an input it has not opened yet would need.
///
/// The capture side is declared first so it stops before the ring it writes
/// into is dropped, and the whole value is what the owner thread holds and
/// drops: teardown stays a single `drop`, whether or not capture was opened.
/// The ring's reader lives inside the renderer the output stream owns, so this
/// order is what keeps the capture callback from writing into a ring whose
/// consumer has already gone, and it puts the unused producer of an engine
/// that never opened an input down before that renderer too.
pub(super) struct OwnedDeviceStreams {
    pub(super) project_take:
        Option<crate::project_take::ProjectTakeController<PlatformInputStream>>,
    pub(super) sample_rate: f32,
    pub(super) capture: Option<PlatformInputStream>,
    pub(super) pending_capture: Option<PendingCapture>,
    /// Held for its drop alone — stopping the output stream is dropping it —
    /// and declared last so the capture side above stops first.
    pub(super) _output: StreamWithReclaimerShutdown<PlatformStream>,
}

impl Drop for OwnedDeviceStreams {
    fn drop(&mut self) {
        if let Some(take) = self.project_take.take() {
            take.interrupt();
        }
        self.capture = None;
        if let Some(pending) = &self.pending_capture {
            pending.active.store(false, Ordering::Release);
            pending.observation.closed();
        }
    }
}

fn open_default_with_fallback<B: OutputBackend>(
    mut request: DeviceOpenRequest,
    requested: RequestedAudioDevice,
    reason: OutputFallbackReason,
) -> Result<(B::Open, NegotiatedOutput), AudioThreadError> {
    request.requested_output_device = None;
    let open = B::open_default_output(request)?;
    let mut negotiated = open.negotiated();
    if negotiated.channels == 0 {
        return Err(AudioThreadError::ZeroOutputChannels);
    }
    negotiated.fallback_notice = Some(OutputDeviceFallbackNotice {
        requested_device_id: requested.id,
        requested_device_name: requested.name,
        granted_device_id: negotiated.device_id.clone(),
        granted_device_name: negotiated.device_name.clone(),
        reason,
    });
    Ok((open, negotiated))
}

pub(super) fn open_negotiated_output<B: OutputBackend>(
    request: DeviceOpenRequest,
    negotiated_out: &OnceLock<NegotiatedOutput>,
) -> Result<(B::Open, NegotiatedOutput), AudioThreadError> {
    let requested_output_device = request.requested_output_device.clone();
    let (open, negotiated) = match requested_output_device {
        Some(requested) => match B::open_output_by_id(&requested.id, request.clone()) {
            Ok(open) => {
                let negotiated = open.negotiated();
                if negotiated.channels == 0 {
                    drop(open);
                    open_default_with_fallback::<B>(
                        request,
                        requested,
                        OutputFallbackReason::OpenFailed,
                    )?
                } else {
                    (open, negotiated)
                }
            }
            Err(OutputOpenByIdError::Missing) => open_default_with_fallback::<B>(
                request,
                requested,
                OutputFallbackReason::DeviceMissing,
            )?,
            Err(OutputOpenByIdError::Failed(error)) => {
                eprintln!(
                    "[Engine] Requested output device '{}' failed to open ({error}); \
                     falling back to default",
                    requested.id
                );
                open_default_with_fallback::<B>(
                    request,
                    requested,
                    OutputFallbackReason::OpenFailed,
                )?
            }
        },
        None => {
            let open = B::open_default_output(request)?;
            let negotiated = open.negotiated();
            if negotiated.channels == 0 {
                return Err(AudioThreadError::ZeroOutputChannels);
            }
            (open, negotiated)
        }
    };

    let _ = negotiated_out.set(negotiated.clone());
    Ok((open, negotiated))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_audio_stream(
    command_rx: Consumer<GraphCommand>,
    retired_tx: rtrb::Producer<RetiredGraphObjects>,
    midi_rt_diagnostics_tx: Input<ActiveMidiRtDiagnosticsSnapshot>,
    timeline_rt_diagnostics_tx: Input<TimelineRtDiagnosticsSnapshot>,
    graph_progress_tx: Input<GraphProgressSnapshot>,
    transport_position_tx: Input<TransportPositionSnapshot>,
    meter_tx: Input<MeterSnapshot>,
    engine_event_tx: Producer<EngineEvent>,
    capture_event_tx: Option<Producer<EngineEvent>>,
    device_config: AudioThreadOpenConfig,
    negotiated_out: &OnceLock<NegotiatedOutput>,
    input_latency_slot: &Arc<AtomicUsize>,
    output_buffer_frames_slot: &Arc<AtomicUsize>,
    output_path_frames_slot: &Arc<AtomicUsize>,
    capture_refusal_slot: &Arc<AtomicU8>,
    capture_period_revoked: &Arc<AtomicBool>,
    output_stream_fault_slot: &Arc<AtomicU8>,
    liveness: &RenderLiveness,
    retrospective: RetrospectiveWriter,
    capture_clock: CaptureClock,
    capture_period: CapturePeriodObservation,
    capture_service_adoption: &OnceLock<Sender<Box<dyn CaptureCompletionService>>>,
    master_pcm_left_tx: Producer<f32>,
    master_pcm_right_tx: Producer<f32>,
) -> Result<OwnedDeviceStreams, AudioThreadError> {
    let AudioThreadOpenConfig {
        requested_buffer_frames,
        force_default_buffer,
        requested_output_device,
        requested_input_device,
        preferred_sample_rate,
    } = device_config;
    let (open, negotiated) = open_negotiated_output::<PlatformOutputBackend>(
        DeviceOpenRequest {
            force_default_period: force_default_buffer,
            requested_buffer_frames,
            // WASAPI Exclusive is an explicit user opt-in. No engine setting is
            // wired to it yet, so every open today takes the shared default; the
            // flag exists on the seam so wiring the setting is a one-line change
            // here and nowhere else.
            exclusive: false,
            requested_output_device,
            preferred_sample_rate,
        },
        negotiated_out,
    )?;

    let sample_rate = negotiated.sample_rate;
    let scheduler = AudioScheduler::with_rt_diagnostics(
        command_rx,
        retired_tx,
        sample_rate,
        midi_rt_diagnostics_tx,
        timeline_rt_diagnostics_tx,
        graph_progress_tx,
        transport_position_tx,
        meter_tx,
    );

    // Built before the renderer, because the renderer takes the consumer with
    // it into the output stream and nothing can reach it afterwards.
    let (capture_feed_tx, capture_feed_rx) = capture_feed_channel();
    let (retired_capture_tx, retired_capture_rx) = RingBuffer::new(1);
    let (capture_reclaimer_shutdown, capture_adoption) =
        spawn_capture_feed_reclaimer(retired_capture_rx)?;
    let _ = capture_service_adoption.set(capture_adoption);
    let mut renderer = DeviceRenderer::new(
        scheduler,
        capture_feed_rx,
        Arc::clone(&liveness.callbacks_rendered),
        Arc::clone(output_buffer_frames_slot),
        Arc::clone(output_path_frames_slot),
        capture_clock,
        sample_rate,
    );
    renderer.retired_capture_tx = Some(retired_capture_tx);
    renderer.master_pcm_left_tx = Some(master_pcm_left_tx);
    renderer.master_pcm_right_tx = Some(master_pcm_right_tx);
    let render: RenderFn = Box::new(
        move |data: &mut [f32], channels: usize, timing: OutputTiming| {
            renderer.render_with_timing(data, channels, timing);
        },
    );

    let output = open.start(
        render,
        stream_error_sink(
            StreamSide::Output,
            engine_event_tx,
            Arc::clone(output_stream_fault_slot),
        ),
    )?;

    Ok(OwnedDeviceStreams {
        project_take: None,
        sample_rate,
        capture: None,
        pending_capture: match capture_event_tx {
            Some(tx) => Some(PendingCapture {
                capture_event_tx: Some(tx),
                sample_rate,
                requested_input_device,
                feed_tx: capture_feed_tx,
                input_latency_slot: Arc::clone(input_latency_slot),
                capture_refusal_slot: Arc::clone(capture_refusal_slot),
                output_stream_fault_slot: Arc::clone(output_stream_fault_slot),
                retrospective: Some(retrospective),
                active: Arc::new(AtomicBool::new(false)),
                revoked: Arc::clone(capture_period_revoked),
                observation: capture_period,
                #[cfg(test)]
                publication_gate: None,
            }),
            None => {
                drop(retrospective);
                None
            }
        },
        _output: StreamWithReclaimerShutdown(Some(output), capture_reclaimer_shutdown),
    })
}
