//! CLAP editor lifecycle, window requests and resize policy.

use super::error::ClapError;
#[cfg(feature = "engine-owned-command-fixture")]
use super::fixture::observe_vendor_call;
#[cfg(feature = "engine-owned-command-fixture")]
use super::fixture::record_gui_lifecycle_thread;
use super::instance::ClapWrapper;
#[cfg(unix)]
use crate::clap_host::HostCallbackState;
#[cfg(unix)]
use crate::editor_run_loop::register_editor_run_loop;
#[cfg(unix)]
use crate::editor_run_loop::EditorRunLoopRegistration;
use crate::traits::EditorClosed;
use crate::traits::EditorVisibility;
use crate::traits::EditorWindowAsks;
use crate::traits::EditorWindowResizer;
use crate::traits::PluginHostRequestNotifier;
use crate::traits::SharedEditorWindow;
use clap_sys::ext::gui::clap_gui_resize_hints;
use clap_sys::ext::gui::clap_plugin_gui;
use clap_sys::ext::gui::clap_window;
use clap_sys::ext::gui::clap_window_handle;
use clap_sys::ext::gui::CLAP_WINDOW_API_COCOA;
#[cfg(target_os = "windows")]
use clap_sys::ext::gui::CLAP_WINDOW_API_WIN32;
#[cfg(target_os = "linux")]
use clap_sys::ext::gui::CLAP_WINDOW_API_X11;
#[cfg(unix)]
use clap_sys::plugin::clap_plugin;
use std::ffi::c_void;
use std::ffi::CStr;
#[cfg(unix)]
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct EditorResizePolicy {
    pub(super) can_resize: bool,
    pub(super) aspect_ratio: Option<f64>,
}

impl ClapWrapper {
    // ── GUI support ─────────────────────────────────────────────────────

    /// Returns true if the plugin provides a custom GUI.
    pub fn has_gui(&self) -> bool {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            // Recorded because the real VST3 backend answers this question with
            // a `createView` — an editor call — so a host that asks it on the
            // wrong thread is misbehaving in a way only the callee can see.
            fixture
                .editor_support_threads
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(std::thread::current().id());
            return fixture.has_gui;
        }

        !self.gui_ext.is_null()
    }

    /// Returns true if the GUI is currently open.
    pub fn is_gui_open(&self) -> bool {
        self.gui_open
    }

    /// Get the preferred GUI size (width, height) if the plugin has a GUI.
    /// Must be called AFTER gui.create() for most plugins.
    pub fn get_gui_size(&self) -> Option<(u32, u32)> {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            return if fixture.has_gui {
                Some((800, 600))
            } else {
                None
            };
        }

        if self.gui_ext.is_null() || self.plugin.is_null() {
            return None;
        }
        // SAFETY: non-null (checked above); `gui_ext` is the plugin's own extension
        // struct from load, valid while the instance `self` owns is alive.
        let gui = unsafe { &*self.gui_ext };
        let get_size = gui.get_size?;
        let mut width: u32 = 0;
        let mut height: u32 = 0;
        // SAFETY: `get_size` is the extension's callback, matched as `Some`, called on
        // the live instance `self.plugin` (non-null, checked above) with live out-params.
        if unsafe { get_size(self.plugin, &mut width, &mut height) } {
            Some((width, height))
        } else {
            None
        }
    }

    /// Get the platform-specific window API string for CLAP.
    pub(super) fn platform_api() -> &'static CStr {
        #[cfg(target_os = "macos")]
        {
            CLAP_WINDOW_API_COCOA
        }
        #[cfg(target_os = "windows")]
        {
            CLAP_WINDOW_API_WIN32
        }
        #[cfg(target_os = "linux")]
        {
            CLAP_WINDOW_API_X11
        }
    }

    /// Whether `clap_plugin_gui.set_scale` applies to a window API.
    ///
    /// gui.h's own rule: set_scale is "an absolute GUI scaling factor" for APIs
    /// in physical pixels, and should not be used for one "rel[ying] upon
    /// logical pixels" — which is exactly what it says about cocoa. Telling a
    /// cocoa editor a 2.0 host scale double-sizes it, because the OS already
    /// applied that scale in logical size; JUCE wrappers honor the call, so the
    /// host is the one who must not make it.
    pub(super) fn scale_applies_to(api: &CStr) -> bool {
        api != CLAP_WINDOW_API_COCOA
    }

    /// How many plugin-stated units one logical window unit is worth here.
    ///
    /// gui.h states editor sizes in physical pixels for win32 and x11, and in
    /// logical pixels for cocoa — the same split [`Self::scale_applies_to`]
    /// encodes, because it is the same clause of the spec. The shell's window
    /// seam is logical everywhere, so a physical-pixel API converts by the
    /// display scale and cocoa converts by nothing.
    ///
    /// A scale nothing could be sized by converts nothing rather than
    /// destroying every size that crosses.
    pub(super) fn plugin_units_per_logical_unit(&self) -> f64 {
        if !Self::scale_applies_to(Self::platform_api()) {
            return 1.0;
        }
        if self.editor_content_scale.is_finite() && self.editor_content_scale > 0.0 {
            self.editor_content_scale
        } else {
            crate::traits::DEFAULT_EDITOR_CONTENT_SCALE
        }
    }

    /// A size scaled by `factor`, rounded, and never scaled away to nothing: a
    /// window of zero extent is not a smaller editor, it is no editor.
    pub(super) fn scaled_size((width, height): (u32, u32), factor: f64) -> (u32, u32) {
        let convert = |value: u32| {
            (f64::from(value) * factor)
                .round()
                .clamp(1.0, f64::from(u32::MAX)) as u32
        };
        (convert(width), convert(height))
    }

    /// A size the plugin stated, in the logical units the window seam sizes in.
    pub(super) fn to_logical_units(&self, size: (u32, u32)) -> (u32, u32) {
        Self::scaled_size(size, 1.0 / self.plugin_units_per_logical_unit())
    }

    /// A size the host holds, in the units this platform's `gui` extension
    /// speaks.
    pub(super) fn to_plugin_units(&self, size: (u32, u32)) -> (u32, u32) {
        Self::scaled_size(size, self.plugin_units_per_logical_unit())
    }

    /// Open the plugin GUI, parenting it into the given native window handle.
    ///
    /// `handle_ptr` is the platform-specific handle:
    /// - macOS: NSView* (as *mut c_void)
    /// - Windows: HWND (as *mut c_void)
    /// - Linux: X11 Window ID (as c_ulong)
    ///
    /// CLAP GUI lifecycle (exact order):
    /// 1. gui.is_api_supported(api, false)
    /// 2. gui.create(api, false)
    /// 3. gui.set_scale(scale)
    /// 4. gui.get_size(&w, &h)
    /// 5. gui.set_parent(window)
    /// 6. gui.show()
    pub fn open_gui(&mut self, handle_ptr: *mut c_void) -> Result<(u32, u32), ClapError> {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            record_gui_lifecycle_thread(fixture);
            observe_vendor_call(fixture);
            if !fixture.has_gui {
                return Err(ClapError::GuiUnsupported);
            }
            if self.gui_open {
                return Err(ClapError::GuiAlreadyOpen);
            }

            self.host_state.discard_editor_window_asks();
            self.gui_open = true;
            return Ok((800, 600));
        }

        if self.gui_ext.is_null() || self.plugin.is_null() {
            return Err(ClapError::GuiUnsupported);
        }

        if self.gui_open {
            return Err(ClapError::GuiAlreadyOpen);
        }

        // Anything a previous editor asked of its window is about that window.
        self.host_state.discard_editor_window_asks();

        // SAFETY: non-null (checked above); `gui_ext` is the plugin's own extension
        // struct from load, valid while the instance `self` owns is alive.
        let gui = unsafe { &*self.gui_ext };
        let api = Self::platform_api();

        // 1. Check API support
        if let Some(is_supported) = gui.is_api_supported {
            // SAFETY: the extension's callback, matched as `Some`, on the live
            // instance `self.plugin`; `api` is a static NUL-terminated CLAP API id.
            if !unsafe { is_supported(self.plugin, api.as_ptr(), false) } {
                return Err(ClapError::EmbeddedGuiUnsupported {
                    name: self.name.clone(),
                });
            }
        }

        // 2. Create GUI
        let create = gui.create.ok_or(ClapError::GuiNoCreate)?;
        // SAFETY: the extension's `create`, unwrapped above, on the live instance with
        // the static API id; no editor is open (`gui_open` checked above).
        if !unsafe { create(self.plugin, api.as_ptr(), false) } {
            return Err(ClapError::GuiCreateFailed {
                name: self.name.clone(),
            });
        }

        // 3. Set scale — the host's stated display scale, defaulting to
        //    1.0 until one arrives. Called here because CLAP places it
        //    between create and get_size; a plugin that prefers the OS's
        //    own value ignores it, which the spec allows. Skipped for
        //    cocoa, whose logical-pixel sizes already carry the OS scale —
        //    see [`Self::scale_applies_to`].
        if Self::scale_applies_to(api) {
            if let Some(set_scale) = gui.set_scale {
                // SAFETY: the extension's callback, matched as `Some`, on the live
                // instance after a successful `create`.
                unsafe { set_scale(self.plugin, self.editor_content_scale) };
            }
        }

        // 4. Get size
        let mut width: u32 = 800;
        let mut height: u32 = 600;
        if let Some(get_size) = gui.get_size {
            // SAFETY: the extension's callback, matched as `Some`, on the live
            // instance after `create`, with two live out-parameters.
            unsafe { get_size(self.plugin, &mut width, &mut height) };
        }

        // 5. Set parent — build the clap_window with the native handle
        let window = clap_window {
            api: api.as_ptr(),
            specific: {
                #[cfg(target_os = "macos")]
                {
                    clap_window_handle { cocoa: handle_ptr }
                }
                #[cfg(target_os = "windows")]
                {
                    clap_window_handle { win32: handle_ptr }
                }
                #[cfg(target_os = "linux")]
                {
                    clap_window_handle {
                        x11: handle_ptr as u64,
                    }
                }
            },
        };

        if let Some(set_parent) = gui.set_parent {
            // SAFETY: the extension's callback, matched as `Some`, on the live
            // instance after `create`; `window` is a stack value alive for the call,
            // carrying the caller's native handle for this platform's API.
            if !unsafe { set_parent(self.plugin, &window) } {
                // Clean up
                if let Some(destroy) = gui.destroy {
                    // SAFETY: the extension's callback, matched as `Some`, destroying
                    // the editor `create` made above; it is not used again.
                    unsafe { destroy(self.plugin) };
                }
                return Err(ClapError::GuiSetParentFailed {
                    name: self.name.clone(),
                });
            }
        }

        // 6. Show
        if let Some(show) = gui.show {
            // SAFETY: the extension's callback, matched as `Some`, on the live
            // instance whose editor was created and parented above.
            unsafe { show(self.plugin) };
        }

        self.gui_open = true;
        // Reported in the window seam's units, like every other size that
        // leaves here: `get_size` answered in the plugin's.
        let opened = self.to_logical_units((width, height));
        eprintln!(
            "[CLAP] Opened GUI for '{}' ({}x{})",
            self.name, opened.0, opened.1
        );
        Ok(opened)
    }

    /// Install how the host resizes the window this editor is drawn into.
    ///
    /// Both halves of the answer move together: the wrapper holds the resizer
    /// the control path calls, and the host callback state holds the fact that
    /// there is one, because the plugin's own callback has to decide whether to
    /// accept a resize without reaching the wrapper.
    pub fn set_editor_window_resizer(&mut self, resize: EditorWindowResizer) {
        self.editor_resizer = Some(resize);
        self.host_state.set_editor_resize_available(true);
    }

    /// Stop answering resize requests. Called wherever the editor's host window
    /// stops existing.
    pub(super) fn release_editor_window_resizer(&mut self) {
        self.editor_resizer = None;
        self.editor_window = None;
        self.host_state.set_editor_resize_available(false);
    }

    /// Install the window this editor is drawn into, so what the plugin asks
    /// of it — to be shown, hidden, or closed, or to have its resizability
    /// re-read — has somewhere to go. Released with the resizer.
    pub fn set_editor_window(&mut self, window: SharedEditorWindow) {
        self.editor_window = Some(window);
    }

    /// The window the pending asks go to, leaving them recorded. Control path
    /// only; no plugin call.
    pub fn editor_window_with_pending_asks(&self) -> Option<SharedEditorWindow> {
        if !self.host_state.has_pending_editor_window_asks() {
            return None;
        }
        self.editor_window.clone()
    }

    /// The window a pending `request_resize` is applied in, leaving the size
    /// recorded. Control path only; no plugin call.
    pub fn editor_window_with_pending_resize(&self) -> Option<SharedEditorWindow> {
        if !self.host_state.has_pending_editor_resize() {
            return None;
        }
        self.editor_window.clone()
    }

    /// Take what the plugin asked of its editor window, with the window to
    /// answer it through. Control path only; no plugin call.
    ///
    /// Nothing is taken while no window is installed: the asks wait for the
    /// next open, which discards them as belonging to a window that is gone.
    pub fn take_editor_window_asks(&mut self) -> Option<(EditorWindowAsks, SharedEditorWindow)> {
        let window = self.editor_window.clone()?;
        let asks = self.host_state.take_editor_window_asks();
        if asks.is_empty() {
            return None;
        }
        Some((asks, window))
    }

    /// Carry out what the plugin asked of its editor window. **On the thread
    /// that owns the window** — every answer calls into the editor.
    ///
    /// A closed editor is answered alone: the other asks were about a view
    /// that no longer exists.
    pub fn answer_editor_window_asks(&mut self, asks: EditorWindowAsks) {
        if let Some(closed) = asks.closed {
            self.acknowledge_editor_closed(closed);
            return;
        }
        if let Some(visibility) = asks.visibility {
            self.apply_editor_visibility(visibility);
        }
        if asks.resize_hints_changed {
            let policy = self.editor_resize_policy();
            if let Some(window) = self.editor_window.as_ref() {
                window.set_resizable(policy.can_resize);
                window.set_aspect_ratio(policy.aspect_ratio);
            }
        }
    }

    /// End the editor session the plugin ended. **Window thread only.**
    ///
    /// gui.h: with `was_destroyed` the host must call `destroy` to acknowledge,
    /// and the view is already gone, so it is not hidden first. The window is
    /// destroyed last, once the editor has left it; the shell's close path then
    /// drops the editor record and tells the renderer the editor closed, as it
    /// does for a window the user closed.
    pub(super) fn acknowledge_editor_closed(&mut self, closed: EditorClosed) {
        let window = self.editor_window.clone();

        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            record_gui_lifecycle_thread(fixture);
            self.gui_open = false;
            self.release_editor_window_resizer();
            if let Some(window) = window {
                window.destroy();
            }
            return;
        }

        if self.gui_open && !self.gui_ext.is_null() && !self.plugin.is_null() {
            // SAFETY: non-null (checked above); `gui_ext` is the plugin's own extension
            // struct from load, valid while the instance `self` owns is alive.
            let gui = unsafe { &*self.gui_ext };
            if !closed.was_destroyed {
                if let Some(hide) = gui.hide {
                    // SAFETY: the extension's callback, matched as `Some`, on the live
                    // instance whose editor the plugin reports closed but not destroyed.
                    unsafe { hide(self.plugin) };
                }
            }
            if let Some(destroy) = gui.destroy {
                // SAFETY: the extension's callback, matched as `Some`, acknowledging the
                // editor the plugin reported closed; `gui_open` is cleared below so no
                // later close destroys it again.
                unsafe { destroy(self.plugin) };
            }
        }

        self.gui_open = false;
        self.release_editor_window_resizer();
        if let Some(window) = window {
            window.destroy();
        }
    }

    /// Show or hide the editor and its window together. **Window thread only.**
    pub(super) fn apply_editor_visibility(&mut self, visibility: EditorVisibility) {
        let Some(window) = self.editor_window.clone() else {
            return;
        };

        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            record_gui_lifecycle_thread(fixture);
            match visibility {
                EditorVisibility::Show => window.show(),
                EditorVisibility::Hide => window.hide(),
            }
            return;
        }

        // SAFETY: window thread, which is `open_gui_extension`'s contract; the
        // extension outlives this borrow of `self`.
        let gui = unsafe { self.open_gui_extension() };
        match visibility {
            EditorVisibility::Show => {
                if let Some(show) = gui.and_then(|gui| gui.show) {
                    // SAFETY: the extension's callback, matched as `Some`, on the live
                    // instance whose editor is open (`open_gui_extension` returned it).
                    unsafe { show(self.plugin) };
                }
                window.show();
            }
            EditorVisibility::Hide => {
                if let Some(hide) = gui.and_then(|gui| gui.hide) {
                    // SAFETY: the extension's callback, matched as `Some`, on the live
                    // instance whose editor is open (`open_gui_extension` returned it).
                    unsafe { hide(self.plugin) };
                }
                window.hide();
            }
        }
    }

    /// Resize the window this editor is drawn into, where the host gave one.
    ///
    /// Absent for a caller that opened the editor with no window — the scan
    /// worker and the tests both do — in which case there is nothing to move.
    pub(super) fn resize_host_window(&self, width: u32, height: u32) {
        if let Some(resize) = self.editor_resizer.as_ref() {
            resize(width, height);
        }
    }

    /// The `gui` extension of an editor that is open, or nothing.
    ///
    /// Every host-initiated editor operation asks for this first: `can_resize`,
    /// `adjust_size` and `set_size` are all `[main-thread]` calls against a GUI
    /// that exists, and asking a plugin whose editor was never created is a call
    /// into a plugin state the format does not define.
    ///
    /// # Safety
    /// The returned reference borrows the plugin's own extension struct, which
    /// lives as long as the plugin does. Control path only.
    pub(super) unsafe fn open_gui_extension(&self) -> Option<&clap_plugin_gui> {
        if self.gui_ext.is_null() || self.plugin.is_null() || !self.gui_open {
            return None;
        }
        // SAFETY: non-null (checked above); the plugin's extension struct from load,
        // valid while the instance `self` owns is alive, which bounds the borrow.
        Some(unsafe { &*self.gui_ext })
    }

    /// Whether the plugin accepts a size the host chose.
    ///
    /// `clap_plugin_gui.can_resize` is the plugin's own answer, and a plugin
    /// that does not implement it has not said yes: gui.h defines the whole
    /// host-driven resize sequence as reachable only when it returns true.
    pub fn editor_can_resize(&self) -> bool {
        self.editor_resize_policy().can_resize
    }

    /// Aspect ratio (`width / height`) the open editor asks the host window to
    /// preserve while resizing, or `None` for free-form resizing or a
    /// fixed-size editor.
    pub fn editor_aspect_ratio(&self) -> Option<f64> {
        self.editor_resize_policy().aspect_ratio
    }

    /// Read both `can_resize` and `get_resize_hints` once into the window
    /// policy they imply. Per CLAP `gui.h`, `preserve_aspect_ratio` applies
    /// only when both axes are resizable and both ratio dimensions are positive.
    pub(super) fn editor_resize_policy(&self) -> EditorResizePolicy {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            return EditorResizePolicy {
                can_resize: fixture.editor_resizable && self.gui_open,
                aspect_ratio: None,
            };
        }

        // SAFETY: control path only, which is `open_gui_extension`'s contract; the
        // extension outlives this borrow of `self`.
        let Some(gui) = (unsafe { self.open_gui_extension() }) else {
            return EditorResizePolicy {
                can_resize: false,
                aspect_ratio: None,
            };
        };
        let Some(can_resize) = gui.can_resize else {
            return EditorResizePolicy {
                can_resize: false,
                aspect_ratio: None,
            };
        };
        // SAFETY: the extension's callback, matched as `Some`, on the live instance
        // whose editor is open (`open_gui_extension` returned `Some`).
        if !unsafe { can_resize(self.plugin) } {
            return EditorResizePolicy {
                can_resize: false,
                aspect_ratio: None,
            };
        }
        let Some(get_resize_hints) = gui.get_resize_hints else {
            return EditorResizePolicy {
                can_resize: true,
                aspect_ratio: None,
            };
        };
        let mut hints = clap_gui_resize_hints {
            can_resize_horizontally: true,
            can_resize_vertically: true,
            preserve_aspect_ratio: false,
            aspect_ratio_width: 0,
            aspect_ratio_height: 0,
        };
        // SAFETY: the extension's callback, matched as `Some`, on the live instance
        // whose editor is open, with one live out-parameter.
        if !unsafe { get_resize_hints(self.plugin, &mut hints) } {
            return EditorResizePolicy {
                can_resize: true,
                aspect_ratio: None,
            };
        }
        let can_resize = hints.can_resize_horizontally || hints.can_resize_vertically;
        let both_axes = hints.can_resize_horizontally && hints.can_resize_vertically;
        let aspect_ratio = if both_axes
            && hints.preserve_aspect_ratio
            && hints.aspect_ratio_width > 0
            && hints.aspect_ratio_height > 0
        {
            Some(f64::from(hints.aspect_ratio_width) / f64::from(hints.aspect_ratio_height))
        } else {
            None
        };
        EditorResizePolicy {
            can_resize,
            aspect_ratio,
        }
    }

    /// Resize the editor because the host's window was resized, reporting the
    /// size the plugin adjusted the request to. **Control path only.**
    ///
    /// gui.h's own host-driven sequence: ask `adjust_size` for a size the plugin
    /// will run at, then hand it that size through `set_size`. The host window
    /// moves between the two — the order VST3 states outright, and the one every
    /// embedded editor depends on, because a plugin told to lay out at a size
    /// its window has not taken yet lays out against the window it is still in.
    ///
    /// A plugin that refuses the adjusted size leaves the host holding a window
    /// it moved for nothing, so the refusal puts the window back before it is
    /// reported.
    ///
    /// The size arrives and leaves in the window seam's logical units; the
    /// plugin is asked and told in its own, which on win32 and x11 are physical
    /// pixels.
    pub fn request_editor_size(
        &mut self,
        width: u32,
        height: u32,
    ) -> Result<(u32, u32), ClapError> {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            record_gui_lifecycle_thread(fixture);
            if !self.gui_open {
                return Err(ClapError::FixtureNoEditorToResize);
            }
            self.resize_host_window(width, height);
            return Ok((width, height));
        }

        if !self.editor_can_resize() {
            return Err(ClapError::NoResizableEditor {
                name: self.name.clone(),
            });
        }

        let previous = self.get_gui_size();
        let (mut granted_width, mut granted_height) = self.to_plugin_units((width, height));
        // SAFETY: control path only, which is `open_gui_extension`'s contract; the
        // extension outlives this borrow of `self`.
        let Some(gui) = (unsafe { self.open_gui_extension() }) else {
            return Err(ClapError::NoEditorToResize {
                name: self.name.clone(),
            });
        };

        if let Some(adjust_size) = gui.adjust_size {
            // SAFETY: the extension's callback, matched as `Some`, on the live instance
            // with an open editor, with two live out-parameters.
            if !unsafe { adjust_size(self.plugin, &mut granted_width, &mut granted_height) } {
                return Err(ClapError::EditorSizeRefused {
                    name: self.name.clone(),
                });
            }
        }

        let granted = self.to_logical_units((granted_width, granted_height));
        self.resize_host_window(granted.0, granted.1);

        if let Some(set_size) = gui.set_size {
            // SAFETY: the extension's callback, matched as `Some`, on the live instance
            // with an open editor.
            if !unsafe { set_size(self.plugin, granted_width, granted_height) } {
                if let Some(previous) = previous {
                    let (width, height) = self.to_logical_units(previous);
                    self.resize_host_window(width, height);
                }
                return Err(ClapError::AdjustedSizeRefused {
                    name: self.name.clone(),
                });
            }
        }

        Ok(granted)
    }

    /// Restate the display scale for an editor that is already open, reporting
    /// the size its host window must take now. **Control path only.**
    ///
    /// The scale is kept as well as applied, so an editor closed and reopened on
    /// the display it was moved to opens at the scale it is on. The size is
    /// re-read rather than assumed: `set_scale` is what makes a plugin lay itself
    /// out at the new density, and `get_size` is the only way to learn what that
    /// came to.
    pub fn apply_editor_content_scale(&mut self, scale: f64) -> Result<(u32, u32), ClapError> {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            record_gui_lifecycle_thread(fixture);
            let Some((width, height)) = self.get_gui_size().filter(|_| self.gui_open) else {
                return Err(ClapError::FixtureNoEditorToRescale);
            };
            self.editor_content_scale = scale;
            self.resize_host_window(width, height);
            return Ok((width, height));
        }

        if !(scale.is_finite() && scale > 0.0) {
            return Err(ClapError::InvalidContentScale {
                name: self.name.clone(),
                scale,
            });
        }
        self.editor_content_scale = scale;

        // SAFETY: control path only, which is `open_gui_extension`'s contract; the
        // extension outlives this borrow of `self`.
        let Some(gui) = (unsafe { self.open_gui_extension() }) else {
            return Err(ClapError::NoEditorToRescale {
                name: self.name.clone(),
            });
        };
        // Skipped for cocoa for the same reason the open path skips it:
        // its logical sizes already carry the OS scale.
        if Self::scale_applies_to(Self::platform_api()) {
            if let Some(set_scale) = gui.set_scale {
                // SAFETY: the extension's callback, matched as `Some`, on the live
                // instance with an open editor.
                unsafe { set_scale(self.plugin, scale) };
            }
        }

        let stated = self
            .get_gui_size()
            .ok_or_else(|| ClapError::NoSizeAtScale {
                name: self.name.clone(),
            })?;
        // Converted through the scale just stored: what the plugin lays out at
        // the new density is stated in its own units, and the window it sits in
        // is sized in the seam's.
        let (width, height) = self.to_logical_units(stated);
        self.resize_host_window(width, height);
        Ok((width, height))
    }

    /// Apply a size the plugin asked for through `clap_host_gui.request_resize`,
    /// reporting what was applied. Control path only — it reaches the shell's
    /// window server.
    pub fn apply_pending_editor_resize(&mut self) -> Option<(u32, u32)> {
        let requested = self.host_state.take_editor_resize()?;
        let resize = self.editor_resizer.as_ref()?;
        // The plugin asked in its own units; the window is sized in the seam's.
        let (width, height) = self.to_logical_units(requested);
        resize(width, height);
        Some((width, height))
    }

    /// Install the wake fired for this host's `[main-thread]` asks, answered off
    /// the calling thread. First install wins; a second call reports `false`.
    pub fn set_plugin_host_request_notifier(&self, notifier: PluginHostRequestNotifier) -> bool {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(observe) = self
            .command_fixture
            .as_ref()
            .and_then(|fixture| fixture.notifier_install_observer.as_ref())
        {
            observe();
        }
        self.host_state.set_request_notifier(notifier)
    }
}

impl ClapWrapper {
    /// Close (hide + destroy) the plugin GUI.
    pub fn close_gui(&mut self) {
        // Before the early returns below: whether the plugin had an editor to
        // destroy or not, this instance no longer has a host window, and a
        // resize accepted against one that is gone is a resize nothing applies.
        self.release_editor_window_resizer();

        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            record_gui_lifecycle_thread(fixture);
            observe_vendor_call(fixture);
            self.gui_open = false;
            return;
        }

        if self.gui_ext.is_null() || self.plugin.is_null() || !self.gui_open {
            return;
        }

        // SAFETY: non-null (checked above); `gui_ext` is the plugin's own extension
        // struct from load, valid while the instance `self` owns is alive.
        let gui = unsafe { &*self.gui_ext };

        if let Some(hide) = gui.hide {
            // SAFETY: the extension's callback, matched as `Some`, on the live instance
            // whose editor is open (`gui_open` checked above).
            unsafe { hide(self.plugin) };
        }
        if let Some(destroy) = gui.destroy {
            // SAFETY: the extension's callback, matched as `Some`, destroying the open
            // editor; `gui_open` is cleared below so it is not destroyed twice.
            unsafe { destroy(self.plugin) };
        }

        self.gui_open = false;
        eprintln!("[CLAP] Closed GUI for '{}'", self.name);
    }
}

/// Hand an instance's run loop the plugin it delivers to, then put it in the
/// shared editor pump. Timers and descriptors the plugin registered during
/// `init` are already in the run loop, and fire from the next pass.
///
/// # Safety
/// `plugin` must be the live, initialised instance whose `host_data` is
/// `host_state`, called on its main thread, and the returned registration must
/// be dropped before the instance is destroyed.
#[cfg(unix)]
pub(super) unsafe fn join_editor_pump(
    host_state: &HostCallbackState,
    plugin: *const clap_plugin,
) -> EditorRunLoopRegistration {
    // SAFETY: the live, initialised instance on its main thread, outliving the
    // registration returned below (this fn's contract).
    unsafe { host_state.run_loop().attach(plugin) };
    register_editor_run_loop(Arc::clone(host_state.run_loop()))
}
