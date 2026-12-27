//! The hosted plugin control gate: UI-thread visits, access waiters and refusal types.

use super::lifecycle::SharedHostedPlugin;
use crate::host::ui_thread::{
    call_on_ui_thread, call_on_ui_thread_within, LentRef, UiThread, UiThreadError,
};
use daw_plugin_host::{HostedPluginRuntime, PluginError};
use std::sync::atomic::{fence, AtomicUsize, Ordering};
use std::sync::MutexGuard;
use std::thread;
use std::time::{Duration, Instant};
use tokio::runtime::RuntimeFlavor;

/// The start of every refusal from an instance found unresponsive
/// ([`PluginControlRefusal::Unresponsive`]). A wire contract: TypeScript
/// classifies the failure by this text
/// (`src/modules/PluginHost/useCases/pluginLifecycle/isPluginUnresponsiveFailure.ts`).
const PLUGIN_UNRESPONSIVE_MARKER: &str = "plugin-unresponsive:";

/// Run one of the non-RT control path's blocking bodies — lock acquisition,
/// seam wait, or the plugin operation itself — without parking an async worker
/// thread.
///
/// The control path is blocking by construction: the operation it guards reaches
/// CLAP entry points, so it has to run on the caller's own thread rather than be
/// handed to a pool. Every public control entry point is reached from an async
/// command body, and parking that body's worker — for a contended wait or for
/// the plugin call itself, third-party code of unbounded duration — parks
/// every other command queued behind it on the same worker, including the
/// worklet audio relay, which runs once per render quantum. `block_in_place`
/// releases the worker's run queue to another thread for the duration of the
/// body, so unrelated IPC keeps moving while this thread blocks, and the caller
/// still gets the wrapper on the thread it asked from.
///
/// Off a multi-threaded runtime — the shell's window-event thread, the app-exit
/// path, the plugin scan worker, tests — there is no worker to release and the
/// body runs exactly as it always has. The flavour is checked rather than
/// assumed because `block_in_place` panics on a current-thread runtime or
/// inside a `LocalSet`, neither of which this crate is reached from.
pub(super) fn without_stalling_async_worker<ResultValue>(
    wait: impl FnOnce() -> ResultValue,
) -> ResultValue {
    let on_multi_thread_worker = matches!(
        tokio::runtime::Handle::try_current().map(|handle| handle.runtime_flavor()),
        Ok(RuntimeFlavor::MultiThread)
    );

    if on_multi_thread_worker {
        return tokio::task::block_in_place(wait);
    }

    wait()
}

/// One caller counted as waiting on a control gate, for as long as it lives.
pub(super) struct GateWaiter<'a>(&'a AtomicUsize);

impl<'a> GateWaiter<'a> {
    pub(super) fn register(waiters: &'a AtomicUsize) -> Self {
        waiters.fetch_add(1, Ordering::AcqRel);
        Self(waiters)
    }
}

impl Drop for GateWaiter<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// A held control gate. Letting go of it withdraws an unresponsive verdict:
/// the call that outlived the deadline has returned, so the plugin answers
/// again, and it must not wait for some later control call to say so.
///
/// The release allocates nothing and logs nothing — it runs at the end of
/// every control call. The SeqCst fence between the unlock and the verdict
/// read pairs with the one in `give_up_on_gate`, between the verdict write and
/// its last try of the gate.
pub(super) struct ControlGateGuard<'gate, Runtime: HostedPluginRuntime> {
    pub(super) gate: Option<MutexGuard<'gate, ()>>,
    pub(super) owner: &'gate SharedHostedPlugin<Runtime>,
}

impl<Runtime: HostedPluginRuntime> Drop for ControlGateGuard<'_, Runtime> {
    fn drop(&mut self) {
        drop(self.gate.take());
        fence(Ordering::SeqCst);
        self.owner.recover_if_unresponsive();
    }
}

/// One instance's control gate, held across the steps of one control visit.
///
/// The gate serialises this instance's control calls against each other; the
/// audio access seam, which the audio thread competes for, is a separate claim
/// that each step takes for only as long as it touches the wrapper. Holding the
/// gate between steps is what keeps another control call from interleaving
/// with a visit that hops to the shell's UI thread and back.
pub struct ControlVisit<'owner, Runtime: HostedPluginRuntime> {
    pub(super) owner: &'owner SharedHostedPlugin<Runtime>,
    pub(super) _gate: ControlGateGuard<'owner, Runtime>,
}

impl<Runtime: HostedPluginRuntime> ControlVisit<'_, Runtime> {
    /// Run `operation` against the wrapper here, under the access seam, waiting
    /// up to `timeout` for the audio thread to let go of it.
    pub fn with_seam<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        self.owner.with_control_locked(timeout, operation)
    }

    /// Run `call` against the wrapper on `ui`'s thread, claiming the access seam
    /// only once the call has landed there, and never waiting for it there.
    ///
    /// The seam is what the audio thread's `with_process` competes for, and the
    /// wait for the shell's thread to take the call is unbounded by anything
    /// this instance does: a seam held across it skips the plugin's blocks for
    /// as long as the shell is busy. So the wait holds the gate alone. Landed,
    /// the call makes one non-blocking try at the seam. The seam is free unless
    /// the audio thread is inside a block, and a plugin whose block hangs holds
    /// it indefinitely, so the shell's thread — which every editor, menu and
    /// window of the app shares — waits for it not at all: a busy seam hands
    /// the call back unrun. The caller, still holding the gate on its own
    /// thread, backs off and hops again until `timeout` has passed from the
    /// start of the visit, then refuses with [`PluginControlRefusal::TimedOut`].
    /// A visit run on the UI thread itself waits at most [`UI_THREAD_SEAM_WAIT`].
    /// The seam then covers the plugin's own call, because that call is handed
    /// the whole wrapper the audio thread also borrows.
    pub fn on_ui_thread<Ui, Produced>(
        &self,
        ui: &Ui,
        timeout: Duration,
        call: impl FnOnce(&mut Runtime) -> Produced + Send + 'static,
    ) -> Result<Produced, PluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Runtime: 'static,
        Produced: Send + 'static,
    {
        self.hop(ui, None, timeout, call)
    }

    /// [`Self::on_ui_thread`], withdrawing the call if the UI thread has not
    /// started it by `hop_deadline`; for a caller on a timer, whose retry
    /// carries a call withdrawn unrun. The deadline bounds each hop, and
    /// `timeout` the whole visit.
    pub fn on_ui_thread_within<Ui, Produced>(
        &self,
        ui: &Ui,
        hop_deadline: Duration,
        timeout: Duration,
        call: impl FnOnce(&mut Runtime) -> Produced + Send + 'static,
    ) -> Result<Produced, PluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Runtime: 'static,
        Produced: Send + 'static,
    {
        self.hop(ui, Some(hop_deadline), timeout, call)
    }

    fn hop<Ui, Produced, Call>(
        &self,
        ui: &Ui,
        hop_deadline: Option<Duration>,
        timeout: Duration,
        call: Call,
    ) -> Result<Produced, PluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Runtime: 'static,
        Produced: Send + 'static,
        Call: FnOnce(&mut Runtime) -> Produced + Send + 'static,
    {
        let started = Instant::now();
        let deadline = started + timeout;
        // A caller that is itself the UI thread is the shell's one thread, so
        // its wait for the seam is the short bound, not the control timeout.
        let seam_wait_until = if ui.is_ui_thread() {
            deadline.min(started + UI_THREAD_SEAM_WAIT)
        } else {
            deadline
        };
        let mut call = call;
        let mut rehop = false;
        loop {
            // A hop after the first is clipped to what is left of `timeout`, so
            // a shell that stops taking work mid-wait cannot stretch the visit
            // past the longer of `timeout` and one hop.
            let remaining = deadline.saturating_duration_since(Instant::now());
            let this_hop = match (rehop, hop_deadline) {
                (false, hop_deadline) => hop_deadline,
                (true, Some(hop_deadline)) => Some(hop_deadline.min(remaining)),
                (true, None) => Some(remaining),
            };
            let owner = LentRef::new(self.owner);
            let landed = move || {
                // SAFETY: lent for exactly this call, and the hop below parks
                // this visit — and with it the borrow of the owner — until the
                // call has run or been withdrawn unrun.
                unsafe { owner.with(|owner| owner.try_run_landed(call)) }
            };
            let hopped = without_stalling_async_worker(|| match this_hop {
                Some(this_hop) => call_on_ui_thread_within(ui, this_hop, landed),
                None => call_on_ui_thread(ui, landed),
            });
            match hopped {
                Ok(Landed::Ran(produced)) => return Ok(produced),
                Ok(Landed::SeamBusy(returned)) => call = returned,
                // The seam was busy on an earlier hop, so this one running out
                // of time is the seam's timeout, not the shell's.
                Err(UiThreadError::NotRunInTime) if rehop => return Err(self.seam_timed_out()),
                Err(unreached) => return Err(PluginControlError::Operation(unreached)),
            }

            if Instant::now() >= seam_wait_until {
                return Err(self.seam_timed_out());
            }
            without_stalling_async_worker(|| thread::sleep(SEAM_RETRY_BACKOFF));
            rehop = true;
        }
    }

    fn seam_timed_out(&self) -> PluginControlError<UiThreadError> {
        PluginControlError::Refused(PluginControlRefusal::TimedOut {
            plugin: self.owner.name.clone(),
        })
    }
}

/// How long a visit waits, off the UI thread, before it hops again to find the
/// access seam free; the audio thread's block is normally far shorter.
const SEAM_RETRY_BACKOFF: Duration = Duration::from_millis(2);

/// The most a visit run on the UI thread itself waits for the audio seam.
///
/// Its callers are an OS window close and the quit cascade's editor close, which
/// cannot hop elsewhere and must not fail merely because the audio thread is
/// inside a block: while playing, the seam is held for part of every block, and
/// a plugin's processing of one block is a few milliseconds even under heavy
/// load. 50 ms is comfortably above that, so a close finds the seam free, and
/// far below the control timeout, so a plugin whose block hangs costs the shell
/// at most this before the close refuses.
pub(super) const UI_THREAD_SEAM_WAIT: Duration = Duration::from_millis(50);

/// What a call that hopped to the UI thread found there.
pub(super) enum Landed<Produced, Call> {
    /// The seam was free and the call ran under it.
    Ran(Produced),
    /// The audio thread held the seam; the call comes back unrun.
    SeamBusy(Call),
}

/// Why the control path refused to run an operation against one hosted
/// plugin instance. Built on the control path only, never on the audio
/// callback; each variant names the plugin it refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginControlRefusal {
    Unloading {
        plugin: String,
    },
    Retired {
        plugin: String,
    },
    InvalidLifecycle {
        plugin: String,
        state: u8,
    },
    /// The non-RT control gate is held and the caller refused to wait.
    GateBusy {
        plugin: String,
    },
    /// A control call held the instance's control gate past its deadline, and
    /// that call still holds it. Its text starts with
    /// [`PLUGIN_UNRESPONSIVE_MARKER`].
    Unresponsive {
        plugin: String,
    },
    /// The audio thread held the access seam past the control timeout.
    TimedOut {
        plugin: String,
    },
}

impl std::fmt::Display for PluginControlRefusal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unloading { plugin } => write!(
                formatter,
                "Engine-owned plugin instance '{}' is unloading",
                plugin
            ),
            Self::Retired { plugin } => write!(
                formatter,
                "Engine-owned plugin instance '{}' has been retired",
                plugin
            ),
            Self::InvalidLifecycle { plugin, state } => write!(
                formatter,
                "Engine-owned plugin instance '{}' is in invalid lifecycle state {}",
                plugin, state
            ),
            Self::GateBusy { plugin } => write!(
                formatter,
                "Plugin non-RT control path for '{}' is busy",
                plugin
            ),
            Self::Unresponsive { plugin } => write!(
                formatter,
                "{PLUGIN_UNRESPONSIVE_MARKER} Plugin '{plugin}' stopped responding inside a call and is no longer processed or controlled"
            ),
            Self::TimedOut { plugin } => write!(
                formatter,
                "Timed out waiting for plugin control access: {}",
                plugin
            ),
        }
    }
}

impl std::error::Error for PluginControlRefusal {}

/// A control operation's outcome when it did not succeed: the control path
/// refused to run it, or it ran and failed with its own error `E`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginControlError<E> {
    Refused(PluginControlRefusal),
    Operation(E),
}

impl<E: std::fmt::Display> std::fmt::Display for PluginControlError<E> {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(refusal) => refusal.fmt(formatter),
            Self::Operation(error) => error.fmt(formatter),
        }
    }
}

impl<E: std::fmt::Debug + std::fmt::Display> std::error::Error for PluginControlError<E> {}

impl<E> From<PluginControlRefusal> for PluginControlError<E> {
    fn from(refusal: PluginControlRefusal) -> Self {
        Self::Refused(refusal)
    }
}

impl PluginControlError<std::convert::Infallible> {
    /// The refusal of an operation that cannot fail on its own.
    pub fn into_refusal(self) -> PluginControlRefusal {
        match self {
            Self::Refused(refusal) => refusal,
            Self::Operation(never) => match never {},
        }
    }
}

/// Why a host-side parameter write was not queued for the audio thread.
#[derive(Debug, Clone, PartialEq)]
pub enum ParameterWriteError {
    Refused(PluginControlRefusal),
    NotActivated { plugin: String },
    NonFinite { plugin: String, value: f64 },
    QueueFull { plugin: String },
}

impl std::fmt::Display for ParameterWriteError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(refusal) => refusal.fmt(formatter),
            Self::NotActivated { plugin } => write!(
                formatter,
                "CLAP plugin '{}' is not activated; parameter update rejected",
                plugin
            ),
            Self::NonFinite { plugin, value } => write!(
                formatter,
                "Invalid parameter value for plugin '{}': {}",
                plugin, value
            ),
            Self::QueueFull { plugin } => write!(
                formatter,
                "Pending parameter queue full for plugin '{}'",
                plugin
            ),
        }
    }
}

impl std::error::Error for ParameterWriteError {}

impl From<PluginControlRefusal> for ParameterWriteError {
    fn from(refusal: PluginControlRefusal) -> Self {
        Self::Refused(refusal)
    }
}

/// Why a state save or restore through the control path failed on its own.
#[derive(Debug)]
pub enum PluginStateError {
    /// Host writes are still queued for the audio thread, so a saved state
    /// would miss them.
    PendingWrites {
        plugin: String,
    },
    Plugin(PluginError),
}

impl std::fmt::Display for PluginStateError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::PendingWrites { plugin } => write!(
                formatter,
                "Plugin '{}' has pending parameter writes awaiting audio processing; retry state save after the process path drains them",
                plugin
            ),
            Self::Plugin(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for PluginStateError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::PendingWrites { .. } => None,
            Self::Plugin(error) => Some(error),
        }
    }
}
