//! The process-exit cascade, in the one order that is correct.
//!
//! Quit is the only chance to run all six of these, and they are ordered by
//! what stops being possible if they are late:
//!
//! 1. Cancel every offline render in flight, refuse any later one, and wait,
//!    bounded, for each to end. A render reads live runtimes' state and hands
//!    them back to the store, and owns offline plugin instances of its own;
//!    one still running past the drain below could return a runtime to a store
//!    already emptied, or hold instances nothing ever terminates. A render
//!    releases its instances on the UI thread, which is this thread at quit,
//!    so the wait runs the runtime releases posted to the UI thread as it
//!    polls, and nothing else that was posted there.
//! 2. Retire the mDNS advertisement and the discovery threads. Skipping it
//!    leaves peers a joinable ghost session until the record's TTL expires.
//! 3. Release the open MIDI input. The device handle is quick to close and
//!    nothing after this step needs it; leaving it open pins the controller
//!    for every other application until the OS notices the process is gone.
//! 4. Close the dormant re-attach, waiting out a pass already running, then
//!    give every open plugin editor its CLAP `gui.destroy` while there is still
//!    a process to run it in. A plugin that refuses is reported, never fatal:
//!    exit must not be blocked by a third-party editor. Closing an editor lets
//!    go of a dormant runtime's clone, which wakes the re-attach; a pass that
//!    ran after step 6 took the live instances would register one into the
//!    engine store that nothing then terminates.
//! 5. Sweep the retirement vec. Load and unload are the only other sweep sites,
//!    so without this terminal one the last retirement of a session is never
//!    freed and a plugin that persists settings in `destroy` never gets to.
//! 6. Retire every instance that is still *live* into that same vec and free it
//!    from there. Nothing else ever will: the host process does not run
//!    destructors at exit, so a plugin left in the stores is a CLAP or VST3
//!    binary killed mid-flight, without the `deactivate`/`destroy` or
//!    `setActive(0)`/`terminate` its format requires.
//!
//! Step 1 comes first, before the editor close, because every later step tears
//! down what a render may still be touching; a render the wait gives up on
//! leaves whatever it releases late in the retirement vec, which steps 5 and 6
//! still sweep. Step 5 has to follow step 4 — closing an editor is what can
//! retire a runtime — and step 4 is best effort, so a failure there must not
//! skip it. Step 6 follows both, because an instance whose editor is still open
//! would be torn down with its editor. Step 6 sweeps as it waits, which is what keeps the
//! retirement vec's reclamation terminal: a runtime the scheduler releases
//! during step 6's wait window would otherwise be past its only sweep. That is
//! why this lives in the crate rather than in each shell: a shell that
//! reimplements the cascade can silently drop a step.

mod live_plugins;
mod offline;
mod reclamation;

pub(crate) use self::offline::stop_offline_renders;

use std::time::Duration;

use crate::commands::collab::{shutdown_discovery, CollabState};
use crate::commands::dormant_reattach::close_dormant_reattach;
use crate::commands::midi::MidiState;
use crate::commands::plugin_gui::close_every_plugin_gui;
use crate::host::plugin_window::{NoWindowHost, PluginWindowHost};
use crate::state::AppState;

use self::live_plugins::destroy_live_plugin_instances;
use self::reclamation::sleep_one_poll;

/// How long the teardown pass may spend *waiting* for the scheduler to release
/// the runtimes whose removal it has just queued.
///
/// The audio thread applies a queued removal within a callback period and the
/// reclaimer thread drops the slot right after, so this is generous for the
/// ordinary case. Only sleeping is charged to it, and charged as *measured*
/// rather than as requested: a plugin whose `destroy` persists a large preset
/// takes as long as it takes, and charging that to a wall clock fixed at the
/// pass's start would leave every instance after the first with nothing left to
/// wait with — while charging a sleep what it asked for rather than what it took
/// bounds nothing at all on a loaded machine. It is one budget for the whole
/// pass rather than one per instance, so a stalled audio thread costs the exit
/// the same whether one plugin is loaded or thirty.
const SCHEDULER_RELEASE_BUDGET: Duration = Duration::from_millis(500);

/// Poll interval while waiting for that release.
const SCHEDULER_RELEASE_POLL: Duration = Duration::from_millis(2);

/// How long the cascade may spend waiting for cancelled offline renders to
/// end. A cancel lands before a render's next block, so the ordinary case is a
/// block's processing plus the release of its instances.
///
/// Unlike [`SCHEDULER_RELEASE_BUDGET`], the work run while waiting is charged
/// too: the wait drains the runtime releases posted to the UI thread, which is
/// how a render tears its plugin instances down, and that is the wall clock
/// this budget bounds. Each sleep and each drain is charged what it measured,
/// so the wait ends within the budget plus one drain. A construction a render
/// posted is never run here: it stays queued until its own deadline withdraws
/// it, so a cancelled render builds nothing on the quit thread.
pub(crate) const OFFLINE_RENDER_STOP_BUDGET: Duration = Duration::from_millis(500);

/// The deadline the shell gives this whole cascade before it stops waiting and
/// exits the process anyway (`SHUTDOWN_DEADLINE_MS`).
///
/// Mirrored here as a bound, not as a schedule: nothing in the cascade may
/// approach it, because reaching it means the graceful path was abandoned and
/// every plugin still waiting is killed mid-flight — the outcome this module
/// exists to prevent.
pub(crate) const SHELL_FORCE_EXIT_DEADLINE: Duration = Duration::from_millis(5_000);

const _: () = assert!(
    (SCHEDULER_RELEASE_BUDGET.as_millis() + OFFLINE_RENDER_STOP_BUDGET.as_millis()) * 2
        <= SHELL_FORCE_EXIT_DEADLINE.as_millis(),
    "the waiting budgets together must stay a small fraction of the shell's force-exit deadline"
);

/// What the exit cascade managed to do. Every field is diagnostic: nothing here
/// can fail the exit.
#[derive(Debug, Default, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ShutdownReport {
    /// Instances whose editor was closed.
    pub closed_editors: Vec<String>,
    /// Instances whose editor refused to close, one message each.
    pub editors_that_refused: Vec<String>,
    /// Set when the close pass could not run at all — a poisoned lock, not an
    /// individual editor's refusal.
    pub editor_close_error: Option<String>,
    /// Live instances whose own teardown ran before the process exited.
    pub destroyed_instances: usize,
    /// Live instances left standing, one entry each: a name when the runtime
    /// was still held elsewhere as the waiting budget ran out, a message when a
    /// whole store was busy and could not be read for the names in it. Their
    /// teardown did *not* run here.
    pub abandoned_instances: Vec<String>,
    /// Runtimes still sitting in the retirement vec when the pass gave up,
    /// including every abandoned instance above — they are retained there
    /// rather than left for a background thread to free. Non-zero means the
    /// terminal reclamation point was not reached for that many plugins.
    pub unreclaimed_retirements: usize,
    /// Offline renders still holding a slot when the stop budget ran out. They
    /// were cancelled; what they release late waits in the retirement vec.
    pub offline_renders_left_running: usize,
    /// Whether an open MIDI input connection was released. `false` for a
    /// session that had none open; the close itself cannot fail the exit.
    pub closed_midi_input: bool,
}

/// Run the exit cascade. Idempotent: a second call finds nothing left to do.
///
/// `windows` is optional because a shell may reach exit with no window host —
/// the editors' CLAP `gui.destroy` still runs, only the native window teardown
/// is skipped.
pub fn shutdown(
    collab: &CollabState,
    midi: &MidiState,
    app_state: &AppState,
    windows: Option<&dyn PluginWindowHost>,
) -> ShutdownReport {
    shutdown_with_wait(collab, midi, app_state, windows, sleep_one_poll)
}

fn shutdown_with_wait(
    collab: &CollabState,
    midi: &MidiState,
    app_state: &AppState,
    windows: Option<&dyn PluginWindowHost>,
    mut wait: impl FnMut(Duration) -> Duration,
) -> ShutdownReport {
    // A quit that has already lost its windows has also lost the shell thread
    // they lived on, and `NoWindowHost` says so: what is left of the cascade
    // runs here, on the only thread there is.
    let editor_thread = windows.unwrap_or(&NoWindowHost);

    let offline_renders_left_running = stop_offline_renders(app_state, editor_thread, &mut wait);

    shutdown_discovery(collab);

    // The MIDI step runs before the plugin passes: it is quick, bounded by the
    // port close alone, and must not compete with a plugin teardown for the
    // shell's force-exit deadline.
    let closed_midi_input = midi.close_open_input();

    let mut report = ShutdownReport {
        offline_renders_left_running,
        closed_midi_input,
        ..ShutdownReport::default()
    };
    close_dormant_reattach(app_state);
    match close_every_plugin_gui(windows, app_state) {
        Ok(gui_report) => {
            report.closed_editors = gui_report.closed_instance_ids;
            report.editors_that_refused = gui_report.errors;
        }
        Err(error) => report.editor_close_error = Some(error.to_string()),
    }

    // Deliberately after the close pass and outside the match: a close that
    // could not run is exactly the case where reclamation still matters.
    app_state.sweep_retired_engine_plugins(editor_thread);

    destroy_live_plugin_instances(app_state, editor_thread, &mut report, &mut wait);

    report
}

#[cfg(test)]
mod tests;
