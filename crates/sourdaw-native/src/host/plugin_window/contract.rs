use std::ffi::c_void;

use crate::host::ui_thread::UiThread;

/// Why an editor window could not be created or addressed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginWindowError {
    /// The window handle is of a windowing system no plugin GUI is hosted on.
    UnsupportedPlatform,
    /// A shell delivered a native handle of the wrong width.
    HandleLength { expected: usize, actual: usize },
    /// The host has no window server to create a window on.
    NoWindowServer,
    /// The shell's own reason, text this crate does not generate.
    Shell(String),
}

impl std::fmt::Display for PluginWindowError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsupportedPlatform => f.write_str("Unsupported platform for plugin GUI"),
            Self::HandleLength { expected, actual } => write!(
                f,
                "Native window handle must be {} bytes, got {}",
                expected, actual
            ),
            Self::NoWindowServer => f.write_str("This host cannot create plugin editor windows"),
            Self::Shell(reason) => f.write_str(reason),
        }
    }
}

impl std::error::Error for PluginWindowError {}

/// A shell implementation's reason for refusing a window.
impl From<String> for PluginWindowError {
    fn from(reason: String) -> Self {
        Self::Shell(reason)
    }
}

/// Whether a plugin editor window still needs `always_on_top`.
///
/// Only when the platform refused, or had no, parent window. A parented editor
/// already sits above the DAW and only the DAW: Windows owner windows are always
/// above their owner, macOS `addChildWindow` orders the child above its parent,
/// and X11/Wayland `transient_for` tells the WM the same thing. Keeping
/// `always_on_top` on top of that is what put plugin editors above unrelated
/// applications — a floating editor covering a browser while the DAW is in the
/// background is not the professional convention. Without a parent the flag is
/// the only thing keeping the editor reachable, so it stays.
///
/// Parenting is not a free equivalence, and the difference is deliberate. On
/// macOS `addChildWindow` also makes the child *follow the parent's moves*: drag
/// the main window and every open editor travels with it, which a separately
/// placed floating editor would not do. Established hosts accept exactly this
/// tradeoff — correct z-order and correct focus behaviour are worth more to a
/// working musician than independently parked editor windows — and so does
/// Sourdaw.
pub fn plugin_editor_needs_always_on_top(parented: bool) -> bool {
    !parented
}

/// One live editor window.
///
/// Commands address a window by label through [`PluginWindowHost`], because the
/// recorded label is what survives across them. This handle outlives
/// `open_plugin_gui` for one reason: a plugin editor resizes *itself*, at any
/// point while it is open and from inside its own call into the host, and the
/// resizer it is given has to reach a window without a command to carry it. An
/// implementation therefore holds a label rather than a live window object, and
/// tolerates being asked to size a window the platform has already ended.
pub trait PluginEditorWindow: Send + Sync {
    /// The native handle to hand the plugin, already cast for this platform.
    fn native_handle_ptr(&self) -> Result<*mut c_void, PluginWindowError>;

    /// Resize to the plugin's preferred editor size, in logical units.
    ///
    /// Returns only once the shell has applied the request to its window. A
    /// plugin mid-handshake is told the size it was granted the instant this
    /// returns — VST3 states that order outright, and an editor told it before
    /// the host acted lays itself out against the old size — so an
    /// implementation that merely queued the request would answer for work it
    /// had not done.
    ///
    /// Applied, not granted: on X11 and Wayland a content-size call is a request
    /// to the window manager, which may honour it late or not at all, and no
    /// host can promise otherwise. What the caller may rely on is the ordering —
    /// the shell's own resize ran before this returned — which is the same thing
    /// conventional hosts rely on when they answer `onSize` right after asking
    /// the platform.
    fn set_size(&self, width: u32, height: u32);

    /// Whether the user may drag this window's edges.
    ///
    /// Stated after the editor opens rather than at creation, because that is
    /// where the answer first exists: both formats answer it through a view the
    /// plugin has not created yet. A window is therefore built fixed and widened
    /// here, which is the safe order — a window the user cannot drag until the
    /// editor is up costs nothing, and one that could be dragged before the
    /// plugin was asked can be dragged to a size it refuses.
    fn set_resizable(&self, resizable: bool);

    /// Constrain the window's aspect ratio (`Some(width / height)`) or clear it (`None`).
    fn set_aspect_ratio(&self, _aspect_ratio: Option<f64>) {}

    /// The display scale this window was created at.
    ///
    /// A plugin editor is not always sized in the same units the window is: VST3
    /// states its editor rect in physical pixels on Windows and X11, and expects
    /// to be told the scale it is running at. The shell is the only side that
    /// can measure it, so it reports it here, once, at creation.
    ///
    /// The default is [`daw_plugin_host::DEFAULT_EDITOR_CONTENT_SCALE`], for an
    /// implementation with no display to measure — the scan worker and the tests
    /// both have none.
    fn scale_factor(&self) -> f64 {
        daw_plugin_host::DEFAULT_EDITOR_CONTENT_SCALE
    }

    /// Make the window visible and give it focus.
    fn show_and_focus(&self);

    /// Destroy the window. Used on every failure path after creation.
    fn destroy(&self);

    /// Make the window visible without taking focus from the DAW.
    fn show(&self);

    /// Hide the window, leaving the editor parented into it.
    fn hide(&self);

    /// Run `work` on the thread this window lives on, and return once it has
    /// run — in place when the caller already is that thread. `Err` means it
    /// did not run and never will.
    ///
    /// Here because the asks a plugin makes of its window arrive long after the
    /// command that opened it returned, and answering them calls into the
    /// editor, which both formats bind to this thread.
    fn run_on_ui_thread(&self, work: Box<dyn FnOnce() + Send>) -> Result<(), String>;

    /// [`Self::run_on_ui_thread`], giving up with `Err` once `deadline` has
    /// passed with `work` not yet started; see
    /// [`UiThread::run_on_ui_thread_within`]. The default waits as long as
    /// [`Self::run_on_ui_thread`] does.
    fn run_on_ui_thread_within(
        &self,
        work: Box<dyn FnOnce() + Send>,
        _deadline: std::time::Duration,
    ) -> Result<(), String> {
        self.run_on_ui_thread(work)
    }
}

/// Apply one editor resize on the UI thread, and return only once it has been
/// applied.
///
/// [`PluginEditorWindow::set_size`]'s ordering contract, in one place, because
/// it is the whole difference between a resize and a resize request: a plugin
/// reads the answer as the size its window now has. A resize raised on the UI
/// thread — a view laying itself out inside its own attach — is applied where it
/// stands; one raised anywhere else crosses and waits there.
///
/// The outcome is discarded for the same reason a fire-and-forget window call
/// discards its status: a window the shell no longer has is not a failure of the
/// resize, and a plugin mid-handshake has nowhere to be told about one.
pub fn apply_editor_size_on_ui_thread<Ui: UiThread + ?Sized>(
    ui: &Ui,
    apply: impl FnOnce() + Send + 'static,
) {
    let _ = crate::host::ui_thread::call_on_ui_thread(ui, apply);
}

/// Creates and addresses the native windows plugin editors are drawn into, and
/// is the thread they live on.
pub trait PluginWindowHost: UiThread {
    /// Whether the shell still holds a live window for this label, which is the
    /// question the open path asks as "is this editor still open?".
    ///
    /// A window whose OS close is being torn down answers false: it is hidden
    /// and unaddressable from the moment the close is stopped, and an open
    /// racing that teardown must not read it as an editor still being open —
    /// the refusal that produces is for a window the user watched disappear.
    fn window_exists(&self, label: &str) -> bool;

    /// Create a hidden, bare native window for one plugin editor.
    ///
    /// The implementation owns two things the body cannot express: owning the
    /// window by the DAW window (falling back to
    /// [`plugin_editor_needs_always_on_top`] when the platform refuses), and
    /// wiring the OS-close path — when the platform asks to end this window, the
    /// shell must run [`crate::commands::plugin_gui::reset_plugin_gui_state_after_os_close`]
    /// for `(instance_id, label)`, off the event thread and before the window is
    /// destroyed. Without that wiring a title-bar close leaves the plugin's
    /// internal GUI alive and the instance permanently unopenable; with it in
    /// the wrong order it un-parents the plugin's child window from a parent the
    /// platform has already destroyed.
    ///
    /// That wiring is attached here, at creation — before the window is
    /// published to `plugin_windows` — and not after the caller finishes
    /// sizing and showing: a window that exists with no close handling is a
    /// leak, and the trait has no "wire this later" step to defer it to. The
    /// consequence is that the reset path must tolerate a close event for a
    /// window that was never published, which it does: label removal is
    /// compare-and-remove against an absent entry, and `close_gui` returns
    /// early when the plugin's GUI was never opened.
    fn create_editor_window(
        &self,
        label: &str,
        title: &str,
        instance_id: &str,
    ) -> Result<Box<dyn PluginEditorWindow>, PluginWindowError>;

    /// Destroy the window with this label, if it still exists.
    fn destroy_window(&self, label: &str);

    /// Hide the window with this label, if it still exists.
    fn hide_window(&self, label: &str);

    /// Show the window with this label, if it still exists.
    fn show_window(&self, label: &str);
}

/// Window host for a process with no window server attached: the scan worker,
/// the tests, and the Node addon until packet E4 wires real windows.
///
/// Creation fails rather than silently succeeding — an editor that reports
/// itself open with no window behind it is worse than one that refuses.
pub struct NoWindowHost;

/// No shell, so no thread of its own: the defaults run editor calls where the
/// caller stands, which is the only thread there is.
impl UiThread for NoWindowHost {}

impl PluginWindowHost for NoWindowHost {
    fn window_exists(&self, _label: &str) -> bool {
        false
    }

    fn create_editor_window(
        &self,
        _label: &str,
        _title: &str,
        _instance_id: &str,
    ) -> Result<Box<dyn PluginEditorWindow>, PluginWindowError> {
        Err(PluginWindowError::NoWindowServer)
    }

    fn destroy_window(&self, _label: &str) {}

    fn hide_window(&self, _label: &str) {}

    fn show_window(&self, _label: &str) {}
}
