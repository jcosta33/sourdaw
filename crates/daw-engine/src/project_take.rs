//! Bounded, off-thread collection of qualified project input.

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{mpsc::Sender, Arc};
use std::time::Instant;

use crate::device::{
    CaptureFn, ClockObservations, InputBackend, InputOpenRequest, NegotiatedInput, OpenInput,
    PreparedInput, StreamErrorFn,
};
use crate::{ProjectTake, ProjectTakeError, ProjectTakeRequest};
use rtrb::{Consumer, RingBuffer};

/// Ownership stays with the audio-thread controller until one terminal result.
pub(crate) struct PendingProjectTake {
    pub request: PendingRequest,
    pub engine_epoch: u64,
    pub result: Sender<Result<ProjectTake, ProjectTakeError>>,
    pub cancel: Arc<AtomicBool>,
    pub active: Arc<AtomicBool>,
    pub deadline: Instant,
}

pub(crate) enum PendingRequest {
    Legacy(ProjectTakeRequest),
    Grouped {
        first_frame: u64,
        frame_count: u32,
        groups: Vec<EndpointPlan>,
    },
}

impl PendingRequest {
    fn first_frame(&self) -> u64 {
        match self {
            Self::Legacy(request) => request.first_frame,
            Self::Grouped { first_frame, .. } => *first_frame,
        }
    }
    fn frame_count(&self) -> u32 {
        match self {
            Self::Legacy(request) => request.frame_count,
            Self::Grouped { frame_count, .. } => *frame_count,
        }
    }
}

pub(crate) struct EndpointPlan {
    pub endpoint: String,
    pub selections: Vec<ChannelSelection>,
}

#[derive(Clone)]
pub(crate) struct ChannelSelection {
    pub source: usize,
    pub destination: usize,
}

#[derive(Clone, Copy)]
struct Frame<const N: usize> {
    frame: u64,
    samples: [f32; N],
}

const INVALID: u8 = 1;
const LOSS: u8 = 2;
const INPUT_FAILED: u8 = 3;

trait FrameConsumer: Send {
    fn pop_frame(&mut self) -> Option<(u64, [f32; crate::GROUPED_TAKE_MAX_CHANNELS])>;
}

impl<const N: usize> FrameConsumer for Consumer<Frame<N>> {
    fn pop_frame(&mut self) -> Option<(u64, [f32; crate::GROUPED_TAKE_MAX_CHANNELS])> {
        let frame = self.pop().ok()?;
        let mut samples = [0.0; crate::GROUPED_TAKE_MAX_CHANNELS];
        samples[..N].copy_from_slice(&frame.samples);
        Some((frame.frame, samples))
    }
}

struct Route {
    frames: Box<dyn FrameConsumer>,
    fault: Arc<AtomicU8>,
    next: u64,
    destinations: Vec<usize>,
}

#[derive(Clone, Copy)]
struct SourceMapping {
    domain_id: u64,
    engine_epoch: u64,
    stream_epoch: u64,
    engine_domain_offset: i128,
    offset: i128,
}

impl SourceMapping {
    fn derive(observations: ClockObservations, engine_epoch: u64) -> Option<Self> {
        let input = observations.input;
        let engine = observations.engine;
        if !input.valid
            || !engine.valid
            || input.domain_id == 0
            || input.domain_id != engine.domain_id
            || engine.engine_epoch == 0
            || engine.engine_epoch != engine_epoch
            || input.stream_epoch == 0
        {
            return None;
        }
        let engine_domain_offset =
            i128::from(engine.engine_frame) - i128::from(engine.domain_frame);
        let offset =
            i128::from(input.domain_frame) - i128::from(input.source_frame) + engine_domain_offset;
        Some(Self {
            domain_id: input.domain_id,
            engine_epoch: engine.engine_epoch,
            stream_epoch: input.stream_epoch,
            engine_domain_offset,
            offset,
        })
    }
}

fn ring<const N: usize>(
    capacity: usize,
    selected: Vec<usize>,
    window: std::ops::Range<u64>,
    q: SourceMapping,
    format: NegotiatedInput,
    fault: Arc<AtomicU8>,
) -> (CaptureFn, Box<dyn FrameConsumer>) {
    let (mut producer, consumer) = RingBuffer::<Frame<N>>::new(capacity);
    let capture: CaptureFn = Box::new(move |data, actual_channels, block| {
        let Some(block) = block.filter(|b| {
            b.valid
                && b.domain_id == q.domain_id
                && b.engine_epoch == q.engine_epoch
                && b.stream_epoch == q.stream_epoch
        }) else {
            fault.store(INVALID, Ordering::Release);
            return;
        };
        let channels = format.channels;
        if actual_channels != channels
            || channels == 0
            || !data.len().is_multiple_of(channels)
            || data.len() / channels > format.period_frames
        {
            fault.store(INVALID, Ordering::Release);
            return;
        }
        for (offset, input) in data.chunks_exact(channels).enumerate() {
            let Some(frame) = block
                .first_frame
                .checked_add(offset as u64)
                .and_then(|f| translate(f, q))
            else {
                fault.store(INVALID, Ordering::Release);
                return;
            };
            if !window.contains(&frame) {
                continue;
            }
            let mut samples = [0.0; N];
            for (output, source) in samples.iter_mut().zip(selected.iter()) {
                let Some(value) = input.get(*source) else {
                    fault.store(INVALID, Ordering::Release);
                    return;
                };
                *output = *value;
            }
            if producer.push(Frame { frame, samples }).is_err() {
                fault.store(LOSS, Ordering::Release);
                return;
            }
        }
    });
    (capture, Box::new(consumer))
}

pub(crate) struct ProjectTakeController<S> {
    // On unexpected drop, stop streams before the pending sender disconnects.
    streams: Vec<S>,
    routes: Vec<Route>,
    channels: Vec<Vec<f32>>,
    pending: PendingProjectTake,
}

impl<S> ProjectTakeController<S> {
    /// Report startup refusal through the same response channel as completion.
    pub fn start_from_request<B>(pending: PendingProjectTake, sample_rate: f32) -> Option<Self>
    where
        B: InputBackend,
        B::Open: OpenInput<Stream = S>,
    {
        let reply = pending.result.clone();
        let active = Arc::clone(&pending.active);
        match Self::start::<B>(pending, sample_rate) {
            Ok(controller) => Some(controller),
            Err(error) => {
                active.store(false, Ordering::Release);
                let _ = reply.send(Err(error));
                None
            }
        }
    }

    pub fn start<B>(pending: PendingProjectTake, sample_rate: f32) -> Result<Self, ProjectTakeError>
    where
        B: InputBackend,
        B::Open: OpenInput<Stream = S>,
    {
        if let PendingRequest::Legacy(request) = &pending.request {
            crate::validate_project_take(request)?;
        }
        check_pending(&pending)?;
        let request = InputOpenRequest {
            engine_sample_rate: sample_rate,
        };
        let end = pending.request.first_frame() + u64::from(pending.request.frame_count());
        let mut streams = Vec::new();
        let mut routes = Vec::new();
        let mut domain = None;
        let mut engine_domain_offset = None;
        let mut prepared = Vec::new();
        let mut stream_epochs = Vec::new();
        let legacy_plan;
        let plan = match &pending.request {
            PendingRequest::Grouped { groups, .. } => groups,
            PendingRequest::Legacy(request) => {
                legacy_plan = request
                    .endpoints
                    .iter()
                    .enumerate()
                    .map(|(index, endpoint)| EndpointPlan {
                        endpoint: endpoint.endpoint.clone(),
                        selections: vec![
                            ChannelSelection {
                                source: endpoint.left as usize,
                                destination: index * 2,
                            },
                            ChannelSelection {
                                source: endpoint.right as usize,
                                destination: index * 2 + 1,
                            },
                        ],
                    })
                    .collect::<Vec<_>>();
                &legacy_plan
            }
        };
        let channel_count: usize = plan.iter().map(|p| p.selections.len()).sum();
        for endpoint in plan {
            check_pending(&pending)?;
            let open = B::open_project_input(request, &endpoint.endpoint, pending.engine_epoch)
                .map_err(|_| ProjectTakeError::UnqualifiedClock)?;
            let open =
                PreparedInput::new(open, request).map_err(|_| ProjectTakeError::InvalidRequest)?;
            let format = open.negotiated();
            if format.period_frames > crate::audio_thread::MAX_CALLBACK_FRAMES {
                return Err(ProjectTakeError::InvalidRequest);
            }
            if endpoint
                .selections
                .iter()
                .any(|selection| selection.source >= format.channels)
            {
                return Err(ProjectTakeError::InvalidRequest);
            }
            let q = open
                .qualification()
                .and_then(|observations| SourceMapping::derive(observations, pending.engine_epoch))
                .ok_or(ProjectTakeError::UnqualifiedClock)?;
            if domain.is_some_and(|id| id != q.domain_id) {
                return Err(ProjectTakeError::UnqualifiedClock);
            }
            if engine_domain_offset.is_some_and(|offset| offset != q.engine_domain_offset) {
                return Err(ProjectTakeError::UnqualifiedClock);
            }
            if stream_epochs.contains(&q.stream_epoch) {
                return Err(ProjectTakeError::UnqualifiedClock);
            }
            stream_epochs.push(q.stream_epoch);
            domain = Some(q.domain_id);
            engine_domain_offset = Some(q.engine_domain_offset);
            prepared.push((open, format, q, endpoint.selections.clone()));
        }
        check_pending(&pending)?;
        for (open, format, q, selections) in prepared {
            check_pending(&pending)?;
            let fault = Arc::new(AtomicU8::new(0));
            let selected: Vec<usize> = selections
                .iter()
                .map(|selection| selection.source)
                .collect();
            let destinations = selections
                .into_iter()
                .map(|selection| selection.destination)
                .collect();
            let first = pending.request.first_frame();
            let capacity = pending.request.frame_count() as usize;
            let callback_fault = Arc::clone(&fault);
            let (capture, consumer) = match selected.len() {
                1 => ring::<1>(capacity, selected, first..end, q, format, callback_fault),
                2 => ring::<2>(capacity, selected, first..end, q, format, callback_fault),
                3..=4 => ring::<4>(capacity, selected, first..end, q, format, callback_fault),
                5..=8 => ring::<8>(capacity, selected, first..end, q, format, callback_fault),
                9..=16 => ring::<16>(capacity, selected, first..end, q, format, callback_fault),
                17..=32 => ring::<32>(capacity, selected, first..end, q, format, callback_fault),
                _ => return Err(ProjectTakeError::InvalidRequest),
            };
            let error_fault = Arc::clone(&fault);
            let on_error: StreamErrorFn = Box::new(move |_| {
                error_fault.store(INPUT_FAILED, Ordering::Release);
            });
            let stream = open
                .start(capture, on_error)
                .map_err(|_| ProjectTakeError::InputFailed)?;
            streams.push(stream);
            check_pending(&pending)?;
            routes.push(Route {
                frames: consumer,
                fault,
                next: first,
                destinations,
            });
        }
        let channels = (0..channel_count)
            .map(|_| Vec::with_capacity(pending.request.frame_count() as usize))
            .collect();
        Ok(Self {
            pending,
            streams,
            routes,
            channels,
        })
    }

    #[cfg(feature = "command-capture-fixture")]
    pub(crate) fn fixture_streams(&mut self) -> &mut [S] {
        &mut self.streams
    }

    #[cfg(test)]
    pub(crate) fn expire_for_test(&mut self) {
        self.pending.deadline = Instant::now();
    }

    pub(crate) fn panic_receipt(
        &self,
    ) -> (
        Arc<AtomicBool>,
        Sender<Result<ProjectTake, ProjectTakeError>>,
    ) {
        (
            Arc::clone(&self.pending.active),
            self.pending.result.clone(),
        )
    }

    pub fn interrupt(mut self) {
        self.streams.clear();
        self.pending.active.store(false, Ordering::Release);
        let _ = self.pending.result.send(Err(ProjectTakeError::Interrupted));
    }

    /// Sends a terminal result only after all input streams have stopped.
    pub fn poll(mut self) -> Option<Self> {
        let end =
            self.pending.request.first_frame() + u64::from(self.pending.request.frame_count());
        let mut failure = if self.pending.cancel.load(Ordering::Acquire) {
            Some(ProjectTakeError::Interrupted)
        } else if Instant::now() >= self.pending.deadline {
            Some(ProjectTakeError::Deadline)
        } else {
            None
        };
        for route in &mut self.routes {
            failure = failure.or_else(|| fault_error(route.fault.load(Ordering::Acquire)));
            for _ in 0..1024 {
                let Some((frame, samples)) = route.frames.pop_frame() else {
                    break;
                };
                if frame != route.next {
                    failure = failure.or(Some(ProjectTakeError::InputFailed));
                    break;
                }
                route.next += 1;
                for (sample, destination) in samples.iter().zip(&route.destinations) {
                    self.channels[*destination].push(*sample);
                }
            }
        }
        if failure.is_none() && self.routes.iter().any(|route| route.next != end) {
            return Some(self);
        }
        self.streams.clear();
        if self.pending.cancel.load(Ordering::Acquire) {
            failure = failure.or(Some(ProjectTakeError::Interrupted));
        } else if Instant::now() >= self.pending.deadline {
            failure = failure.or(Some(ProjectTakeError::Deadline));
        }
        for route in &mut self.routes {
            failure = failure.or_else(|| fault_error(route.fault.load(Ordering::Acquire)));
            if route.frames.pop_frame().is_some() {
                failure = failure.or(Some(ProjectTakeError::InputFailed));
            }
        }
        let result = if let Some(error) = failure {
            Err(error)
        } else {
            Ok(ProjectTake {
                first_frame: self.pending.request.first_frame(),
                channels: self.channels,
            })
        };
        self.pending.active.store(false, Ordering::Release);
        let _ = self.pending.result.send(result);
        None
    }
}

fn check_pending(pending: &PendingProjectTake) -> Result<(), ProjectTakeError> {
    if pending.cancel.load(Ordering::Acquire) {
        return Err(ProjectTakeError::Interrupted);
    }
    if Instant::now() >= pending.deadline {
        return Err(ProjectTakeError::Deadline);
    }
    Ok(())
}

fn translate(source: u64, q: SourceMapping) -> Option<u64> {
    u64::try_from(i128::from(source).checked_add(q.offset)?).ok()
}

fn fault_error(fault: u8) -> Option<ProjectTakeError> {
    match fault {
        INVALID => Some(ProjectTakeError::UnqualifiedClock),
        LOSS => Some(ProjectTakeError::Overflow),
        INPUT_FAILED => Some(ProjectTakeError::InputFailed),
        _ => None,
    }
}

#[cfg(test)]
mod layout_tests {
    use super::{translate, Frame, SourceMapping};
    use crate::device::{ClockObservations, EngineClockObservation, InputClockObservation};

    #[test]
    fn clock_translation_handles_negative_intermediate_and_rejects_out_of_range_frames() {
        let mapping = SourceMapping::derive(
            ClockObservations {
                input: InputClockObservation {
                    domain_id: 1,
                    domain_frame: 0,
                    source_frame: 100,
                    stream_epoch: 2,
                    valid: true,
                },
                engine: EngineClockObservation {
                    domain_id: 1,
                    domain_frame: 100,
                    engine_frame: 0,
                    engine_epoch: 3,
                    valid: true,
                },
            },
            3,
        )
        .unwrap();
        assert_eq!(translate(200, mapping), Some(0));
        assert_eq!(translate(199, mapping), None);
        assert_eq!(translate(u64::MAX, mapping), Some(u64::MAX - 200));

        let positive = SourceMapping {
            offset: 1,
            ..mapping
        };
        assert_eq!(translate(u64::MAX, positive), None);
    }

    #[test]
    fn bounded_frame_layout_keeps_ring_memory_within_budget() {
        assert_eq!(std::mem::size_of::<Frame<2>>(), 16);
        let sizes = [
            0,
            std::mem::size_of::<Frame<1>>(),
            std::mem::size_of::<Frame<2>>(),
            std::mem::size_of::<Frame<4>>(),
            std::mem::size_of::<Frame<8>>(),
            std::mem::size_of::<Frame<16>>(),
            std::mem::size_of::<Frame<32>>(),
        ];
        let frame_size = |width: usize| match width {
            0 => sizes[0],
            1 => sizes[1],
            2 => sizes[2],
            3..=4 => sizes[3],
            5..=8 => sizes[4],
            9..=16 => sizes[5],
            17..=32 => sizes[6],
            _ => unreachable!(),
        };
        let max_per_frame = (0..=crate::GROUPED_TAKE_MAX_CHANNELS)
            .map(|first| frame_size(first) + frame_size(crate::GROUPED_TAKE_MAX_CHANNELS - first))
            .max()
            .unwrap();
        let frames = crate::PROJECT_TAKE_MAX_FRAMES as usize;
        assert!(max_per_frame * frames <= 13 * 1024 * 1024);
        assert_eq!(
            crate::GROUPED_TAKE_MAX_CHANNELS * frames * std::mem::size_of::<f32>(),
            8 * 1024 * 1024
        );
    }
}
