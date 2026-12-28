//! Editor capabilities, windows, and deferred connection messages.

use super::*;

impl super::Vst3Wrapper {
    // ── Editor ──────────────────────────────────────────────────────────

    /// Whether this plugin offers an editor.
    ///
    /// `createView` is the only question VST3 has, and asking it creates a real
    /// view — so the answer is cached and the probe runs once per instance. The
    /// first ask runs on whatever thread made it, which makes the first ask the
    /// caller's to place: the load path is that first ask, and it carries the
    /// question to the shell's UI thread (`editor_support_on_ui_thread` in
    /// `sourdaw-native`) before any window exists, so every later capability
    /// read — the engine record's own flag, `is_plugin_gui_supported`, the open
    /// path's pre-check — answers from this cache and creates no view at all.
    pub fn has_editor(&self) -> bool {
        *self.has_editor.get_or_init(|| {
            self.instance
                .controller()
                .is_some_and(plugin_offers_an_editor)
        })
    }

    /// Create the plugin's editor and attach it to the native window `parent`
    /// names, returning the size the host window has to be.
    ///
    /// Crate-internal, and that is what makes it safe to call: the one caller is
    /// [`AudioPlugin::open_gui`], and `parent` is the handle the desktop shell
    /// produced for this platform's editor window and keeps alive until the
    /// editor is closed. That is the whole of what [`Vst3Editor::open`] asks of
    /// its caller, so this function discharges the contract rather than passing
    /// it on to a trait that models the same handle as safe for every backend.
    pub(crate) fn open_editor(&mut self, parent: *mut c_void) -> Result<EditorSize, Vst3Error> {
        if self.editor.is_some() {
            return Err(Vst3Error::EditorAlreadyOpen {
                name: self.instance.name().to_string(),
            });
        }
        let controller = self
            .instance
            .controller()
            .ok_or_else(|| Vst3Error::NoEditController {
                name: self.instance.name().to_string(),
            })?;

        // SAFETY: `parent` reaches here only from `AudioPlugin::open_gui`, whose
        // argument is the live native window handle the shell created for this
        // editor and destroys only after the editor is closed, and the control
        // claim is what serialises this call against the rest of the instance.
        let editor = unsafe {
            Vst3Editor::open(
                controller,
                parent,
                self.instance.name(),
                EditorSession::current(),
                self.editor_window.clone(),
                self.editor_scale,
            )
        }?;
        let size = editor.size();
        self.editor = Some(editor);
        Ok(size)
    }

    /// Detach and release the editor. A plugin with none open has nothing to do.
    pub fn close_editor(&mut self) {
        self.editor = None;
    }

    /// The open editor, for a host-initiated resize or a size read.
    pub fn editor(&self) -> Option<&Vst3Editor> {
        self.editor.as_ref()
    }

    /// The open editor, or why there is nothing to address.
    ///
    /// Every host-initiated editor operation starts here, and names the plugin
    /// in its refusal: the caller reaches this from a window event, where "no
    /// editor" is a report about one instance among several.
    pub(in crate::vst3_wrapper) fn open_editor_or_refuse(&self) -> Result<&Vst3Editor, Vst3Error> {
        self.editor.as_ref().ok_or_else(|| Vst3Error::NoOpenEditor {
            name: self.instance.name().to_string(),
        })
    }
    /// Deliver messages the plugin's halves sent each other through the host.
    ///
    /// VST3 routes an `IMessage` from one connection point to the other, and a
    /// plugin may send one from its processor — where re-entering the peer
    /// directly would run plugin code on the audio thread. The host's own
    /// connection proxies park every message instead; this hands them on, and
    /// the control path calls it wherever it already visits the plugin.
    pub fn deliver_deferred_messages(&self) {
        for pending in self.instance.host.state.take_deferred_messages() {
            let point = match pending.target {
                MessageTarget::Component => self.instance.component_connection.as_ref(),
                MessageTarget::Controller => self.instance.controller_connection.as_ref(),
            };
            let Some(point) = point else {
                continue;
            };
            // SAFETY: the connection point is live for as long as this wrapper
            // is, and the message is owned by `pending` for this call.
            unsafe {
                point.notify(pending.message.as_ptr());
            }
        }
    }
}
