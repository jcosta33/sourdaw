use crate::project_take;
use crate::EngineHandle;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// A bounded native input request in engine frames.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectTakeRequest {
    pub first_frame: u64,
    pub frame_count: u32,
    pub endpoints: Vec<ProjectTakeEndpoint>,
}

/// A stereo selection from a named input endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectTakeEndpoint {
    pub endpoint: String,
    pub left: u32,
    pub right: u32,
}

/// A completed take, in request endpoint order.
#[derive(Debug, PartialEq)]
pub struct ProjectTake {
    pub first_frame: u64,
    pub channels: Vec<Vec<f32>>,
}

/// A bounded set of track selections sharing qualified endpoint streams.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupedProjectTakeRequest {
    pub first_frame: u64,
    pub frame_count: u32,
    pub routes: Vec<GroupedProjectTakeRoute>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupedProjectTakeRoute {
    pub track_id: String,
    pub endpoint: String,
    pub selection: ProjectTakeSelection,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectTakeSelection {
    Mono(u32),
    Stereo(u32, u32),
}

#[derive(Debug, PartialEq)]
pub struct GroupedProjectTake {
    pub first_frame: u64,
    pub tracks: Vec<GroupedProjectTakeTrack>,
}

#[derive(Debug, PartialEq)]
pub struct GroupedProjectTakeTrack {
    pub track_id: String,
    pub channels: Vec<Vec<f32>>,
}

pub struct GroupedProjectTakeTicket {
    ticket: ProjectTakeTicket,
    tracks: Vec<(String, usize)>,
}

impl GroupedProjectTakeTicket {
    pub fn wait(self) -> Result<GroupedProjectTake, ProjectTakeError> {
        let take = self.ticket.wait()?;
        if take.channels.len() != self.tracks.iter().map(|(_, count)| count).sum::<usize>() {
            return Err(ProjectTakeError::InputFailed);
        }
        let mut channels = take.channels.into_iter();
        let tracks = self
            .tracks
            .into_iter()
            .map(|(track_id, count)| GroupedProjectTakeTrack {
                track_id,
                channels: channels.by_ref().take(count).collect(),
            })
            .collect();
        Ok(GroupedProjectTake {
            first_frame: take.first_frame,
            tracks,
        })
    }
}

/// Why a project take could not be captured.
#[derive(Debug, PartialEq, Eq)]
pub enum ProjectTakeError {
    InvalidRequest,
    UnqualifiedClock,
    Interrupted,
    Deadline,
    InputFailed,
    Overflow,
    Busy,
}

pub struct ProjectTakeTicket {
    receiver: std::sync::mpsc::Receiver<Result<ProjectTake, ProjectTakeError>>,
    cancel: Arc<AtomicBool>,
}

impl ProjectTakeTicket {
    pub fn wait(self) -> Result<ProjectTake, ProjectTakeError> {
        self.receiver
            .recv()
            .unwrap_or(Err(ProjectTakeError::Interrupted))
    }
}

impl Drop for ProjectTakeTicket {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}

const PROJECT_TAKE_MAX_ENDPOINTS: usize = 2;
const GROUPED_TAKE_MAX_CHANNELS: usize = 32;
const PROJECT_TAKE_MAX_FRAMES: u32 = 65_536;
const MAX_SAFE_JS_INTEGER: u64 = 9_007_199_254_740_991;

fn validate_project_take_window(
    first_frame: u64,
    frame_count: u32,
) -> Result<(), ProjectTakeError> {
    if frame_count == 0
        || frame_count > PROJECT_TAKE_MAX_FRAMES
        || first_frame
            .checked_add(u64::from(frame_count))
            .is_none_or(|end| end > MAX_SAFE_JS_INTEGER)
    {
        return Err(ProjectTakeError::InvalidRequest);
    }
    Ok(())
}

fn validate_project_take(request: &ProjectTakeRequest) -> Result<(), ProjectTakeError> {
    validate_project_take_window(request.first_frame, request.frame_count)?;
    if request.endpoints.is_empty() || request.endpoints.len() > PROJECT_TAKE_MAX_ENDPOINTS {
        return Err(ProjectTakeError::InvalidRequest);
    }
    for (index, endpoint) in request.endpoints.iter().enumerate() {
        if endpoint.endpoint.is_empty()
            || endpoint.left == endpoint.right
            || request.endpoints[..index]
                .iter()
                .any(|previous| previous.endpoint == endpoint.endpoint)
        {
            return Err(ProjectTakeError::InvalidRequest);
        }
    }
    Ok(())
}

impl EngineHandle {
    /// Enqueue a bounded take; dropping its ticket cancels the capture.
    pub fn request_project_take(
        &mut self,
        request: ProjectTakeRequest,
    ) -> Result<ProjectTakeTicket, ProjectTakeError> {
        validate_project_take(&request)?;
        self.enqueue_project_take(project_take::PendingRequest::Legacy(request))
    }

    fn enqueue_project_take(
        &mut self,
        request: project_take::PendingRequest,
    ) -> Result<ProjectTakeTicket, ProjectTakeError> {
        let (sender, receiver) = std::sync::mpsc::channel();
        let cancel = Arc::new(AtomicBool::new(false));
        let pending = project_take::PendingProjectTake {
            request,
            engine_epoch: self.instance_id,
            result: sender,
            cancel: Arc::clone(&cancel),
            active: Arc::new(AtomicBool::new(true)),
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(10),
        };
        self.audio_thread.request_project_take(pending)?;
        Ok(ProjectTakeTicket { receiver, cancel })
    }

    pub fn request_grouped_project_take(
        &mut self,
        request: GroupedProjectTakeRequest,
    ) -> Result<GroupedProjectTakeTicket, ProjectTakeError> {
        validate_project_take_window(request.first_frame, request.frame_count)?;
        if request.routes.is_empty() || request.routes.len() > GROUPED_TAKE_MAX_CHANNELS {
            return Err(ProjectTakeError::InvalidRequest);
        }
        let mut plan: Vec<project_take::EndpointPlan> = Vec::new();
        let mut tracks = Vec::new();
        let mut count = 0;
        for route in request.routes {
            if route.track_id.is_empty()
                || route.endpoint.is_empty()
                || tracks.iter().any(|(id, _)| id == &route.track_id)
            {
                return Err(ProjectTakeError::InvalidRequest);
            }
            let selection = match route.selection {
                ProjectTakeSelection::Mono(channel) => vec![channel],
                ProjectTakeSelection::Stereo(left, right) if left != right => vec![left, right],
                ProjectTakeSelection::Stereo(_, _) => return Err(ProjectTakeError::InvalidRequest),
            };
            let width = selection.len();
            if count + width > GROUPED_TAKE_MAX_CHANNELS {
                return Err(ProjectTakeError::InvalidRequest);
            }
            let index = match plan.iter().position(|p| p.endpoint == route.endpoint) {
                Some(index) => index,
                None => {
                    if plan.len() == PROJECT_TAKE_MAX_ENDPOINTS {
                        return Err(ProjectTakeError::InvalidRequest);
                    }
                    plan.push(project_take::EndpointPlan {
                        endpoint: route.endpoint,
                        selections: Vec::new(),
                    });
                    plan.len() - 1
                }
            };
            for channel in selection {
                plan[index].selections.push(project_take::ChannelSelection {
                    source: channel as usize,
                    destination: count,
                });
                count += 1;
            }
            tracks.push((route.track_id, width));
        }
        let pending = project_take::PendingRequest::Grouped {
            first_frame: request.first_frame,
            frame_count: request.frame_count,
            groups: plan,
        };
        let ticket = self.enqueue_project_take(pending)?;
        Ok(GroupedProjectTakeTicket { ticket, tracks })
    }
}
