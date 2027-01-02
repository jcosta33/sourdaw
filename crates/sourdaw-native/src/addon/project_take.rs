use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProjectTakeWireRequest {
    pub(super) first_frame: u64,
    pub(super) frame_count: u32,
    pub(super) endpoints: Vec<ProjectTakeWireEndpoint>,
    pub(super) wav_path: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProjectTakeWireEndpoint {
    pub(super) endpoint: String,
    pub(super) left: u32,
    pub(super) right: u32,
}

/// Ordered left/right pairs, each channel encoded as f32 little-endian bytes.
#[napi(object)]
pub struct ProjectTakeWireResult {
    pub first_frame: f64,
    pub channels: Vec<Buffer>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct GroupedProjectTakeWireRequest {
    pub(super) first_frame: u64,
    pub(super) frame_count: u32,
    pub(super) routes: Vec<GroupedProjectTakeWireRoute>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct GroupedProjectTakeWireRoute {
    pub(super) track_id: String,
    pub(super) endpoint: String,
    pub(super) selection: GroupedProjectTakeWireSelection,
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum GroupedProjectTakeWireSelection {
    Mono { channel: u32 },
    Stereo { left: u32, right: u32 },
}

#[napi(object)]
pub struct GroupedProjectTakeWireTrack {
    pub track_id: String,
    pub channels: Vec<Buffer>,
}

#[napi(object)]
pub struct GroupedProjectTakeWireResult {
    pub first_frame: f64,
    pub tracks: Vec<GroupedProjectTakeWireTrack>,
}
