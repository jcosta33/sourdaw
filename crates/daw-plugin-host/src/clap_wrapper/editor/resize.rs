//! CLAP editor window requests, scaling and resize policy.

use super::super::error::ClapError;
#[cfg(feature = "engine-owned-command-fixture")]
use super::super::fixture::record_gui_lifecycle_thread;
use super::super::instance::ClapWrapper;
use super::EditorResizePolicy;
use crate::traits::EditorWindowAsks;
use crate::traits::EditorWindowResizer;
use crate::traits::SharedEditorWindow;
use clap_sys::ext::gui::clap_gui_resize_hints;
use clap_sys::ext::gui::CLAP_WINDOW_API_COCOA;
#[cfg(target_os = "windows")]
use clap_sys::ext::gui::CLAP_WINDOW_API_WIN32;
#[cfg(target_os = "linux")]
use clap_sys::ext::gui::CLAP_WINDOW_API_X11;
use std::ffi::CStr;

impl ClapWrapper {
    /// Get the platform-specific window API string for CLAP.
    pub(in crate::clap_wrapper) fn platform_api() -> &'static CStr {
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
    /// The CLAP GUI contract: set_scale is "an absolute GUI scaling factor" for APIs
    /// in physical pixels, and should not be used for one "rel[ying] upon
    /// logical pixels" — which is exactly what it says about cocoa. Telling a
    /// cocoa editor a 2.0 host scale double-sizes it, because the OS already
    /// applied that scale in logical size; JUCE wrappers honor the call, so the
    /// host is the one who must not make it.
    pub(in crate::clap_wrapper) fn scale_applies_to(api: &CStr) -> bool {
        api != CLAP_WINDOW_API_COCOA
    }

    /// How many plugin-stated units one logical window unit is worth here.
    ///
    /// The CLAP GUI contract states editor sizes in physical pixels for win32 and x11, and in
    /// logical pixels for cocoa — the same split [`Self::scale_applies_to`]
    /// encodes, because it is the same clause of the spec. The shell's window
    /// seam is logical everywhere, so a physical-pixel API converts by the
    /// display scale and cocoa converts by nothing.
    ///
    /// A scale nothing could be sized by converts nothing rather than
    /// destroying every size that crosses.
    pub(in crate::clap_wrapper) fn plugin_units_per_logical_unit(&self) -> f64 {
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
    pub(in crate::clap_wrapper) fn scaled_size(
        (width, height): (u32, u32),
        factor: f64,
    ) -> (u32, u32) {
        let convert = |value: u32| {
            (f64::from(value) * factor)
                .round()
                .clamp(1.0, f64::from(u32::MAX)) as u32
        };
        (convert(width), convert(height))
    }

    /// A size the plugin stated, in the logical units the window seam sizes in.
    pub(in crate::clap_wrapper) fn to_logical_units(&self, size: (u32, u32)) -> (u32, u32) {
        Self::scaled_size(size, 1.0 / self.plugin_units_per_logical_unit())
    }

    /// A size the host holds, in the units this platform's `gui` extension
    /// speaks.
    pub(in crate::clap_wrapper) fn to_plugin_units(&self, size: (u32, u32)) -> (u32, u32) {
        Self::scaled_size(size, self.plugin_units_per_logical_unit())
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
    pub(in crate::clap_wrapper) fn release_editor_window_resizer(&mut self) {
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

    /// Resize the window this editor is drawn into, where the host gave one.
    ///
    /// Absent for a caller that opened the editor with no window — the scan
    /// worker and the tests both do — in which case there is nothing to move.
    pub(in crate::clap_wrapper) fn resize_host_window(&self, width: u32, height: u32) {
        if let Some(resize) = self.editor_resizer.as_ref() {
            resize(width, height);
        }
    }

    /// Whether the plugin accepts a size the host chose.
    ///
    /// `clap_plugin_gui.can_resize` is the plugin's own answer, and a plugin
    /// that does not implement it has not said yes: the CLAP GUI contract defines the whole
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
    /// policy they imply. Per the CLAP GUI contract, `preserve_aspect_ratio` applies
    /// only when both axes are resizable and both ratio dimensions are positive.
    pub(in crate::clap_wrapper) fn editor_resize_policy(&self) -> EditorResizePolicy {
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
    /// The CLAP GUI contract's own host-driven sequence: ask `adjust_size` for a size the plugin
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
}
