//! Test-only fixtures; crate-visible only inside the tests module tree.

use super::*;

// ── A UI thread that counts what it is asked to run ─────────────────────

/// A UI thread of its own, as a shell's main loop is, counting every task it
/// runs: an offline instance's construction and its release are one each.
pub(crate) struct RecordingUiThread {
    pub(crate) work: mpsc::Sender<Arc<UiThreadTask>>,
    pub(crate) thread_id: ThreadId,
    pub(crate) tasks_run: Arc<AtomicUsize>,
    pub(crate) thread: Option<thread::JoinHandle<()>>,
}

impl RecordingUiThread {
    pub(crate) fn start() -> Self {
        let (work, queued) = mpsc::channel::<Arc<UiThreadTask>>();
        let (announce, announced) = mpsc::channel();
        let tasks_run = Arc::new(AtomicUsize::new(0));
        let thread = thread::spawn(move || {
            announce
                .send(thread::current().id())
                .expect("the UI thread announces itself");
            while let Ok(task) = queued.recv() {
                task.run();
            }
        });
        let thread_id = announced.recv().expect("the UI thread starts");
        Self {
            work,
            thread_id,
            tasks_run,
            thread: Some(thread),
        }
    }

    pub(crate) fn tasks_run(&self) -> usize {
        self.tasks_run.load(Ordering::SeqCst)
    }
}

impl Drop for RecordingUiThread {
    fn drop(&mut self) {
        let (closed, _) = mpsc::channel();
        drop(std::mem::replace(&mut self.work, closed));
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl UiThread for RecordingUiThread {
    fn is_ui_thread(&self) -> bool {
        thread::current().id() == self.thread_id
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        let (done, waited) = mpsc::sync_channel(1);
        let queued = Arc::clone(task);
        let counted = Arc::clone(&self.tasks_run);
        self.work
            .send(UiThreadTask::new(move || {
                queued.run();
                // Counted before the answer: the caller reads the count as soon
                // as it is answered.
                counted.fetch_add(1, Ordering::SeqCst);
                let _ = done.send(());
            }))
            .map_err(|_| "the UI thread is gone".to_string())?;
        waited
            .recv()
            .map_err(|_| "the UI thread never answered".to_string().into())
    }
}

/// Run one test interleaving after the UI task completes, before the command
/// can revalidate its graph admission.
pub(crate) struct AfterFirstUiVisit<'a, F> {
    ui: &'a RecordingUiThread,
    callback: Mutex<Option<F>>,
}

impl<'a, F> AfterFirstUiVisit<'a, F> {
    pub(crate) fn new(ui: &'a RecordingUiThread, callback: F) -> Self {
        Self {
            ui,
            callback: Mutex::new(Some(callback)),
        }
    }
}

impl<F: FnOnce() + Send> UiThread for AfterFirstUiVisit<'_, F> {
    fn is_ui_thread(&self) -> bool {
        self.ui.is_ui_thread()
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        self.ui.run_on_ui_thread(task)?;
        if let Some(callback) = self.callback.lock().unwrap().take() {
            thread::scope(|scope| scope.spawn(callback).join().unwrap());
        }
        Ok(())
    }
}

/// Threads that keep cores busy until dropped, on every path out of a test.
pub(crate) struct SpinLoad {
    spinning: Arc<std::sync::atomic::AtomicBool>,
    spinners: Vec<thread::JoinHandle<()>>,
}

impl SpinLoad {
    pub(crate) fn start(threads: usize) -> Self {
        let spinning = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let spinners = (0..threads)
            .map(|_| {
                let spinning = Arc::clone(&spinning);
                thread::spawn(move || {
                    while spinning.load(Ordering::Relaxed) {
                        std::hint::spin_loop();
                    }
                })
            })
            .collect();
        Self { spinning, spinners }
    }
}

impl Drop for SpinLoad {
    fn drop(&mut self) {
        self.spinning.store(false, Ordering::Relaxed);
        for spinner in self.spinners.drain(..) {
            let _ = spinner.join();
        }
    }
}

/// A shell that, once `stalled` is set, does not start the next call that
/// carries a deadline: the call is withdrawn unrun and stays in `queued` for
/// the queue's next turn.
pub(crate) struct StallingUiThread {
    pub(crate) ui: Arc<RecordingUiThread>,
    pub(crate) stalled: Arc<AtomicBool>,
    pub(crate) queued: Arc<Mutex<Vec<Arc<UiThreadTask>>>>,
}

impl UiThread for StallingUiThread {
    fn is_ui_thread(&self) -> bool {
        self.ui.is_ui_thread()
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        self.ui.run_on_ui_thread(task)
    }

    fn run_on_ui_thread_within(
        &self,
        task: &Arc<UiThreadTask>,
        _deadline: Duration,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        if !self.stalled.swap(false, Ordering::SeqCst) {
            return self.run_on_ui_thread(task);
        }
        self.queued.lock().expect("queued").push(Arc::clone(task));
        assert!(task.withdraw(), "nothing has started the call");
        Err(crate::host::ui_thread::UiThreadError::NotRunInTime)
    }
}
