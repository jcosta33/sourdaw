use super::super::super::*;
use crate::host::plugin_window::PluginEditorWindow;
use crate::host::plugin_window::PluginWindowHost;
use crate::host::ui_thread::UiThread;
use crate::host::ui_thread::UiThreadTask;
use std::sync::Arc;
use std::sync::Mutex;

/// What this thread did immediately before the refused runtime went down.
///
/// The one ordering a refusal owes: `PLUGIN_RUNTIME_GATE` released, and only
/// then the plugin's own `deactivate`, `destroy` and `deinit_entry`.
pub(crate) fn event_before_teardown(events: &[TeardownEvent]) -> Option<TeardownEvent> {
    let teardown = events
        .iter()
        .position(|event| *event == TeardownEvent::RuntimeTornDown)?;
    teardown.checked_sub(1).map(|before| events[before])
}

/// A shell whose UI thread carries or refuses each hop in a scripted order,
/// and carries every hop past the end of the script.
///
/// A refusal is what a wedged main loop looks like from this side — the
/// real implementation gives up on its own deadline and reports the same
/// shape of error. A carried hop runs on the caller's thread, so a test
/// reading this thread's records still sees what the hop did.
///
/// A load hops three times: to construct the runtime, to ask its editor
/// support, and — when it refuses — to tear the runtime down again.
pub(crate) struct ScriptedUiWindowHost {
    pub(crate) carries: Mutex<std::collections::VecDeque<bool>>,
}

impl ScriptedUiWindowHost {
    pub(crate) fn new(carries: &[bool]) -> Self {
        Self {
            carries: Mutex::new(carries.iter().copied().collect()),
        }
    }

    /// Carries the construction and refuses the editor-support ask.
    pub(crate) fn refusing_the_editor_ask() -> Self {
        Self::new(&[true, false])
    }
}

impl UiThread for ScriptedUiWindowHost {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        let carries = self
            .carries
            .lock()
            .expect("hop script")
            .pop_front()
            .unwrap_or(true);
        if !carries {
            return Err("the shell's UI thread did not take the editor call"
                .to_string()
                .into());
        }
        task.run();
        Ok(())
    }
}

impl PluginWindowHost for ScriptedUiWindowHost {
    fn window_exists(&self, _label: &str) -> bool {
        false
    }

    fn create_editor_window(
        &self,
        _label: &str,
        _title: &str,
        _instance_id: &str,
    ) -> Result<Box<dyn PluginEditorWindow>, crate::host::plugin_window::PluginWindowError> {
        Err(crate::host::plugin_window::PluginWindowError::NoWindowServer)
    }

    fn destroy_window(&self, _label: &str) {}

    fn hide_window(&self, _label: &str) {}

    fn show_window(&self, _label: &str) {}
}
