use super::capture::{
    capture_feed_channel, spawn_capture_feed_reclaimer, CapturePeriodObservation,
    CaptureServiceAdoption,
};
use super::handle::{
    new_capture_refusal_slot, new_input_latency_slot, new_output_buffer_frames_slot,
    new_output_path_frames_slot, new_output_stream_fault_slot, AudioThreadHandle,
};
use super::render::DeviceRenderer;
use super::stream::{answer_project_or_capture, PendingCapture};
use super::{reclaim_retired, AudioThreadError, OwnerCommand, MAX_CALLBACK_FRAMES};
use crate::capture_clock::CaptureClock;
use crate::device::{
    CaptureFn, InputBackend, InputOpenRefusal, InputOpenRequest, OpenInput, StreamErrorFn,
};
use crate::engine_events::{engine_event_channel, EngineEvent};
use crate::scheduler::{AudioScheduler, RetiredGraphObjects};
use rtrb::{Consumer, RingBuffer};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, OnceLock};

/// Why a [`CaptureLifecycleDriver`] call could not drive the fixture.
#[cfg(feature = "command-capture-fixture")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureFixtureError {
    /// The fixture's input stream is not open.
    InputNotOpen,
    /// The requested render is empty or exceeds [`MAX_CALLBACK_FRAMES`].
    FramesOutsideCapacity,
    /// The fixture's output renderer has stopped.
    OutputStopped,
}

#[cfg(feature = "command-capture-fixture")]
impl core::fmt::Display for CaptureFixtureError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(match self {
            Self::InputNotOpen => "Fixture input is not open",
            Self::FramesOutsideCapacity => "Fixture render frames outside callback capacity",
            Self::OutputStopped => "Fixture output stopped",
        })
    }
}

#[cfg(feature = "command-capture-fixture")]
impl std::error::Error for CaptureFixtureError {}

/// Opt-in controlled device seam. Its renderer owns the same command ring
/// as the native caller's EngineHandle, so first-input evidence is produced
/// by the callback that actually delivers audio to that caller's slots.
#[cfg(feature = "command-capture-fixture")]
pub struct CaptureLifecycleDriver {
    pub(super) renderer: Option<DeviceRenderer>,
    pub(super) capture: Option<FixtureCaptureStream>,
    pub(super) project_take:
        Option<crate::project_take::ProjectTakeController<FixtureCaptureStream>>,
    pub(super) pending: Option<PendingCapture>,
    pub(super) owner_commands: Receiver<OwnerCommand>,
    pub(super) retired_graph: Vec<Consumer<RetiredGraphObjects>>,
    pub(super) retired_adoptions: Receiver<Consumer<RetiredGraphObjects>>,
    pub(super) output: Box<[f32; MAX_CALLBACK_FRAMES * 2]>,
    pub(super) refuse_input: bool,
    pub(super) sample_rate: f32,
    pub(super) worker_shutdown: Sender<()>,
}

#[cfg(feature = "command-capture-fixture")]
pub struct ProjectFixtureStamp {
    pub source_frame: u64,
    pub engine_epoch: u64,
    pub stream_epoch: u64,
    pub domain_id: u64,
    pub valid: bool,
}

#[cfg(feature = "command-capture-fixture")]
pub(super) struct FixtureCaptureStream {
    pub(super) capture: CaptureFn,
    pub(super) _errors: StreamErrorFn,
    pub(super) qualification: Option<crate::device::ClockObservations>,
    pub(super) channels: usize,
    pub(super) sample_rate: f32,
}

#[cfg(feature = "command-capture-fixture")]
thread_local! {
    static FIXTURE_OPENS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static FIXTURE_STARTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(feature = "command-capture-fixture")]
struct FixtureInput;
#[cfg(feature = "command-capture-fixture")]
struct RefusedFixtureInput;
#[cfg(feature = "command-capture-fixture")]
struct FixtureOpenInput {
    rate: f32,
    channels: usize,
    qualification: Option<crate::device::ClockObservations>,
}

#[cfg(feature = "command-capture-fixture")]
impl InputBackend for FixtureInput {
    type Open = FixtureOpenInput;
    fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
        Ok(FixtureOpenInput {
            rate: request.engine_sample_rate,
            channels: 2,
            qualification: None,
        })
    }
    fn open_project_input(
        request: InputOpenRequest,
        endpoint: &str,
        engine_epoch: u64,
    ) -> Result<Self::Open, InputOpenRefusal> {
        static NEXT_STREAM: AtomicU64 = AtomicU64::new(1);
        let stream_epoch = NEXT_STREAM.fetch_add(1, Ordering::Relaxed);
        let (domain_frame, source_frame) = match endpoint {
            "first" | "wide-first" => (950, 50),
            "second"
            | "wide-second"
            | "missing"
            | "degraded"
            | "foreign"
            | "wrong-engine-domain"
            | "stale-engine"
            | "conflicting-anchor" => (1060, 260),
            _ => return Err(InputOpenRefusal::UnqualifiedClock),
        };
        FIXTURE_OPENS.with(|count| count.set(count.get() + 1));
        Ok(FixtureOpenInput {
            rate: request.engine_sample_rate,
            channels: if endpoint.starts_with("wide-") {
                32
            } else if endpoint == "missing" {
                2
            } else {
                3
            },
            qualification: if endpoint == "missing" {
                None
            } else {
                Some(crate::device::ClockObservations {
                    input: crate::device::InputClockObservation {
                        domain_id: if endpoint == "foreign" { 2 } else { 1 },
                        domain_frame,
                        source_frame,
                        stream_epoch,
                        valid: endpoint != "degraded",
                    },
                    engine: crate::device::EngineClockObservation {
                        domain_id: if endpoint == "wrong-engine-domain" || endpoint == "foreign" {
                            2
                        } else {
                            1
                        },
                        domain_frame: if endpoint == "wide-second" {
                            1010
                        } else {
                            1000
                        },
                        engine_frame: if endpoint == "wide-second" {
                            22
                        } else if endpoint == "conflicting-anchor" {
                            13
                        } else {
                            12
                        },
                        engine_epoch: if endpoint == "stale-engine" {
                            engine_epoch.wrapping_add(1)
                        } else {
                            engine_epoch
                        },
                        valid: true,
                    },
                })
            },
        })
    }
}
#[cfg(feature = "command-capture-fixture")]
impl InputBackend for RefusedFixtureInput {
    type Open = FixtureOpenInput;
    fn open_default_input(_request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
        Err(InputOpenRefusal::NoDefaultInputDevice)
    }
}
#[cfg(feature = "command-capture-fixture")]
impl OpenInput for FixtureOpenInput {
    type Stream = FixtureCaptureStream;
    fn negotiated(&self) -> crate::device::NegotiatedInput {
        crate::device::NegotiatedInput {
            sample_rate: self.rate,
            channels: self.channels,
            period_frames: 512,
        }
    }
    fn qualification(&self) -> Option<crate::device::ClockObservations> {
        self.qualification
    }
    fn start(
        self,
        capture: CaptureFn,
        on_error: StreamErrorFn,
    ) -> Result<Self::Stream, InputOpenRefusal> {
        FIXTURE_STARTS.with(|count| count.set(count.get() + 1));
        Ok(FixtureCaptureStream {
            capture,
            _errors: on_error,
            qualification: self.qualification,
            channels: self.channels,
            sample_rate: self.rate,
        })
    }
}

#[cfg(feature = "command-capture-fixture")]
impl CaptureLifecycleDriver {
    pub fn service_owner_commands(&mut self) {
        self.retired_graph.extend(self.retired_adoptions.try_iter());
        for retired in &mut self.retired_graph {
            while let Ok(objects) = retired.pop() {
                reclaim_retired(objects);
            }
        }
        while let Ok(command) = self.owner_commands.try_recv() {
            if matches!(command, OwnerCommand::Shutdown) {
                self.stop();
                return;
            }
            if self.refuse_input {
                answer_project_or_capture::<RefusedFixtureInput>(
                    &mut self.project_take,
                    self.sample_rate,
                    &mut self.capture,
                    &mut self.pending,
                    command,
                );
            } else {
                answer_project_or_capture::<FixtureInput>(
                    &mut self.project_take,
                    self.sample_rate,
                    &mut self.capture,
                    &mut self.pending,
                    command,
                );
            }
        }
        if self.refuse_input {
            answer_project_or_capture::<RefusedFixtureInput>(
                &mut self.project_take,
                self.sample_rate,
                &mut self.capture,
                &mut self.pending,
                OwnerCommand::ProjectTakeTick,
            );
        } else {
            answer_project_or_capture::<FixtureInput>(
                &mut self.project_take,
                self.sample_rate,
                &mut self.capture,
                &mut self.pending,
                OwnerCommand::ProjectTakeTick,
            );
        }
    }

    pub fn fixture_open_count(&self) -> usize {
        FIXTURE_OPENS.with(std::cell::Cell::get)
    }

    pub fn fixture_start_count(&self) -> usize {
        FIXTURE_STARTS.with(std::cell::Cell::get)
    }

    pub fn interrupt_project_take(&mut self) {
        if let Some(take) = self.project_take.take() {
            take.interrupt();
        }
    }

    pub fn project_stream_rate(&mut self, route: usize) -> Option<f32> {
        Some(
            self.project_take
                .as_mut()?
                .fixture_streams()
                .get(route)?
                .sample_rate,
        )
    }

    pub fn project_stream_epoch(&mut self, route: usize) -> Option<u64> {
        self.project_take
            .as_mut()?
            .fixture_streams()
            .get(route)?
            .qualification
            .map(|q| q.input.stream_epoch)
    }

    pub fn deliver_project_stamp(
        &mut self,
        route: usize,
        data: &[f32],
        stamp: Option<ProjectFixtureStamp>,
    ) -> Result<(), CaptureFixtureError> {
        let stream = self
            .project_take
            .as_mut()
            .and_then(|take| take.fixture_streams().get_mut(route))
            .ok_or(CaptureFixtureError::InputNotOpen)?;
        let block = stamp.map(|stamp| crate::device::SourceBlock {
            domain_id: stamp.domain_id,
            engine_epoch: stamp.engine_epoch,
            stream_epoch: stamp.stream_epoch,
            first_frame: stamp.source_frame,
            valid: stamp.valid,
        });
        (stream.capture)(data, stream.channels, block);
        Ok(())
    }

    pub fn deliver_project_input(
        &mut self,
        route: usize,
        source_frame: u64,
        data: &[f32],
        engine_epoch: u64,
        stream_epoch: u64,
    ) -> Result<(), CaptureFixtureError> {
        let stream = self
            .project_take
            .as_mut()
            .and_then(|take| take.fixture_streams().get_mut(route))
            .ok_or(CaptureFixtureError::InputNotOpen)?;
        (stream.capture)(
            data,
            stream.channels,
            Some(crate::device::SourceBlock {
                domain_id: 1,
                engine_epoch,
                stream_epoch,
                first_frame: source_frame,
                valid: true,
            }),
        );
        Ok(())
    }

    pub fn deliver_input(
        &mut self,
        interleaved: &[f32],
        channels: usize,
    ) -> Result<(), CaptureFixtureError> {
        let stream = self
            .capture
            .as_mut()
            .ok_or(CaptureFixtureError::InputNotOpen)?;
        (stream.capture)(interleaved, channels, None);
        Ok(())
    }

    pub fn render(&mut self, frames: usize) -> Result<(), CaptureFixtureError> {
        self.render_pcm(frames).map(|_| ())
    }

    pub fn bus_input(&self, id: usize, frames: usize) -> Option<(&[f32], &[f32])> {
        if frames == 0 || frames > MAX_CALLBACK_FRAMES {
            return None;
        }
        self.renderer
            .as_ref()?
            .scheduler
            .timeline()
            .bus(id)
            .map(|bus| bus.fixture_input(frames))
    }

    pub fn render_pcm(&mut self, frames: usize) -> Result<&[f32], CaptureFixtureError> {
        if frames == 0 || frames > MAX_CALLBACK_FRAMES {
            return Err(CaptureFixtureError::FramesOutsideCapacity);
        }
        let renderer = self
            .renderer
            .as_mut()
            .ok_or(CaptureFixtureError::OutputStopped)?;
        let output = &mut self.output[..frames * 2];
        renderer.render(output, 2, 0);
        Ok(output)
    }
}

#[cfg(feature = "command-capture-fixture")]
impl CaptureLifecycleDriver {
    fn stop(&mut self) {
        if let Some(take) = self.project_take.take() {
            take.interrupt();
        }
        drop(self.capture.take());
        if let Some(pending) = &self.pending {
            pending.active.store(false, Ordering::Release);
            pending.observation.closed();
        }
        drop(self.renderer.take());
        self.retired_graph.extend(self.retired_adoptions.try_iter());
        for retired in &mut self.retired_graph {
            while let Ok(objects) = retired.pop() {
                reclaim_retired(objects);
            }
        }
        let _ = self.worker_shutdown.send(());
    }
}

#[cfg(feature = "command-capture-fixture")]
impl Drop for CaptureLifecycleDriver {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(feature = "command-capture-fixture")]
pub(crate) struct CaptureLifecycleParts {
    pub driver: CaptureLifecycleDriver,
    pub handle: AudioThreadHandle,
    pub period: CapturePeriodObservation,
    pub revoked: Arc<AtomicBool>,
    pub events: Consumer<EngineEvent>,
    pub latency: Arc<AtomicUsize>,
    pub refusal: Arc<AtomicU8>,
    pub retrospective: crate::retrospective::RetrospectiveControl,
}

#[cfg(feature = "command-capture-fixture")]
pub(crate) fn capture_lifecycle_driver(
    scheduler: AudioScheduler,
    retired_graph: Consumer<RetiredGraphObjects>,
    retired_adoptions: Receiver<Consumer<RetiredGraphObjects>>,
    refuse_input: bool,
    capture_clock: CaptureClock,
    sample_rate: f32,
) -> Result<super::CaptureLifecycleParts, AudioThreadError> {
    let (owner_tx, owner_commands) = mpsc::channel();
    let (watch_stop_tx, _) = mpsc::channel();
    let (_, shutdown_complete_rx) = mpsc::channel();
    let (retired_capture_tx, retired_capture_rx) = RingBuffer::new(1);
    let (worker_shutdown, service_tx) = spawn_capture_feed_reclaimer(retired_capture_rx)?;
    let handle = AudioThreadHandle {
        owner_tx,
        _watch_stop_tx: watch_stop_tx,
        shutdown_complete_rx,
        capture_services: OnceLock::from(CaptureServiceAdoption {
            sender: service_tx,
            detached_shutdown: None,
        }),
    };
    let (feed_tx, feed_rx) = capture_feed_channel();
    let mut renderer = DeviceRenderer::new(
        scheduler,
        feed_rx,
        Arc::new(AtomicU64::new(0)),
        new_output_buffer_frames_slot(),
        new_output_path_frames_slot(),
        capture_clock,
        sample_rate,
    );
    renderer.retired_capture_tx = Some(retired_capture_tx);
    let (events_tx, events) = engine_event_channel();
    let (retrospective, writer) = crate::retrospective::retrospective_capture();
    let period = CapturePeriodObservation::new();
    let revoked = Arc::new(AtomicBool::new(false));
    let latency = new_input_latency_slot();
    let refusal = new_capture_refusal_slot();
    let driver = CaptureLifecycleDriver {
        renderer: Some(renderer),
        capture: None,
        project_take: None,
        pending: Some(PendingCapture {
            capture_event_tx: Some(events_tx),
            sample_rate,
            feed_tx,
            input_latency_slot: Arc::clone(&latency),
            capture_refusal_slot: Arc::clone(&refusal),
            output_stream_fault_slot: new_output_stream_fault_slot(),
            retrospective: Some(writer),
            active: Arc::new(AtomicBool::new(false)),
            revoked: Arc::clone(&revoked),
            observation: period.clone(),
            #[cfg(test)]
            publication_gate: None,
        }),
        owner_commands,
        retired_graph: vec![retired_graph],
        retired_adoptions,
        output: Box::new([0.0; MAX_CALLBACK_FRAMES * 2]),
        refuse_input,
        sample_rate,
        worker_shutdown,
    };
    Ok(CaptureLifecycleParts {
        driver,
        handle,
        period,
        revoked,
        events,
        latency,
        refusal,
        retrospective,
    })
}
