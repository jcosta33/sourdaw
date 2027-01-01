//! The format-neutral trait the application asks of any loaded plugin.

use super::editor_window::{EditorWindowAsks, EditorWindowResizer, SharedEditorWindow};
use super::error::PluginError;

use crate::parameter_events::PluginParameterEventQueue;
use crate::params::PluginParameter;

use std::ffi::c_void;
use std::sync::Arc;

/// What the application asks of any loaded plugin, whatever format it is.
///
/// The GUI four carry honest defaults rather than being absent: a format
/// backend that has no editor answers "no editor" instead of leaving the caller
/// to discover the type it is really holding. Nothing downcasts through this
/// trait — that escape hatch is what let the CLAP-only assumption leak into
/// `sourdaw-native`'s state layer in the first place.
pub trait AudioPlugin: Send + Sync {
    /// Process a block of audio.
    /// `inputs`: slice of channel buffers (e.g., [left_in, right_in])
    /// `outputs`: slice of mutable channel buffers (e.g., [left_out, right_out])
    /// `num_samples`: number of samples per channel to process
    fn process(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]], num_samples: usize);

    /// Set a parameter value (typically 0.0 to 1.0 normalized)
    fn set_parameter(&mut self, param_id: u32, value: f64);

    /// Get all parameters exposed by the plugin.
    ///
    /// Values only: `display_text` is always `None`, because the plugin's text
    /// is one callback per parameter and the caller holds the instance's
    /// control gate for the whole enumeration. Ask [`Self::parameter_value_text`]
    /// for text, one parameter at a time.
    fn get_parameters(&self) -> Vec<PluginParameter>;

    /// The plugin's own text for `value` of one parameter, in the unit
    /// `get_parameters` reports values in.
    ///
    /// `None` when the plugin offers no text for it: no text call, a refusal,
    /// or an empty answer. Control path only, never the audio callback.
    fn parameter_value_text(&self, _param_id: u32, _value: f64) -> Option<String> {
        None
    }

    /// The opaque binary state of the plugin, or why the plugin would not give
    /// it.
    ///
    /// Fallible because a refusal and an empty state are different answers, and
    /// only the first one must never be written over a project's last good save.
    fn get_state(&self) -> Result<Vec<u8>, PluginError>;

    /// Set the opaque binary state of the plugin.
    fn set_state(&mut self, state: &[u8]) -> Result<(), PluginError>;

    /// The plugin's display name.
    ///
    /// The default is what a caller can truthfully say about a plugin whose
    /// backend does not report a name.
    fn get_name(&self) -> &str {
        "Plugin"
    }

    /// Whether the plugin provides an editor of its own.
    ///
    /// Defaults to `false`: a backend that cannot host an editor has none, and
    /// that is an answer rather than a gap.
    fn has_gui(&self) -> bool {
        false
    }

    /// Open the plugin's editor, parenting it into the given native handle.
    fn open_gui(&mut self, _handle_ptr: *mut c_void) -> Result<(u32, u32), PluginError> {
        Err(PluginError::GuiUnsupported)
    }

    /// Close the plugin's editor. A plugin with no editor has nothing to close.
    fn close_gui(&mut self) {}

    /// Install the host's editor-window resizer, before the editor is opened.
    ///
    /// Installed rather than passed to `open_gui` because the request it answers
    /// arrives after the open has returned, from inside the plugin. The default
    /// is empty for the same reason the rest of the GUI four carry defaults: a
    /// backend with no editor has no resize to answer.
    fn set_editor_window_resizer(&mut self, _resize: EditorWindowResizer) {}

    /// State the display scale the editor's host window runs at, before the
    /// editor is opened.
    ///
    /// Installed rather than passed to `open_gui` for the same reason the
    /// resizer is: it is a property of the window, which exists before the
    /// editor does. A backend that is never told one keeps
    /// [`crate::traits::DEFAULT_EDITOR_CONTENT_SCALE`].
    fn set_editor_content_scale(&mut self, _scale: f64) {}

    /// Whether the plugin's editor accepts a size the *host* chose.
    /// **Control path only.**
    ///
    /// Asked once the editor is open, because it is the open view that answers
    /// it — VST3 through `canResize`, CLAP through `gui.can_resize`. The host
    /// window follows: a fixed-size editor gets a window the user cannot drag,
    /// because a frame that moves around an editor that cannot follow it leaves
    /// the editor drawing outside its window.
    ///
    /// The default is `false`, which is the truthful answer for a backend with
    /// no editor to resize.
    fn editor_can_resize(&self) -> bool {
        false
    }

    /// Aspect ratio (`width / height`) the open editor asks the host window to
    /// preserve while resizing, or `None` for free-form resizing or a fixed-size
    /// editor. **Control path only.**
    ///
    /// Default is `None`: VST3 has no equivalent hint, and a backend with no
    /// open editor has no constraint to state.
    fn editor_aspect_ratio(&self) -> Option<f64> {
        None
    }

    /// Resize the editor because the host's window was resized, reporting the
    /// size the plugin constrained the request to. **Control path only.**
    ///
    /// The answer is the size the window must end at, and it is often not the
    /// size that was asked for: every format lets the plugin rewrite a host
    /// request into one its layout will actually run at — VST3 through
    /// `checkSizeConstraint`, CLAP through `gui.adjust_size` — and a host that
    /// kept its own number would leave the editor drawing outside its window.
    ///
    /// The window is resized before the plugin is told to move into it, on
    /// every backend. VST3 states that order outright and CLAP's editors depend
    /// on it just as much: a view told to lay out at a size its window has not
    /// taken yet lays out against the window it is still in.
    ///
    /// Every size crossing this seam — in and out, here and on every editor
    /// method beside it — is in the logical units the host's window seam sizes
    /// in. Both formats state editor sizes in physical pixels on Windows and
    /// X11, and converting to and from that is the backend's own business.
    ///
    /// The default refuses, because a backend with no editor has no size to
    /// negotiate.
    fn request_editor_size(
        &mut self,
        _width: u32,
        _height: u32,
    ) -> Result<(u32, u32), PluginError> {
        Err(PluginError::GuiUnsupported)
    }

    /// Restate the display scale for an editor that is already open, reporting
    /// the size its host window must take now. **Control path only.**
    ///
    /// Distinct from [`Self::set_editor_content_scale`], which states a scale for
    /// an editor that does not exist yet. A window that reaches a display of a
    /// different scale holds an editor laid out for the old one, and both halves
    /// of the answer have to move together: the plugin is told the new scale, and
    /// the size is renegotiated in the units that scale defines. Applying one
    /// without the other leaves the editor drawing at one density inside a window
    /// sized for another.
    ///
    /// The default refuses, for the same reason the resize does.
    fn apply_editor_content_scale(&mut self, _scale: f64) -> Result<(u32, u32), PluginError> {
        Err(PluginError::GuiUnsupported)
    }

    /// Carry out an editor resize the plugin asked for, reporting the size that
    /// was applied. **Control path only.**
    ///
    /// Two steps rather than one because the ask and the answer belong to
    /// different threads: the plugin states the size from inside its own
    /// callback, where the host may not touch a window server, and this reads it
    /// back where it may. `None` means nothing was pending, or the editor has no
    /// host window to resize.
    ///
    /// The default is empty because a format that answers its resize
    /// synchronously — VST3 does, on the frame the plugin calls into — has
    /// nothing left to apply here.
    fn apply_pending_editor_resize(&mut self) -> Option<(u32, u32)> {
        None
    }

    /// The window a pending editor resize is applied in, without taking it.
    /// **Control path only**; it makes no plugin call.
    ///
    /// `None` when nothing is pending or no window is installed. Lets a caller
    /// carry the apply to that window's thread rather than wait for the window
    /// server's answer where it stands.
    fn editor_window_with_pending_resize(&self) -> Option<SharedEditorWindow> {
        None
    }

    /// Install the window the editor is about to open into, so the asks the
    /// plugin makes of it later have somewhere to go. Released when the editor
    /// closes. The default ignores it: a format whose plugin cannot ask
    /// anything of its window has nothing to route.
    fn set_editor_window(&mut self, _window: SharedEditorWindow) {}

    /// The window to answer the plugin's pending editor-window asks through,
    /// without taking them. **Control path only**; it makes no plugin call.
    ///
    /// `None` when nothing is pending or no window is installed. Lets a caller
    /// learn where the asks go before it commits to the hop that takes them, so
    /// a hop that fails leaves them recorded.
    fn editor_window_with_pending_asks(&self) -> Option<SharedEditorWindow> {
        None
    }

    /// Take what the plugin asked of its editor window, with the window to
    /// answer it through. **Control path only**; it makes no plugin call.
    ///
    /// `None` when nothing is pending or no window is installed.
    fn take_editor_window_asks(&mut self) -> Option<(EditorWindowAsks, SharedEditorWindow)> {
        None
    }

    /// Carry out asks taken by [`Self::take_editor_window_asks`]. **On the
    /// thread that owns the editor's window**, because answering them calls
    /// into the editor.
    fn answer_editor_window_asks(&mut self, _asks: EditorWindowAsks) {}

    /// Read and clear the "plugin state changed" signal the plugin raised.
    /// **Control path only.**
    ///
    /// Read-and-clear rather than read, so one edit is reported once: the
    /// consumer turns it into a project-level dirty mark, and a flag left set
    /// would re-mark on every later wake.
    fn take_state_dirty(&mut self) -> bool {
        false
    }

    /// Read and clear the "my parameter list changed" signal the plugin raised.
    /// **Control path only.**
    ///
    /// Read-and-clear for the same reason as `take_state_dirty`: one rescan is
    /// answered once, and a flag left standing re-enumerates on every later wake.
    /// The default is `false` because a format that never raises the ask has
    /// nothing pending, which is an answer rather than a gap.
    fn take_parameters_rescan(&mut self) -> bool {
        false
    }

    /// Answer a request on the control path when the backend permits it.
    /// Inactive CLAP requests remain pending for the host main thread.
    ///
    /// The backend owns the state that decides whether to call the plugin or
    /// leave a processing instance to report its output in the next block.
    ///
    /// Reports whether the flush actually ran. `false` covers both "nothing was
    /// asked for", an inactive CLAP request awaiting the main thread, and
    /// an active processing instance whose output comes through `process()`.
    fn flush_parameters_off_audio_thread(&mut self) -> bool {
        false
    }

    /// The queue this plugin's own parameter events are captured into, or `None`
    /// for a backend that captures none.
    ///
    /// Handed out rather than drained through this trait because the drain must
    /// never wait on the plugin: a control path held by a long operation would
    /// otherwise stall every event behind it, and the queue exists precisely so
    /// the two are independent.
    fn parameter_event_queue(&self) -> Option<Arc<PluginParameterEventQueue>> {
        None
    }

    /// Whether the plugin accepts note events.
    ///
    /// The default is `true` because that is the answer the engine's plugin slot
    /// has always given for every plugin, and changing it here would change CLAP
    /// routing in a patch about a different format. It is a placeholder, not a
    /// fact: CLAP states this in `clap.note-ports`, and reading it there is
    /// still owed. A backend that can answer truthfully overrides this — the
    /// VST3 backend reads the plugin's own event bus declaration.
    fn accepts_midi(&self) -> bool {
        true
    }
}
