//! What `clap_plugin.plugin_data` points to: everything one instance owns.
//! Dropping it releases all of it, the editor's X window included.

use crate::tone::Tone;

pub(crate) struct Instance {
    pub(crate) tone: Tone,
    /// Only `[main-thread]` GUI callbacks lock this, so the audio thread
    /// never meets it.
    #[cfg(target_os = "linux")]
    pub(crate) editor: std::sync::Mutex<Option<crate::gui::Editor>>,
}

impl Instance {
    pub(crate) fn new() -> Self {
        Self {
            tone: Tone::new(),
            #[cfg(target_os = "linux")]
            editor: std::sync::Mutex::new(None),
        }
    }
}
