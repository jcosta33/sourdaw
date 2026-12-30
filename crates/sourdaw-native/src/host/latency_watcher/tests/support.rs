//! Shared fixtures and UI-thread test doubles for the latency watcher tests.

use super::super::signals::PLUGIN_LATENCY_CHANGED_EVENT;
use super::super::EnginePlugins;
use crate::events::EventSink;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::ui_thread::{UiThread, UiThreadError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Default)]
pub(super) struct RecordingEventSink {
    pub(super) events: Mutex<Vec<(String, serde_json::Value)>>,
}

impl EventSink for RecordingEventSink {
    fn emit_json(&self, event: &str, payload: serde_json::Value) {
        self.events
            .lock()
            .expect("event log")
            .push((event.to_string(), payload));
    }
}

/// One engine-owned instance holding a fixture that declares
/// `staged_latency` frames and has flagged a restart if `flagged`.
pub(super) fn sweep_fixture(
    staged_latency: u32,
    flagged: bool,
) -> (
    EnginePlugins,
    Arc<crate::host::native_bridge::SharedHostedPlugin>,
) {
    use crate::state::EnginePluginInstanceData;
    use daw_engine::timeline::DeviceKind;
    use daw_plugin_host::ClapWrapper;
    use std::collections::HashMap;

    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Sweep Fixture", vec![], false);
    wrapper.set_engine_owned_command_fixture_latency_samples(staged_latency);
    if flagged {
        // The flag the [thread-safe] callback leaves, without the
        // process-wide hint: the sweep is called directly here, the way
        // the watcher's loop calls it after taking the hint itself.
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_latency_dirty();
    }

    let runtime: Arc<crate::host::native_bridge::SharedHostedPlugin> = Arc::new(
        crate::host::native_bridge::SharedHostedPlugin::new(wrapper.into()),
    );
    let mut map = HashMap::new();
    map.insert(
        "inst-1".to_string(),
        EnginePluginInstanceData {
            engine_plugin_id: 11,
            runtime: Arc::clone(&runtime),
            name: "Sweep Fixture".to_string(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
        },
    );

    (Arc::new(Mutex::new(map)), runtime)
}

/// A UI thread that is never the caller's, and runs what it is handed
/// inline while counting it.
#[derive(Default)]
pub(super) struct InlineUiThread {
    lent: std::sync::atomic::AtomicUsize,
}

impl InlineUiThread {
    pub(super) fn lent(&self) -> usize {
        self.lent.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl UiThread for InlineUiThread {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<crate::host::ui_thread::UiThreadTask>,
    ) -> Result<(), UiThreadError> {
        self.lent.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        task.run();
        Ok(())
    }
}

pub(super) fn latency_events(sink: &RecordingEventSink) -> usize {
    sink.events
        .lock()
        .expect("event log")
        .iter()
        .filter(|(event, _)| event == PLUGIN_LATENCY_CHANGED_EVENT)
        .count()
}

/// A UI thread that announces each task it is handed and holds it until
/// the test lets it run: a shell busy with something else.
struct ParkingUiThread {
    posted: Mutex<std::sync::mpsc::Sender<()>>,
    release: Mutex<std::sync::mpsc::Receiver<()>>,
}

impl UiThread for ParkingUiThread {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<crate::host::ui_thread::UiThreadTask>,
    ) -> Result<(), UiThreadError> {
        let _ = self.posted.lock().expect("posted channel").send(());
        let _ = self.release.lock().expect("release channel").recv();
        task.run();
        Ok(())
    }
}

/// Whether the audio thread could claim `runtime` while `requery` sat
/// parked on a UI thread that had not yet taken its restart.
pub(super) fn seam_free_while_the_restart_is_parked(
    runtime: &SharedHostedPlugin,
    requery: impl FnOnce(&dyn UiThread) + Send,
) -> bool {
    let (posted, was_posted) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    let ui = ParkingUiThread {
        posted: Mutex::new(posted),
        release: Mutex::new(released),
    };
    std::thread::scope(|scope| {
        let requerying = scope.spawn(|| requery(&ui));
        was_posted
            .recv_timeout(Duration::from_secs(10))
            .expect("the restart must be handed to the UI thread");
        let free = runtime.try_claim_control().is_some();
        release.send(()).expect("the UI thread is parked");
        requerying.join().expect("the requery should not panic");
        free
    })
}
