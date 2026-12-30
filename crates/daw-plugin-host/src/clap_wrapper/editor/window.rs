//! The CLAP editor window: opening, closing and visibility on the plugin's GUI extension.

use super::super::error::ClapError;
#[cfg(feature = "engine-owned-command-fixture")]
use super::super::fixture::observe_vendor_call;
#[cfg(feature = "engine-owned-command-fixture")]
use super::super::fixture::record_gui_lifecycle_thread;
use super::super::instance::ClapWrapper;
use crate::traits::EditorClosed;
use crate::traits::EditorVisibility;
use clap_sys::ext::gui::clap_plugin_gui;
use clap_sys::ext::gui::clap_window;
use clap_sys::ext::gui::clap_window_handle;
use std::ffi::c_void;

impl ClapWrapper {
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

        if let Some(is_supported) = gui.is_api_supported {
            // SAFETY: the extension's callback, matched as `Some`, on the live
            // instance `self.plugin`; `api` is a static NUL-terminated CLAP API id.
            if !unsafe { is_supported(self.plugin, api.as_ptr(), false) } {
                return Err(ClapError::EmbeddedGuiUnsupported {
                    name: self.name.clone(),
                });
            }
        }

        let create = gui.create.ok_or(ClapError::GuiNoCreate)?;
        // SAFETY: the extension's `create`, unwrapped above, on the live instance with
        // the static API id; no editor is open (`gui_open` checked above).
        if !unsafe { create(self.plugin, api.as_ptr(), false) } {
            return Err(ClapError::GuiCreateFailed {
                name: self.name.clone(),
            });
        }

        // The host's stated display scale, defaulting to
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

        let mut width: u32 = 800;
        let mut height: u32 = 600;
        if let Some(get_size) = gui.get_size {
            // SAFETY: the extension's callback, matched as `Some`, on the live
            // instance after `create`, with two live out-parameters.
            unsafe { get_size(self.plugin, &mut width, &mut height) };
        }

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

    /// End the editor session the plugin ended. **Window thread only.**
    ///
    /// The CLAP GUI contract: with `was_destroyed` the host must call `destroy` to acknowledge,
    /// and the view is already gone, so it is not hidden first. The window is
    /// destroyed last, once the editor has left it; the shell's close path then
    /// drops the editor record and tells the renderer the editor closed, as it
    /// does for a window the user closed.
    pub(in crate::clap_wrapper) fn acknowledge_editor_closed(&mut self, closed: EditorClosed) {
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
    pub(in crate::clap_wrapper) fn apply_editor_visibility(
        &mut self,
        visibility: EditorVisibility,
    ) {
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
    pub(in crate::clap_wrapper) unsafe fn open_gui_extension(&self) -> Option<&clap_plugin_gui> {
        if self.gui_ext.is_null() || self.plugin.is_null() || !self.gui_open {
            return None;
        }
        // SAFETY: non-null (checked above); the plugin's extension struct from load,
        // valid while the instance `self` owns is alive, which bounds the borrow.
        Some(unsafe { &*self.gui_ext })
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
