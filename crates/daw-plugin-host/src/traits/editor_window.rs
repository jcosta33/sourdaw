//! The editor window seam: window operations, resize constraints and plugin
//! asks.

use std::sync::Arc;
use std::time::Duration;

/// Host-supplied resize of the native window one plugin's editor is drawn into.
///
/// Every format lets a plugin ask its host for a different editor size —
/// VST3 through `IPlugFrame::resizeView`, CLAP through
/// `clap_host_gui::request_resize` — and none of them can be answered by
/// returning a value, because the ask arrives from inside the plugin rather than
/// from a host call. So the host installs the one thing the backend cannot do
/// for itself: change the size of the window it was handed a handle to.
///
/// Seam vocabulary rather than a VST3 one, and shared rather than owned, because
/// the backend hands a clone to whichever host object the format routes the
/// request through. Called on the control path only.
pub type EditorWindowResizer = Arc<dyn Fn(u32, u32) + Send + Sync>;

/// The host window an open editor is drawn into, as the control path
/// addresses it when it answers what the plugin asked of that window.
///
/// The asks arrive from inside the plugin — CLAP's `gui.request_show`,
/// `request_hide`, `closed` and `resize_hints_changed` are all
/// `[thread-safe]` — so the backend only records them, and the host carries
/// them out later. Answering takes both halves of this seam: plugin calls
/// that belong to the thread owning the window, and window operations.
pub trait EditorWindowHost: Send + Sync {
    /// Make the window visible without taking focus from the DAW.
    fn show(&self);

    /// Hide the window, leaving the editor parented into it.
    fn hide(&self);

    /// Whether the user may drag this window's edges.
    fn set_resizable(&self, resizable: bool);

    /// Constrain the window's aspect ratio (`Some(width / height)`) or clear it (`None`).
    fn set_aspect_ratio(&self, _aspect_ratio: Option<f64>) {}

    /// End the window. Only after the editor has left it.
    fn destroy(&self);

    /// Run `work` on the thread that owns this window, and return once it has
    /// run. `Err` means it did not run and never will.
    fn run_on_window_thread(&self, work: Box<dyn FnOnce() + Send>) -> Result<(), String>;

    /// [`Self::run_on_window_thread`], giving up with `Err` once `deadline` has
    /// passed with `work` not yet started. Work already started is waited out.
    /// For a caller on a timer, whose next tick retries work withdrawn unrun.
    /// The default waits as long as [`Self::run_on_window_thread`] does.
    fn run_on_window_thread_within(
        &self,
        work: Box<dyn FnOnce() + Send>,
        _deadline: Duration,
    ) -> Result<(), String> {
        self.run_on_window_thread(work)
    }
}

/// Shared because the backend keeps it for the editor's life and hands a clone
/// to whoever answers the plugin's asks.
pub type SharedEditorWindow = Arc<dyn EditorWindowHost>;

/// What the plugin asked of its editor's window since the host last looked.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EditorWindowAsks {
    /// The newest show or hide request; an older one it overrides is moot.
    pub visibility: Option<EditorVisibility>,
    /// The plugin reported that its editor is gone.
    pub closed: Option<EditorClosed>,
    /// The plugin's resize constraints changed and must be read again.
    pub resize_hints_changed: bool,
}

impl EditorWindowAsks {
    pub fn is_empty(&self) -> bool {
        self.visibility.is_none() && self.closed.is_none() && !self.resize_hints_changed
    }
}

/// Which way a plugin asked its editor window to go.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditorVisibility {
    Show,
    Hide,
}

/// A plugin's report that its editor ended on its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EditorClosed {
    /// Whether the plugin already released its editor resources. When it has,
    /// the host acknowledges with `destroy` and must not call into the view.
    pub was_destroyed: bool,
}

/// The display scale a backend assumes until the host states one.
///
/// One converts nothing, which is the right answer wherever a format's editor
/// rect is already in the units the host's window seam speaks — and the only
/// answer that cannot be wrong when nothing has been measured.
pub const DEFAULT_EDITOR_CONTENT_SCALE: f64 = 1.0;
