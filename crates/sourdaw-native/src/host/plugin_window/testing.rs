use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle, ThreadId};
use std::time::Duration;

use super::{PluginEditorWindow, PluginWindowHost};
use crate::host::ui_thread::{UiThread, UiThreadTask};

/// A shell's main loop, reduced to the one thing that matters here: a thread
/// of its own that does nothing but drain the editor work posted to it.
///
/// That is what makes the thread question answerable — the id it records can
/// only appear in a plugin fixture's log if the call was actually carried
/// here.
pub struct DedicatedUiWindowHost {
    /// Behind a mutex because a bare `Sender` is not `Sync`, and the tests
    /// that drive a race from more than one thread share one `&Host`
    /// across them.
    work: Arc<Mutex<mpsc::Sender<Arc<UiThreadTask>>>>,
    pub thread_id: ThreadId,
    /// Every show, hide, destroy and resizability call a window of this
    /// shell received, in order, with the thread it arrived on.
    window_calls: Arc<Mutex<Vec<(&'static str, ThreadId)>>>,
    thread: Mutex<Option<JoinHandle<()>>>,
    editor_resizable: Arc<Mutex<Option<bool>>>,
    editor_aspect_ratio: Arc<Mutex<Option<Option<f64>>>>,
    /// The labels this shell still holds windows for, which is the whole of
    /// what [`Self::window_exists`] answers from.
    held_windows: Mutex<std::collections::HashSet<String>>,
    /// The gate the next posted task is to park behind, once armed. Shared
    /// with the shell thread, which consumes it before running that task.
    next_task_gate: Arc<Mutex<Option<TaskGate>>>,
}

/// One held task's channels: the shell thread announces it has taken the
/// task, then parks on the release end before running it.
struct TaskGate {
    held: mpsc::Sender<()>,
    release: mpsc::Receiver<()>,
}

/// The handle on a task parked on the shell thread, from
/// [`DedicatedUiWindowHost::hold_next_task`].
///
/// Release it — or drop it — before the host is dropped: a handle still
/// held keeps the shell thread parked, and the host's own teardown joins
/// that thread.
pub struct HeldTask {
    was_held: mpsc::Receiver<()>,
    release: mpsc::Sender<()>,
}

impl HeldTask {
    /// Wait until the shell thread has taken the gated task and parked.
    pub fn until_held(&self) {
        self.was_held
            .recv_timeout(Duration::from_secs(5))
            .expect("the gated task must reach the shell thread");
    }

    /// Let the parked task run. Exactly that task: the gate is spent.
    pub fn release(&self) {
        let _ = self.release.send(());
    }
}

impl DedicatedUiWindowHost {
    /// What the host told this shell's editor window about dragging its
    /// edges, or `None` if it was never told.
    pub fn editor_resizable(&self) -> Option<bool> {
        *self.editor_resizable.lock().expect("resizable record")
    }

    /// What the host told this shell's editor window about preserving an
    /// aspect ratio, or `None` if it was never told.
    pub fn editor_aspect_ratio(&self) -> Option<Option<f64>> {
        *self
            .editor_aspect_ratio
            .lock()
            .expect("aspect ratio record")
    }

    /// The window calls this shell's editor windows received, in order.
    pub fn window_calls(&self) -> Vec<(&'static str, ThreadId)> {
        self.window_calls.lock().expect("window call log").clone()
    }

    pub fn start() -> Self {
        let (work, queued) = mpsc::channel::<Arc<UiThreadTask>>();
        let (announce, announced) = mpsc::channel();
        let next_task_gate: Arc<Mutex<Option<TaskGate>>> = Arc::new(Mutex::new(None));
        let ui_gates = Arc::clone(&next_task_gate);
        let thread = thread::spawn(move || {
            announce
                .send(thread::current().id())
                .expect("the fake UI thread must announce itself");
            while let Ok(task) = queued.recv() {
                if let Some(gate) = ui_gates.lock().expect("task gate cell").take() {
                    let _ = gate.held.send(());
                    // Parks before the task runs, so the caller that armed
                    // the gate decides when — and only when — this task
                    // proceeds.
                    let _ = gate.release.recv();
                }
                task.run();
            }
        });
        let thread_id = announced.recv().expect("the fake UI thread must start");
        Self {
            work: Arc::new(Mutex::new(work)),
            thread_id,
            window_calls: Arc::new(Mutex::new(Vec::new())),
            thread: Mutex::new(Some(thread)),
            editor_resizable: Arc::new(Mutex::new(None)),
            editor_aspect_ratio: Arc::new(Mutex::new(None)),
            held_windows: Mutex::new(std::collections::HashSet::new()),
            next_task_gate,
        }
    }

    /// Park the next task posted to this shell's thread before it runs.
    ///
    /// For the interleavings that exist only mid-flight: a test arms this,
    /// lets its subject post the editor call whose timing matters, and
    /// observes the world while that call is taken but not run.
    pub fn hold_next_task(&self) -> HeldTask {
        let (held, was_held) = mpsc::channel();
        let (release, released) = mpsc::channel();
        *self.next_task_gate.lock().expect("task gate cell") = Some(TaskGate {
            held,
            release: released,
        });
        HeldTask { was_held, release }
    }

    /// The OS ended this window — a title-bar close, or the owner-destroy
    /// cascade — without the addon asking for it.
    ///
    /// The real shell stops that close and hides the window on its own
    /// thread, and answers the existence probe "gone" from that moment,
    /// while the report whose reset tears the plugin's editor down is still
    /// crossing to this side. This is that moment: the probe stops
    /// admitting the label, and nothing else changes.
    pub fn os_closed(&self, label: &str) {
        self.held_windows
            .lock()
            .expect("held windows")
            .remove(label);
    }
}

impl Drop for DedicatedUiWindowHost {
    fn drop(&mut self) {
        let (closed, _) = mpsc::channel();
        drop(std::mem::replace(
            &mut *self.work.lock().expect("ui work queue"),
            closed,
        ));
        if let Some(thread) = self.thread.lock().expect("ui thread handle").take() {
            let _ = thread.join();
        }
    }
}

impl UiThread for DedicatedUiWindowHost {
    fn is_ui_thread(&self) -> bool {
        thread::current().id() == self.thread_id
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        post_and_wait(&self.work, task).map_err(Into::into)
    }
}

/// Run one task on the dedicated thread and wait for it.
fn post_and_wait(
    work: &Mutex<mpsc::Sender<Arc<UiThreadTask>>>,
    task: &Arc<UiThreadTask>,
) -> Result<(), String> {
    let (done, waited) = mpsc::sync_channel(1);
    let queued = Arc::clone(task);
    work.lock()
        .expect("ui work queue")
        .send(UiThreadTask::new(move || {
            queued.run();
            let _ = done.send(());
        }))
        .map_err(|_| "the fake UI thread is gone".to_string())?;
    waited
        .recv()
        .map_err(|_| "the fake UI thread never answered".to_string())
}

/// A window with no platform behind it: enough for an editor to be opened
/// into, and it remembers the one thing a host tells it that a test asks
/// about.
pub struct BareEditorWindow {
    resizable: Arc<Mutex<Option<bool>>>,
    aspect_ratio: Arc<Mutex<Option<Option<f64>>>>,
    calls: Arc<Mutex<Vec<(&'static str, ThreadId)>>>,
    work: Arc<Mutex<mpsc::Sender<Arc<UiThreadTask>>>>,
    thread_id: ThreadId,
}

impl BareEditorWindow {
    fn record(&self, call: &'static str) {
        self.calls
            .lock()
            .expect("window call log")
            .push((call, thread::current().id()));
    }
}

impl PluginEditorWindow for BareEditorWindow {
    fn native_handle_ptr(
        &self,
    ) -> Result<*mut std::ffi::c_void, crate::host::plugin_window::PluginWindowError> {
        Ok(std::ptr::null_mut())
    }

    fn set_size(&self, _width: u32, _height: u32) {}

    fn set_resizable(&self, resizable: bool) {
        self.record("set_resizable");
        *self.resizable.lock().expect("resizable record") = Some(resizable);
    }

    fn set_aspect_ratio(&self, aspect_ratio: Option<f64>) {
        *self.aspect_ratio.lock().expect("aspect ratio record") = Some(aspect_ratio);
    }

    fn show_and_focus(&self) {}

    fn destroy(&self) {
        self.record("destroy");
    }

    fn show(&self) {
        self.record("show");
    }

    fn hide(&self) {
        self.record("hide");
    }

    fn run_on_ui_thread(&self, work: Box<dyn FnOnce() + Send>) -> Result<(), String> {
        if thread::current().id() == self.thread_id {
            work();
            return Ok(());
        }
        post_and_wait(&self.work, &UiThreadTask::new(work))
    }
}

impl PluginWindowHost for DedicatedUiWindowHost {
    fn window_exists(&self, label: &str) -> bool {
        self.held_windows
            .lock()
            .expect("held windows")
            .contains(label)
    }

    fn create_editor_window(
        &self,
        label: &str,
        _title: &str,
        _instance_id: &str,
    ) -> Result<Box<dyn PluginEditorWindow>, crate::host::plugin_window::PluginWindowError>
    {
        self.held_windows
            .lock()
            .expect("held windows")
            .insert(label.to_string());
        Ok(Box::new(BareEditorWindow {
            resizable: Arc::clone(&self.editor_resizable),
            aspect_ratio: Arc::clone(&self.editor_aspect_ratio),
            calls: Arc::clone(&self.window_calls),
            work: Arc::clone(&self.work),
            thread_id: self.thread_id,
        }))
    }

    fn destroy_window(&self, label: &str) {
        self.held_windows
            .lock()
            .expect("held windows")
            .remove(label);
    }

    fn hide_window(&self, _label: &str) {}

    fn show_window(&self, _label: &str) {}
}
