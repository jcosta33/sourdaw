use super::*;

/// The stall is this many timeouts long, so a timeout that returns is
/// unambiguously distinguished from one that waited the stall out, on any runner.
pub(super) const STALL_MULTIPLE: u32 = 20;

/// The handler for the owner loop's capture request, for the tests that
/// are about the loop rather than about capture. What a request does when
/// it is answered is `capture_seam_tests`' subject.
pub(super) fn no_capture_open<Stream>(_stream: &mut Stream, _command: super::OwnerCommand) {}

pub(super) struct ThreadBoundResource {
    pub(super) created_on: thread::ThreadId,
    pub(super) dropped_tx: mpsc::Sender<(thread::ThreadId, thread::ThreadId)>,
    pub(super) _not_send: Rc<()>,
}

impl Drop for ThreadBoundResource {
    fn drop(&mut self) {
        self.dropped_tx
            .send((self.created_on, thread::current().id()))
            .expect("drop observation receiver should remain connected");
    }
}

pub(super) struct BlockingDropResource {
    pub(super) release_rx: mpsc::Receiver<()>,
    pub(super) dropped_tx: mpsc::Sender<()>,
    pub(super) _not_send: Rc<()>,
}

pub(super) struct BlockingReclaimerProbe {
    pub(super) entered_tx: mpsc::Sender<String>,
    pub(super) release_rx: mpsc::Receiver<()>,
}

impl Drop for BlockingDropResource {
    fn drop(&mut self) {
        let _ = self.release_rx.recv();
        let _ = self.dropped_tx.send(());
    }
}

impl Drop for BlockingReclaimerProbe {
    fn drop(&mut self) {
        let thread_name = thread::current().name().unwrap_or("unnamed").to_string();
        let _ = self.entered_tx.send(thread_name);
        let _ = self.release_rx.recv();
    }
}

pub(super) struct DropNotifier(pub(super) mpsc::Sender<()>);

impl Drop for DropNotifier {
    fn drop(&mut self) {
        let _ = self.0.send(());
    }
}

/// Declaration order drops `_stream` before `_notifier`, so the notification
/// is sent only once the owner's stream teardown has returned.
pub(super) struct NotifyingStream {
    pub(super) _stream: StreamWithReclaimerShutdown<()>,
    pub(super) _notifier: DropNotifier,
}

/// Poll `condition` every millisecond up to `timeout`, returning whether
/// it was ever seen true. Used only to observe the liveness thread from
/// outside without coupling the test to its poll cadence.
pub(super) fn wait_until(timeout: Duration, mut condition: impl FnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if condition() {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(1));
    }
}
