//! CLAP editor lifecycle, window requests and resize policy.

mod requests;
mod resize;
mod window;

#[cfg(unix)]
pub(super) use requests::join_editor_pump;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct EditorResizePolicy {
    pub(super) can_resize: bool,
    pub(super) aspect_ratio: Option<f64>,
}
