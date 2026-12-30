use super::super::*;
use super::support::*;
use crate::events::EventSink;
use crate::events::NoopEventSink;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::host::plugin_window::PluginEditorWindow;
use crate::host::plugin_window::PluginWindowHost;
use crate::host::ui_thread::UiThread;
use crate::host::ui_thread::UiThreadTask;
use crate::state::AppState;
use std::sync::Arc;
use std::sync::Mutex;

/// The OS-close path reaches the same lifecycle from the shell's own report
/// rather than from a command, and it is the path a title-bar click takes.
#[test]
fn an_os_close_runs_the_plugins_gui_lifecycle_on_the_shell_thread() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "engine-owned-fixture", true);
    let windows = DedicatedUiWindowHost::start();
    let opened = crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");
    assert!(opened.is_open);
    let label = state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .get("engine-owned-fixture")
        .cloned()
        .expect("the open must have recorded a window");

    crate::block_on_test(reset_plugin_gui_state_after_os_close(
        "engine-owned-fixture",
        &label,
        &windows,
        &state,
        &NoopEventSink,
    ));

    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "an OS close must reach the plugin on the shell's thread too"
    );
}

/// The shell hides a window the OS is closing the moment it stops the close,
/// but the reset its report schedules runs here only after the report
/// crosses the shell — and a reopen clicked into that gap found the
/// recorded window still present and was refused for an editor the user had
/// already watched disappear. The reopen must open instead: it claims the
/// stale record, closes the editor behind it, and opens its own — and the
/// report landing late names an opening that was replaced, so it may not
/// touch the editor now on screen.
#[test]
fn a_reopen_racing_the_os_close_reset_opens_rather_than_refusing() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "engine-owned-fixture", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");
    let closed_label = state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .get("engine-owned-fixture")
        .cloned()
        .expect("the open must have recorded a window");

    // The OS ends the window while the report that schedules the reset is
    // still crossing to this side: the shell answers the existence probe
    // "gone" from the moment it stops the close, but nothing here has
    // reset yet.
    windows.os_closed(&closed_label);

    let reopened = crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ))
    .expect("a reopen inside the OS-close gap must open the editor, not refuse it");

    assert!(reopened.is_open);
    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id, windows.thread_id],
        "the reopen must close the stale editor and open its own on the shell's thread, \
         like every other editor call"
    );

    let events = RecordingEventSink::default();
    crate::block_on_test(reset_plugin_gui_state_after_os_close(
        "engine-owned-fixture",
        &closed_label,
        &windows,
        &state,
        &events,
    ));

    assert_ne!(
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .get("engine-owned-fixture")
            .map(String::as_str),
        Some(closed_label.as_str()),
        "the reopened editor keeps its record"
    );
    assert!(
        events.events().is_empty(),
        "a report for an opening the reopen replaced must not tell the frontend the live \
         editor closed"
    );
}

/// The interleaving the claim race alone does not close. The reopen wins
/// the record claim, and the OS-close report for the window it claimed
/// loses — but the shell destroys that window the moment the report
/// answers, and the reopen's teardown has not left it yet. Answering at
/// the loss would have the plugin un-parent from a parent that no longer
/// exists; the report must hold until the claiming teardown completes.
#[test]
fn a_report_that_lost_the_claim_waits_until_the_claiming_teardown_leaves_the_window() {
    // Shared rather than stack-owned: the reopen and the report each run on
    // a thread of their own, because the interleaving only exists between
    // them.
    let state = Arc::new(AppState::default());
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "engine-owned-fixture", true);
    let windows = Arc::new(DedicatedUiWindowHost::start());
    crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        windows.as_ref(),
        &state,
    ))
    .expect("the fixture editor should open");
    let closed_label = state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .get("engine-owned-fixture")
        .cloned()
        .expect("the open must have recorded a window");

    // The OS ends the window while the report that schedules the reset is
    // still crossing to this side.
    windows.os_closed(&closed_label);

    // Park the reopen's teardown exactly where the hazard lives: its
    // close_gui hop is taken by the shell thread but not run, so the claim
    // is already won and the plugin has not left the window.
    let held_close = windows.hold_next_task();

    let (reopen_answered, reopen_arrived) = std::sync::mpsc::channel();
    let reopening = {
        let windows = Arc::clone(&windows);
        let state = Arc::clone(&state);
        std::thread::spawn(move || {
            let _ = reopen_answered.send(crate::block_on_test(open_plugin_gui(
                "engine-owned-fixture".to_string(),
                windows.as_ref(),
                &state,
            )));
        })
    };
    held_close.until_held();

    let events = Arc::new(RecordingEventSink::default());
    let (report_answered, report_arrived) = std::sync::mpsc::channel();
    let reporting = {
        let windows = Arc::clone(&windows);
        let state = Arc::clone(&state);
        let events = Arc::clone(&events);
        let closed_label = closed_label.clone();
        std::thread::spawn(move || {
            crate::block_on_test(reset_plugin_gui_state_after_os_close(
                "engine-owned-fixture",
                &closed_label,
                windows.as_ref(),
                &state,
                events.as_ref(),
            ));
            let _ = report_answered.send(());
        })
    };

    // The claim is lost, and irrecoverably — yet the report may not answer:
    // the claiming teardown is parked mid-flight, and the plugin is still
    // in the window the shell would destroy on this report's return.
    assert!(
        report_arrived
            .recv_timeout(std::time::Duration::from_millis(200))
            .is_err(),
        "a report that lost its claim must not answer while the claiming teardown is still \
         leaving the window"
    );
    assert_eq!(
        recorded_threads(&gui_threads).len(),
        1,
        "the claiming teardown must be parked: close_gui has not reached the plugin"
    );

    held_close.release();

    report_arrived
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("the report must answer once the claiming teardown has completed");
    reporting.join().expect("the report thread must finish");
    reopening.join().expect("the reopen thread must finish");
    let reopened = reopen_arrived
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("the reopen must answer once its teardown completes")
        .expect("the reopen must still open its own editor once its teardown completes");
    assert!(reopened.is_open);
    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id, windows.thread_id],
        "the claiming close ran, on the shell's thread, before the report answered — and \
         then the reopen opened its own editor"
    );
    assert!(
        events.events().is_empty(),
        "the losing report changed no state, so it must not tell the frontend anything"
    );
    assert_ne!(
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .get("engine-owned-fixture")
            .map(String::as_str),
        Some(closed_label.as_str()),
        "the reopened editor is recorded under its own label"
    );
}

/// A window [inner] returns, plus the one observation this test exists to
/// make: that a refused opening destroyed the window it had created.
struct DestroyRecordingWindow {
    inner: Box<dyn PluginEditorWindow>,
    label: String,
    destroyed: Arc<Mutex<Vec<String>>>,
}

impl PluginEditorWindow for DestroyRecordingWindow {
    fn native_handle_ptr(
        &self,
    ) -> Result<*mut std::ffi::c_void, crate::host::plugin_window::PluginWindowError> {
        self.inner.native_handle_ptr()
    }

    fn set_size(&self, width: u32, height: u32) {
        self.inner.set_size(width, height);
    }

    fn set_resizable(&self, resizable: bool) {
        self.inner.set_resizable(resizable);
    }

    fn set_aspect_ratio(&self, aspect_ratio: Option<f64>) {
        self.inner.set_aspect_ratio(aspect_ratio);
    }

    fn show_and_focus(&self) {
        self.inner.show_and_focus();
    }

    fn destroy(&self) {
        self.destroyed
            .lock()
            .expect("destroyed windows")
            .push(self.label.clone());
        self.inner.destroy();
    }

    fn show(&self) {
        self.inner.show();
    }

    fn hide(&self) {
        self.inner.hide();
    }

    fn run_on_ui_thread(&self, work: Box<dyn FnOnce() + Send>) -> Result<(), String> {
        self.inner.run_on_ui_thread(work)
    }
}

/// A shell whose create hop delivers the OS-close report for the stale
/// label — the report landing between a reopen's already-open check and
/// its stale-record retirement, which is the one window of opportunity an
/// opening has for a report to get between the two.
struct ReportDuringCreateHost<'a> {
    inner: &'a DedicatedUiWindowHost,
    state: &'a AppState,
    events: &'a dyn EventSink,
    /// The label one create is to report closed while it runs. Taken once:
    /// one report models one window's close.
    report_once: Mutex<Option<String>>,
    created: Mutex<Vec<String>>,
    destroyed: Arc<Mutex<Vec<String>>>,
}

impl<'a> ReportDuringCreateHost<'a> {
    fn new(
        inner: &'a DedicatedUiWindowHost,
        state: &'a AppState,
        events: &'a dyn EventSink,
        report: String,
    ) -> Self {
        Self {
            inner,
            state,
            events,
            report_once: Mutex::new(Some(report)),
            created: Mutex::new(Vec::new()),
            destroyed: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn created_labels(&self) -> Vec<String> {
        self.created.lock().expect("created windows").clone()
    }

    fn destroyed_labels(&self) -> Vec<String> {
        self.destroyed.lock().expect("destroyed windows").clone()
    }
}

impl UiThread for ReportDuringCreateHost<'_> {
    fn is_ui_thread(&self) -> bool {
        self.inner.is_ui_thread()
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        self.inner.run_on_ui_thread(task)
    }
}

impl PluginWindowHost for ReportDuringCreateHost<'_> {
    fn window_exists(&self, label: &str) -> bool {
        self.inner.window_exists(label)
    }

    fn create_editor_window(
        &self,
        label: &str,
        title: &str,
        instance_id: &str,
    ) -> Result<Box<dyn PluginEditorWindow>, crate::host::plugin_window::PluginWindowError>
    {
        let window = self.inner.create_editor_window(label, title, instance_id)?;
        // The report lands here, mid-create: the record still names the
        // stale label, so this report wins the claim and tears the editor
        // down itself — and the reopen's own retirement below then finds
        // the record gone.
        if let Some(stale_label) = self.report_once.lock().expect("report once").take() {
            // This hop runs inside the open's own runtime, so the report
            // drives its future from a thread of its own.
            std::thread::scope(|scope| {
                scope
                    .spawn(|| {
                        crate::block_on_test(reset_plugin_gui_state_after_os_close(
                            instance_id,
                            &stale_label,
                            self.inner,
                            self.state,
                            self.events,
                        ));
                    })
                    .join()
                    .expect("the report thread should not panic");
            });
        }
        self.created
            .lock()
            .expect("created windows")
            .push(label.to_string());
        Ok(Box::new(DestroyRecordingWindow {
            inner: window,
            label: label.to_string(),
            destroyed: Arc::clone(&self.destroyed),
        }))
    }

    fn destroy_window(&self, label: &str) {
        self.inner.destroy_window(label);
    }

    fn hide_window(&self, label: &str) {
        self.inner.hide_window(label);
    }

    fn show_window(&self, label: &str) {
        self.inner.show_window(label);
    }
}

/// The losing side of the claim race on the reopen's side: the report lands
/// between the already-open check and the stale-record retirement — on the
/// create hop — and wins the claim itself. The reopen must refuse, destroy
/// the window it created, and above all never reach its own teardown: the
/// report's teardown owns the editor now.
#[test]
fn a_report_landing_during_the_create_hop_refuses_the_reopen_without_its_own_teardown() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "engine-owned-fixture", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");
    let closed_label = state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .get("engine-owned-fixture")
        .cloned()
        .expect("the open must have recorded a window");
    windows.os_closed(&closed_label);

    let events = RecordingEventSink::default();
    let host = ReportDuringCreateHost::new(&windows, &state, &events, closed_label.clone());

    let refused = crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &host,
        &state,
    ));

    assert_eq!(
        refused.err().as_deref(),
        Some("Plugin editor state changed while its window was opening"),
        "a reopen whose record a report claimed mid-opening must refuse rather than publish"
    );
    assert_eq!(
        host.destroyed_labels(),
        host.created_labels(),
        "the refused opening must destroy the window it created"
    );
    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "exactly one teardown — the report's own, on the shell's thread; a reopen that \
         reached its own teardown would leave a third lifecycle call here"
    );
    assert_eq!(
        events.events(),
        [(
            PLUGIN_GUI_CLOSED_EVENT.to_string(),
            serde_json::json!({
                "instance_id": "engine-owned-fixture",
                "window_label": closed_label
            })
        )],
        "the report won the claim, so it — and only it — told the frontend"
    );
}

/// The refusal the already-open check exists for — a recorded window the
/// shell still holds — must survive the stale-record retirement, which may
/// only ever take down an editor whose window is already gone.
#[test]
fn an_editor_whose_window_is_still_live_refuses_a_second_open() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");

    let refused = crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ));

    assert_eq!(refused.err().as_deref(), Some("Plugin GUI is already open"));
}
