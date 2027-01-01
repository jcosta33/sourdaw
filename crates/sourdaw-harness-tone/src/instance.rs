//! What `clap_plugin.plugin_data` points to: everything one instance owns.
//! Dropping it releases all of it, the editor's X window included.

use crate::tone::Tone;
use std::sync::atomic::AtomicU8;

pub(crate) struct Instance {
    pub(crate) tone: Tone,
    #[cfg(target_os = "linux")]
    pub(crate) gesture: Option<crate::gesture::Gesture>,
    pub(crate) transport_observations: Option<AtomicU8>,
    /// Only `[main-thread]` GUI callbacks lock this, so the audio thread
    /// never meets it.
    #[cfg(target_os = "linux")]
    pub(crate) editor: std::sync::Mutex<Option<crate::gui::Editor>>,
}

impl Instance {
    pub(crate) fn new(
        state_witness: bool,
        host: *const clap_sys::host::clap_host,
        gesture: bool,
    ) -> Self {
        #[cfg(not(target_os = "linux"))]
        let _ = (host, gesture);
        Self {
            tone: Tone::new(),
            #[cfg(target_os = "linux")]
            gesture: gesture.then(|| crate::gesture::Gesture::new(host)),
            transport_observations: if state_witness {
                Some(AtomicU8::new(0))
            } else {
                None
            },
            #[cfg(target_os = "linux")]
            editor: std::sync::Mutex::new(None),
        }
    }
}
