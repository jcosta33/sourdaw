use std::time::Duration;

// ── Dormant vendor calls ────────────────────────────────────────────

/// How long a held call may take to answer before the test calls it hung.
/// A bound on failure, never an ordering: every ordering below is a
/// channel.
pub(crate) const HUNG_CALL_BOUND: Duration = Duration::from_secs(5);

/// Run `call` on its own thread and answer what it returned, or `None`
/// once [`HUNG_CALL_BOUND`] has passed — a call still parked then is the
/// failure, and the test must report it rather than hang the run.
pub(crate) fn answer_within<Answer: Send + 'static>(
    call: impl FnOnce() -> Answer + Send + 'static,
) -> Option<Answer> {
    let (answered, answer) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = answered.send(call());
    });
    answer.recv_timeout(HUNG_CALL_BOUND).ok()
}
