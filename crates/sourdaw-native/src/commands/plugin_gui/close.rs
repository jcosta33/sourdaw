use super::control::owning_runtime_after_attach_transit;
use super::control::EDITOR_CONTROL_TIMEOUT;
use super::errors::PluginGuiError;
use super::types::PluginGuiClosed;
use super::types::PLUGIN_GUI_CLOSED_EVENT;
use crate::events::EventSink;
use crate::events::EventSinkExt;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::AppState;
use crate::state::EditorTeardownSignal;
use crate::state::PluginWindowRecords;
use daw_plugin_host::AudioPlugin;
use std::sync::Arc;

/// How long a report that lost its record claim to a reopen's retirement waits
/// for that retirement's teardown before answering anyway.
///
/// Sized against the shell's own detach deadline (`DETACH_DEADLINE_MS`, 5 s):
/// the shell starts that deadline before it even calls, so a claiming teardown
/// that outlives both bounds is cut short by the shell's destroy, not by this
/// wait — the bound exists only so a losing report can never park forever
/// behind a teardown that will not answer.
const LOSING_REPORT_TEARDOWN_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// Claim one recorded editor window by removing its record, and say whether
/// this claimant was the one that removed it.
///
/// A label names one opening, so a compare-and-remove against the recorded
/// label decides which claimant owns an editor's teardown when two race for
/// one — the OS-close reset's report, or a reopen replacing a window the shell
/// has already ended. The loser finds the record changed and touches nothing:
/// not the record, not the plugin's GUI. What a loser does instead — wait out
/// the winner's teardown, or answer straight away — is decided by the callers,
/// against the handshake a winning reopen registered with its claim.
pub(super) fn remove_recorded_editor_window(
    windows: &mut PluginWindowRecords,
    instance_id: &str,
    window_label: &str,
) -> bool {
    let is_this_window = windows
        .get(instance_id)
        .map(|label| label == window_label)
        .unwrap_or(false);
    if is_this_window {
        windows.remove(instance_id);
    }
    is_this_window
}

/// Reset "GUI open" bookkeeping after the OS reports the plugin window is
/// closing (title-bar close request, or the owner-destroy cascade). The shell
/// destroys the window itself, and destroys it only after this returns: both
/// formats un-parent the plugin's child window from the host's, so the teardown
/// below needs the window it was attached to still standing. This closes the
/// plugin's internal GUI (hide + destroy, via the same owning paths as
/// `close_plugin_gui`) and drops the `plugin_windows` entry, so a later
/// `open_plugin_gui` recreates the GUI instead of failing with "GUI is already
/// open" on stale state and leaking the plugin's internal GUI resources. It
/// never drops the plugin, so no audio-thread/retire-list concern applies.
///
/// The report names one *opening* — the shell echoes back the label it was
/// given, and a label carries the opening's sequence number — and the whole
/// reset is gated on that label still being the instance's recorded editor. A
/// report for an opening that has since been replaced therefore changes nothing
/// at all: not the record, not the plugin's GUI, not the frontend. Gating the
/// plugin teardown on the same test as the record is the point of it. An editor
/// closed and reopened is the ordinary case — the reset runs off the shell's
/// event thread, so a report can arrive after the replacement is already on
/// screen — and a reset that closed the plugin's GUI unconditionally would tear
/// down the editor the user just opened.
///
/// Idempotent by construction — a second report for one window finds the record
/// already removed — because a shell may report both a close request and a
/// destruction for the same window.
///
/// A report whose claim loses to a *reopen's* retirement does not answer the
/// shell until that retirement's teardown has left the window, bounded by
/// [`LOSING_REPORT_TEARDOWN_WAIT`]. The shell destroys the window the moment
/// this report returns (`detachThenDestroy`), and both formats un-parent an
/// editor from a live parent or from nothing at all, so answering at the loss
/// would have the plugin's `close_gui` run against a
/// parent the shell has already destroyed. The loser parks on the claiming
/// teardown's signal, holding no lock, until the plugin is out. The symmetric
/// loser needs no such wait: a reopen whose retirement lost to this report is
/// refused before it ever touches the plugin, and this report's own teardown
/// completes before it returns.
///
/// The shell must call this off its window-event thread. That thread is
/// otherwise the only event-thread caller of the plugin mutexes (`plugins`,
/// `engine_plugins`) and of `SharedHostedPlugin`'s control lock (a 2 s spin);
/// running this inline risks a circular-wait deadlock with GUI-affine plugins
/// and freezes the whole app event loop otherwise.
///
/// Holds no lifecycle lease: a load or unload can keep that lease past the
/// shell's detach deadline, and a close queued behind it would run against a
/// window the shell has already destroyed, or against an editor reopened in the
/// meantime. An attach moving the instance between the stores is waited out at
/// the plugin lookup instead, for a bounded time ([`ATTACH_TRANSIT_WAIT`]).
///
/// Emits `plugin-gui-closed` on the same condition that removes the label, and
/// only then. The frontend shows an open editor as open, and the OS is free to
/// close one behind its back — a title-bar click, the owner-destroy cascade —
/// so the transition it never asked for has to reach it, or its control keeps
/// offering to close a window that is already gone. Tying the event to the
/// removal is what keeps it truthful under the repeats this function is
/// idempotent against: a second report for the same window, or a report for a
/// window a newer editor has already replaced, changes no state and so says
/// nothing.
pub async fn reset_plugin_gui_state_after_os_close(
    instance_id: &str,
    window_label: &str,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
    events: &dyn EventSink,
) {
    // Claim the window, and do nothing at all unless the claim succeeds.
    // Taken before the plugin is touched so the record — the one piece of shared
    // state a concurrent open also writes — decides which report owns this
    // teardown. A claim lost to a reopen's retirement is captured in the same
    // critical section as the loss: the handshake that claim registered with
    // its record's removal is what the loser below owes its wait to, and taking
    // both under one lock closes the gap between losing and finding it.
    let (removed_this_window, claiming_teardown) = match state.plugin_windows.lock() {
        Ok(mut windows) => {
            let removed_this_window =
                remove_recorded_editor_window(&mut windows, instance_id, window_label);
            let claiming_teardown = if removed_this_window {
                None
            } else {
                windows.teardown_in_flight(instance_id)
            };
            (removed_this_window, claiming_teardown)
        }
        Err(_) => (false, None),
    };

    if !removed_this_window {
        // Lost the claim. Lost to a newer opening's published record, there is
        // nothing to wait for: that opening retired the old editor before it
        // published, so the plugin has already left this window. Lost to a
        // reopen's retirement, the teardown of this window's editor is still
        // running — and the shell destroys the window the moment this report
        // answers, so the loser holds still here, on this thread and holding no
        // lock, until the claiming teardown has actually left the window.
        if let Some(teardown) = claiming_teardown {
            teardown.wait_until_completed(LOSING_REPORT_TEARDOWN_WAIT);
        }
        return;
    }

    close_owning_plugin_gui(instance_id, windows_host, state).await;

    events.emit(
        PLUGIN_GUI_CLOSED_EVENT,
        PluginGuiClosed {
            instance_id: instance_id.to_string(),
            window_label: window_label.to_string(),
        },
    );
}

/// Close the plugin's own GUI through whichever map owns the instance.
///
/// Either way the close runs under the instance's own control gate with the map
/// released, and an instance found in neither store gets one bounded wait for
/// an attach's move; see [`owning_runtime_after_attach_transit`].
///
/// Both callers have just claimed the editor's record by removing it, so a
/// record standing again when the gate is held belongs to a newer editor: a
/// reopen published it while this close waited — for the move, or for the
/// gate. Closing then would close that editor, the one now on screen, so the
/// close is skipped. The plugin's editor this close was for is already gone,
/// because the reopen could only open once it was.
async fn close_owning_plugin_gui(
    instance_id: &str,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) {
    let Ok(Some(runtime)) = owning_runtime_after_attach_transit(instance_id, state).await else {
        return;
    };
    let Ok(visit) = runtime.control_visit() else {
        return;
    };
    if has_editor_record(instance_id, state) {
        return;
    }
    let _ = visit.on_ui_thread(windows_host, EDITOR_CONTROL_TIMEOUT, |plugin| {
        plugin.close_gui()
    });
}

fn has_editor_record(instance_id: &str, state: &AppState) -> bool {
    state
        .plugin_windows
        .lock()
        .map(|windows| windows.get(instance_id).is_some())
        .unwrap_or(false)
}

/// Claim a recorded editor whose window the shell no longer has, and close the
/// editor behind it, so the reopen racing the OS-close reset opens rather than
/// collides.
///
/// The OS close is stopped and the window hidden on the shell's own thread, but
/// the reset its report schedules runs here only after the report crosses the
/// shell — and a reopen clicked into that gap finds the record still present
/// under a window that is already gone. Opening over the editor behind that
/// record fails inside the plugin, so the reopen claims the record instead —
/// the same compare-and-remove the reset claims with, which is what makes the
/// two safe against each other: whichever claims first owns the teardown, and
/// the late report then finds a newer label recorded and changes nothing,
/// exactly as a report for an editor a reopen already replaced does.
///
/// Winning the claim registers a teardown handshake with it, in the same
/// critical section, and completes that handshake once the teardown below
/// returns — because the report this claim beats does not refuse and go away:
/// the shell is awaiting it, and destroys the old window the moment it answers.
/// Without the handshake the losing report would answer while this teardown is
/// still reaching for the plugin mutexes, and the plugin would un-parent from a
/// window the shell has already destroyed. See
/// [`reset_plugin_gui_state_after_os_close`] for the losing side.
///
/// A claim that loses refuses, like the publish-time claim below: a record that
/// changed under this opening means someone else's teardown or opening owns the
/// editor now, and showing this window over either would put it on screen over
/// an editor this open does not control.
pub(super) async fn retire_stale_editor_for_reopen(
    instance_id: &str,
    stale_label: &str,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<(), PluginGuiError> {
    let teardown = {
        let mut windows = state
            .plugin_windows
            .lock()
            .map_err(PluginGuiError::lock("plugin_windows"))?;
        if !remove_recorded_editor_window(&mut windows, instance_id, stale_label) {
            return Err(PluginGuiError::EditorStateChanged);
        }
        // Registered under the same lock as the claim, so the report this claim
        // beats finds the teardown it is held behind — never a window the shell
        // is free to destroy while this editor is still in it.
        let teardown = Arc::new(EditorTeardownSignal::default());
        windows.register_teardown(instance_id, Arc::clone(&teardown));
        teardown
    };

    close_owning_plugin_gui(instance_id, windows_host, state).await;

    // Completed before the records are touched again: a waiting report answers
    // the moment the plugin has left the window, not after this function's own
    // bookkeeping. Forgotten by identity, because a later claim for this
    // instance may already have replaced this signal.
    teardown.complete();
    if let Ok(mut windows) = state.plugin_windows.lock() {
        windows.forget_teardown(instance_id, &teardown);
    }
    Ok(())
}

/// Close the plugin GUI and destroy the native window.
pub async fn close_plugin_gui(
    instance_id: String,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<(), String> {
    close_editor_and_window(&instance_id, windows_host, state)
        .await
        .map_err(|error| error.to_string())
}

pub(super) async fn close_editor_and_window(
    instance_id: &str,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<(), PluginGuiError> {
    if let Some(runtime) = owning_runtime_after_attach_transit(instance_id, state).await? {
        runtime
            .with_control_on_ui_thread(EDITOR_CONTROL_TIMEOUT, windows_host, |plugin| {
                plugin.close_gui()
            })
            .map_err(PluginGuiError::from)?;
    }

    let window_label = {
        let mut windows = state
            .plugin_windows
            .lock()
            .map_err(PluginGuiError::lock("plugin_windows"))?;
        windows.remove(instance_id)
    };

    if let Some(label) = window_label {
        windows_host.destroy_window(&label);
    }

    Ok(())
}

/// Hide all plugin GUI windows (called when DAW is minimized).
pub async fn hide_all_plugin_guis(
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<(), String> {
    let windows = state
        .plugin_windows
        .lock()
        .map_err(|error| PluginGuiError::lock("plugin_windows")(error).to_string())?;

    for label in windows.labels() {
        windows_host.hide_window(label);
    }

    Ok(())
}

/// Show all plugin GUI windows (called when DAW is restored from minimized).
pub async fn show_all_plugin_guis(
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<(), String> {
    let windows = state
        .plugin_windows
        .lock()
        .map_err(|error| PluginGuiError::lock("plugin_windows")(error).to_string())?;

    for label in windows.labels() {
        windows_host.show_window(label);
    }

    Ok(())
}
