//! Bounded, off-thread collection of qualified project input.

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{mpsc::Sender, Arc};
use std::time::Instant;

use crate::device::{
    CaptureFn, InputBackend, InputOpenRequest, OpenInput, PreparedInput, SourceQualification,
    StreamErrorFn,
};
use crate::{ProjectTake, ProjectTakeError, ProjectTakeRequest};
use rtrb::{Consumer, RingBuffer};

/// Ownership stays with the audio-thread controller until one terminal result.
pub(crate) struct PendingProjectTake {
    pub request: ProjectTakeRequest,
    pub engine_epoch: u64,
    pub result: Sender<Result<ProjectTake, ProjectTakeError>>,
    pub cancel: Arc<AtomicBool>,
    pub active: Arc<AtomicBool>,
    pub deadline: Instant,
}

#[derive(Clone, Copy)]
struct Frame {
    frame: u64,
    left: f32,
    right: f32,
}

const INVALID: u8 = 1;
const LOSS: u8 = 2;
const INPUT_FAILED: u8 = 3;

struct Route {
    frames: Consumer<Frame>,
    fault: Arc<AtomicU8>,
    next: u64,
    left: Vec<f32>,
    right: Vec<f32>,
}

pub(crate) struct ProjectTakeController<S> {
    // On unexpected drop, stop streams before the pending sender disconnects.
    streams: Vec<S>,
    routes: Vec<Route>,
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
        crate::validate_project_take(&pending.request)?;
        check_pending(&pending)?;
        let request = InputOpenRequest {
            engine_sample_rate: sample_rate,
        };
        let end = pending.request.first_frame + u64::from(pending.request.frame_count);
        let mut streams = Vec::new();
        let mut routes = Vec::new();
        let mut domain = None;
        let mut prepared = Vec::new();
        let mut stream_epochs = Vec::new();
        for endpoint in &pending.request.endpoints {
            check_pending(&pending)?;
            let open = B::open_project_input(request, &endpoint.endpoint, pending.engine_epoch)
                .map_err(|_| ProjectTakeError::UnqualifiedClock)?;
            let open =
                PreparedInput::new(open, request).map_err(|_| ProjectTakeError::InvalidRequest)?;
            let format = open.negotiated();
            if format.period_frames > crate::audio_thread::MAX_CALLBACK_FRAMES {
                return Err(ProjectTakeError::InvalidRequest);
            }
            if endpoint.left as usize >= format.channels
                || endpoint.right as usize >= format.channels
            {
                return Err(ProjectTakeError::InvalidRequest);
            }
            let q = open
                .qualification()
                .filter(|q| {
                    q.valid
                        && q.engine_epoch == pending.engine_epoch
                        && q.engine_epoch != 0
                        && q.domain_id != 0
                        && q.stream_epoch != 0
                })
                .ok_or(ProjectTakeError::UnqualifiedClock)?;
            if domain.is_some_and(|id| id != q.domain_id) {
                return Err(ProjectTakeError::UnqualifiedClock);
            }
            if stream_epochs.contains(&q.stream_epoch) {
                return Err(ProjectTakeError::UnqualifiedClock);
            }
            stream_epochs.push(q.stream_epoch);
            domain = Some(q.domain_id);
            prepared.push((
                open,
                format,
                q,
                endpoint.left as usize,
                endpoint.right as usize,
            ));
        }
        check_pending(&pending)?;
        for (open, format, q, left, right) in prepared {
            check_pending(&pending)?;
            let (mut producer, consumer) = RingBuffer::new(pending.request.frame_count as usize);
            let fault = Arc::new(AtomicU8::new(0));
            let callback_fault = Arc::clone(&fault);
            let first = pending.request.first_frame;
            let expected_channels = format.channels;
            let period_frames = format.period_frames;
            let capture: CaptureFn = Box::new(move |data, channels, block| {
                let valid = block.filter(|b| {
                    b.valid
                        && b.domain_id == q.domain_id
                        && b.engine_epoch == q.engine_epoch
                        && b.stream_epoch == q.stream_epoch
                });
                let Some(block) = valid else {
                    callback_fault.store(INVALID, Ordering::Release);
                    return;
                };
                if channels != expected_channels
                    || channels == 0
                    || !data.len().is_multiple_of(channels)
                    || data.len() / channels > period_frames
                {
                    callback_fault.store(INVALID, Ordering::Release);
                    return;
                }
                for (offset, samples) in data.chunks_exact(channels).enumerate() {
                    let Some(source) = block.first_frame.checked_add(offset as u64) else {
                        callback_fault.store(INVALID, Ordering::Release);
                        return;
                    };
                    let Some(frame) = translate(source, q) else {
                        callback_fault.store(INVALID, Ordering::Release);
                        return;
                    };
                    if frame >= first
                        && frame < end
                        && producer
                            .push(Frame {
                                frame,
                                left: samples[left],
                                right: samples[right],
                            })
                            .is_err()
                    {
                        callback_fault.store(LOSS, Ordering::Release);
                        return;
                    }
                }
            });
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
                left: Vec::with_capacity(pending.request.frame_count as usize),
                right: Vec::with_capacity(pending.request.frame_count as usize),
            });
        }
        Ok(Self {
            pending,
            streams,
            routes,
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
        let end = self.pending.request.first_frame + u64::from(self.pending.request.frame_count);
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
                let Ok(frame) = route.frames.pop() else {
                    break;
                };
                if frame.frame != route.next {
                    failure = failure.or(Some(ProjectTakeError::InputFailed));
                    break;
                }
                route.next += 1;
                route.left.push(frame.left);
                route.right.push(frame.right);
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
            if route.frames.pop().is_ok() {
                failure = failure.or(Some(ProjectTakeError::InputFailed));
            }
        }
        let result = if let Some(error) = failure {
            Err(error)
        } else {
            let mut channels = Vec::with_capacity(self.routes.len() * 2);
            for route in self.routes {
                channels.push(route.left);
                channels.push(route.right);
            }
            Ok(ProjectTake {
                first_frame: self.pending.request.first_frame,
                channels,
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

fn translate(source: u64, q: SourceQualification) -> Option<u64> {
    if source >= q.source_anchor_frame {
        q.engine_anchor_frame
            .checked_add(source - q.source_anchor_frame)
    } else {
        q.engine_anchor_frame
            .checked_sub(q.source_anchor_frame - source)
    }
}

fn fault_error(fault: u8) -> Option<ProjectTakeError> {
    match fault {
        INVALID => Some(ProjectTakeError::UnqualifiedClock),
        LOSS => Some(ProjectTakeError::Overflow),
        INPUT_FAILED => Some(ProjectTakeError::InputFailed),
        _ => None,
    }
}
