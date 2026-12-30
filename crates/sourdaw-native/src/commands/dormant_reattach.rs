//! The re-attach a transient attach refusal owes (#7368).
//!
//! A plugin loaded before the engine ran is parked dormant and attached by the
//! first graph batch. When a lifecycle lease, a dormant control call or the
//! plugin-runtime gate held it at that moment, the batch could only leave it
//! dormant, and nothing else used to try again: a musician who pressed Play
//! while an editor close held the instance, and edited nothing after, never
//! heard that plugin. The refusal now owes a re-attach
//! (`host::dormant_attach_wake`), and the release of the hold that refused it
//! wakes the worker here, which runs the batch's own attach pass under the
//! batch's own guarantees and tells the renderer what it took.
//!
//! The pass holds the graph registry guard for its whole body, as a batch does,
//! so it can never interleave with one; and the attach reserves ring room for
//! every command it pushes and re-checks that room under the one engine-lock
//! hold that pushes, as it does inside a batch. A pass still refused owes
//! again and waits for the next release; an instance unloaded meanwhile is
//! simply not in the map. The quit
//! cascade closes the re-attach before it closes the editors, so no pass moves
//! an instance after the cascade has taken the live ones.

use crate::commands::plugins::{attach_dormant_plugins, AttachedPlugin};
use crate::events::{EventSink, EventSinkExt};
use crate::host::dormant_attach_wake::{
    note_hold_released, owe_reattach, release_counts, wait_for_owed_reattach, AttachHold,
};
use crate::host::plugin_host_requests::registered_ui_thread;
use crate::host::ui_thread::{release_on_ui_thread, UiThread};
use crate::state::{locked_or_poisoned, AppState};
use crate::NativeSingletons;
use serde::Serialize;
use std::ops::ControlFlow;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};

/// Wire event name. The TS listener mirrors this string verbatim — never rename.
pub const PLUGINS_ATTACHED_EVENT: &str = "plugins-attached";

/// Payload of `plugins-attached`: the instances a re-attach handed the engine.
/// snake_case on the wire, matching the other plugin events.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PluginsAttached {
    pub instance_ids: Vec<String>,
}

static WORKER_STARTED: AtomicBool = AtomicBool::new(false);

/// Start the re-attach worker. Idempotent: a second call is ignored.
///
/// The singletons are held weakly and upgraded for one pass at a time, so the
/// worker never keeps them alive, and it ends once they are gone.
pub fn start(singletons: Weak<NativeSingletons>) {
    if WORKER_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("dormant-plugin-reattach".to_string())
        .spawn(move || {
            serve_owed_reattaches(|| {
                pass_on_upgraded_owner(&singletons, registered_ui_thread().as_deref(), |owner| {
                    reattach_dormant_plugins(&owner.app_state, &*owner.events);
                })
            });
        });
    if let Err(error) = spawned {
        eprintln!("[Plugin] failed to start the dormant plugin re-attach worker: {error}");
    }
}

/// One turn of the worker: upgrade the owner, run `pass` against it, and let go
/// of the upgraded reference through [`let_go_off_this_thread`]. Ends the worker
/// once the owner is gone.
///
/// Named apart from [`start`] so a test drives the very hand-off the worker
/// runs, with an owner whose last reference this turn ends up holding.
fn pass_on_upgraded_owner<Owner: Send + Sync + 'static>(
    owner: &Weak<Owner>,
    ui: Option<&dyn UiThread>,
    pass: impl FnOnce(&Owner),
) -> ControlFlow<()> {
    let Some(owner) = owner.upgrade() else {
        return ControlFlow::Break(());
    };
    pass(&owner);
    let_go_off_this_thread(owner, ui);
    ControlFlow::Continue(())
}

/// Let go of the reference a pass upgraded, never as its last holder.
///
/// The owner may be finalized while a pass runs, and then this reference is the
/// singletons' last: dropping it here would run every hosted runtime's
/// teardown on this worker, which neither plugin format allows. That last
/// reference goes to the shell's UI thread instead. With no UI thread to take
/// it, it is leaked rather than dropped: the owner is gone, which is the
/// process ending, and a process ending does not run destructors either.
fn let_go_off_this_thread<Held: Send + Sync + 'static>(held: Arc<Held>, ui: Option<&dyn UiThread>) {
    let Some(last) = Arc::into_inner(held) else {
        return;
    };
    let unreleased = match ui {
        Some(ui) => match release_on_ui_thread(ui, last) {
            Ok(()) => return,
            Err((last, reason)) => {
                eprintln!("[Plugin] the re-attach worker could not hand back the host: {reason}");
                last
            }
        },
        None => last,
    };
    std::mem::forget(unreleased);
}

/// Refuse every later re-attach pass for `state`, and wait out one already
/// running.
///
/// The quit cascade calls this before it closes the editors, whose clones'
/// release is a wake: a pass that ran after the cascade took the live
/// instances would register into the engine store an instance it took out of
/// the dormant one, and nothing would ever terminate it. The flag is read
/// under the graph registry guard, which a pass holds for its whole body, so
/// taking that guard once after setting the flag is what waits a running pass
/// out. Holders of that guard wait on nothing the shell's UI thread must run
/// without a deadline of their own, so the wait is bounded by a pass's work.
pub(crate) fn close_dormant_reattach(state: &AppState) {
    state.dormant_reattach_closed.store(true, Ordering::SeqCst);
    drop(locked_or_poisoned(&state.graph));
}

/// The worker's whole loop: wait for an owed wake, then run one pass.
fn serve_owed_reattaches(mut pass: impl FnMut() -> ControlFlow<()>) {
    loop {
        wait_for_owed_reattach();
        if pass().is_break() {
            return;
        }
    }
}

/// Run the batch's attach pass outside a batch, and tell the renderer what it
/// took.
///
/// Emitted only once the registry guard is released and only when something
/// was taken: the renderer marks those instances attached and splices them into
/// the chains that name them, exactly as it does for a batch's report.
pub(crate) fn reattach_dormant_plugins(state: &AppState, events: &dyn EventSink) {
    let attached = match attach_under_batch_guarantees(state) {
        Ok(attached) => attached,
        Err(reason) => {
            eprintln!("[Plugin] dormant instances could not be re-attached: {reason}");
            return;
        }
    };
    if attached.is_empty() {
        return;
    }
    events.emit(
        PLUGINS_ATTACHED_EVENT,
        PluginsAttached {
            instance_ids: attached
                .into_iter()
                .map(|plugin| plugin.instance_id)
                .collect(),
        },
    );
}

fn notify_render_recovered() {
    note_hold_released(AttachHold::RenderStall);
}

/// The pass, holding what `apply_graph_commands` holds around its own.
///
/// With no engine, nothing is taken and nothing is owed: the next batch boots
/// an engine and attaches the dormant instances itself. When an engine exists
/// but has stopped rendering, an attach onto a ring nobody drains would hand
/// the engine a plugin it never renders, so this pass installs a recovery
/// observer and owes [`AttachHold::RenderStall`] to wake once callbacks
/// resume.
///
/// Read under the registry guard, a closed re-attach takes nothing: see
/// [`close_dormant_reattach`].
fn attach_under_batch_guarantees(state: &AppState) -> Result<Vec<AttachedPlugin>, String> {
    let _registry_guard = state
        .graph
        .lock()
        .map_err(|error| format!("the graph registry lock is poisoned: {error}"))?;
    if state.dormant_reattach_closed.load(Ordering::SeqCst) {
        return Ok(Vec::new());
    }
    let dormant_plugin_count = state
        .plugins
        .lock()
        .map_err(|error| format!("the plugins lock is poisoned: {error}"))?
        .len();
    if dormant_plugin_count == 0 {
        return Ok(Vec::new());
    }
    let releases_before = release_counts();
    let stalled = match locked_or_poisoned(&state.engine).as_ref() {
        None => return Ok(Vec::new()),
        Some(engine) if engine.is_rendering() => false,
        Some(engine) => !engine.observe_render_recovery(notify_render_recovered),
    };
    if stalled {
        owe_reattach([AttachHold::RenderStall], releases_before);
        return Ok(Vec::new());
    }
    // The count is the limit, as in the batch: an instance parked after this
    // read is left for a later pass. The pass reserves the ring room its
    // attaches push itself, chunk by chunk, and re-checks it under the hold
    // that pushes.
    attach_dormant_plugins(state, dormant_plugin_count).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests;
