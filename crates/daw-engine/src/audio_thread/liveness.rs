use super::{spawn_worker_error, AudioThreadError, AudioWorker};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

/// Whether the output stream's render callback is still being called, plus
/// the counter the owner thread watches to decide that.
///
/// This engine used to infer that from the *kind* of the last error the
/// backend reported, but cpal's own docs say `DeviceChanged` is a stream the
/// OS rerouted and kept running — and the WASAPI backend fires it after a
/// successful reopen, with the stream still rendering — so a kind alone
/// cannot say whether callbacks continued. The render callback itself is the
/// only honest witness: [`DeviceRenderer::render`] advances
/// `callbacks_rendered` on every call, and the liveness thread
/// ([`spawn_render_stall_watch`]) is what turns a stalled counter into
/// `rendering: false`.
pub(super) type RecoveryObserver = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub(crate) struct RenderLiveness {
    /// Advanced by [`DeviceRenderer::render`] on every callback, whatever the
    /// channel count — a zero-channel callback is still a callback.
    pub callbacks_rendered: Arc<AtomicU64>,
    /// Whether the stream is presently believed to be rendering. Starts
    /// `true`: the stream has just been opened, and only the liveness
    /// thread may clear it once a stall is observed.
    pub rendering: Arc<AtomicBool>,
    /// Optional control-side hook invoked on a `false -> true` rendering
    /// transition, outside the mutex.
    on_recovered: Arc<Mutex<Option<RecoveryObserver>>>,
}

impl RenderLiveness {
    pub(crate) fn is_rendering(&self) -> bool {
        self.rendering.load(Ordering::Acquire)
    }

    pub(crate) fn set_rendering(&self, rendering: bool) {
        let was_rendering = self.rendering.swap(rendering, Ordering::AcqRel);
        if !was_rendering && rendering {
            let observer = self
                .on_recovered
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone();
            if let Some(on_recovered) = observer {
                on_recovered();
            }
        }
    }

    /// Store `observer` and return the current rendering verdict.
    ///
    /// Sharing `on_recovered` with [`Self::set_rendering`] orders a concurrent
    /// `false -> true` transition either after this store (invoking
    /// `observer`) or before the `Acquire` load below (returning `true`).
    pub(crate) fn install_recovery_observer(&self, observer: RecoveryObserver) -> bool {
        let mut slot = self
            .on_recovered
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *slot = Some(observer);
        drop(slot);
        self.rendering.load(Ordering::Acquire)
    }

    pub(crate) fn clear_recovery_observer(&self) {
        *self
            .on_recovered
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }
}

/// Build a fresh liveness pair for a stream that is about to start.
pub(crate) fn new_render_liveness() -> RenderLiveness {
    RenderLiveness {
        callbacks_rendered: Arc::new(AtomicU64::new(0)),
        rendering: Arc::new(AtomicBool::new(true)),
        on_recovered: Arc::new(Mutex::new(None)),
    }
}

/// A pure stall detector: has the render counter advanced since the last
/// poll, and if not, for how many consecutive polls running.
///
/// Kept free of `Duration` and atomics so the decision itself — advance
/// clears the idle count, no advance grows it, and the stream is rendering
/// only below the configured threshold — is provable without a thread or a
/// clock.
#[derive(Default)]
pub(crate) struct RenderStallWatch {
    last_seen: u64,
    idle_polls: u32,
}

impl RenderStallWatch {
    /// Observe the current counter reading and report whether the stream
    /// should still be considered rendering.
    pub(crate) fn observe(&mut self, callbacks_rendered: u64, stall_after_polls: u32) -> bool {
        if callbacks_rendered != self.last_seen {
            self.last_seen = callbacks_rendered;
            self.idle_polls = 0;
            return true;
        }

        self.idle_polls = self.idle_polls.saturating_add(1);
        self.idle_polls < stall_after_polls
    }
}

/// How often the liveness thread polls the render counter, and how many
/// consecutive idle polls declare a stall.
pub(crate) struct RenderLivenessPolicy {
    pub poll: Duration,
    pub stall_after_polls: u32,
}

/// A one-second stall window. It assumes no device period the engine ever
/// runs approaches `poll × stall_after_polls`, and both outcomes of
/// negotiation hold that assumption. A negotiated `Fixed` period
/// ([`negotiated_buffer_size`]) is clamped to at most `MAX_CALLBACK_FRAMES` —
/// 4096 frames, about 93 ms at 44.1 kHz — an order of magnitude short of the
/// window. A `Default` period is chosen by the device, and this engine does
/// not bound it — cpal itself imposes no ceiling on an advertised buffer
/// range — so the window is a judgement about the periods real devices run
/// rather than a limit derived from the code: the longest in common use are
/// tens of milliseconds, still well short of a second. WASAPI's own reopen
/// campaign for a device-invalidation recovery (`device::wasapi::backend`)
/// budgets 20 attempts at 250 ms apart — 5 s total — so a recovered
/// invalidation reads as a stall that clears itself once callbacks resume —
/// which is the truth: the stream really did stop rendering for that long.
pub(crate) const RENDER_LIVENESS_POLICY: RenderLivenessPolicy = RenderLivenessPolicy {
    poll: Duration::from_millis(250),
    stall_after_polls: 4,
};

/// Spawn the thread that publishes [`RenderLiveness::rendering`].
///
/// Its own thread, and not the owner thread's loop, because the owner thread
/// runs device code: a capture open is itself what can kill the output stream
/// on a Bluetooth headset, and a watchdog that stopped observing for the
/// length of that open — or forever, if the backend hung inside it — would
/// hold `rendering` at the last thing it saw and never abandon a stream that
/// really had stopped. Nothing here touches a device, a stream, or a handler.
///
/// It ends only when `stop_rx`'s sender is dropped, which is the
/// [`AudioThreadHandle`] going. The owner thread exiting deliberately does
/// not end it: a dead owner thread is a dropped stream, and the verdict then
/// owed is `rendering: false` rather than whatever the last poll saw.
pub(super) fn spawn_render_stall_watch(
    liveness: RenderLiveness,
    policy: RenderLivenessPolicy,
    stop_rx: Receiver<()>,
) -> Result<(), AudioThreadError> {
    thread::Builder::new()
        .name("sourdaw-audio-liveness".to_string())
        .spawn(move || {
            let mut watch = super::RenderStallWatch::default();
            loop {
                match stop_rx.recv_timeout(policy.poll) {
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => break,
                    Err(RecvTimeoutError::Timeout) => {
                        let rendering = watch.observe(
                            liveness.callbacks_rendered.load(Ordering::Relaxed),
                            policy.stall_after_polls,
                        );
                        liveness.set_rendering(rendering);
                    }
                }
            }
        })
        .map(|_| ())
        .map_err(spawn_worker_error(AudioWorker::Liveness))
}
