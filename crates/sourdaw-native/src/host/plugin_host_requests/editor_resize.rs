use super::{EnginePlugins, DRAIN_CONTROL_TIMEOUT};
use crate::host::native_bridge::{PluginControlError, SharedHostedPlugin};
use crate::host::plugin_editor_asks::{EditorWindowThread, EDITOR_DRAIN_HOP_DEADLINE};
use crate::host::ui_thread::UiThreadError;
use crate::host::{all_editor_runtimes, CommandPlugins, EditorDrainRetry};
use daw_plugin_host::{signal_pending_editor_resize, AudioPlugin};

/// Apply the editor sizes plugins asked for, at the window seams their editors
/// are drawn into.
///
/// Called from the parameter-event drain's tick, once it has taken the hint the
/// recording side raised. The hint names no instance — it cannot, because
/// `gui.request_resize` is `[thread-safe]` and may be raised from the audio
/// thread — so this visits every instance an editor can be open on, dormant
/// ones included, and lets each backend
/// answer for itself: [`AudioPlugin::apply_pending_editor_resize`] takes the
/// newest recorded size and moves the host window, and an instance with nothing
/// recorded applies nothing.
///
/// Nothing is emitted: the answer to a resize is the window changing size, and
/// the frontend neither asked for it nor owns that window.
///
/// Coalescing is newest-wins: the recorded slot holds one size, so a burst of
/// asks leaves the last one standing. The recorded ask survives a visit that
/// could not reach the plugin, and an instance still accepting public control
/// raises the hint again for the next tick; that retry is unbounded while the
/// instance lives, which is the flush and tail legs' rule, and costs nothing
/// once the ask is applied because taking the slot cleared it.
pub fn apply_pending_editor_resizes(
    engine_plugins: &EnginePlugins,
    command_plugins: &CommandPlugins,
) {
    let runtimes = all_editor_runtimes(
        engine_plugins,
        command_plugins,
        "editor resize",
        signal_pending_editor_resize,
    );
    RESIZE_RETRY.forget_absent(&runtimes);
    for (instance_id, runtime) in runtimes.iter() {
        if !RESIZE_RETRY.admits(instance_id, signal_pending_editor_resize) {
            continue;
        }
        match apply_instance_resize(runtime) {
            Ok(()) => RESIZE_RETRY.reached(instance_id),
            Err(error) => {
                RESIZE_RETRY.unreached(runtime, instance_id, &error, signal_pending_editor_resize)
            }
        }
    }
}

/// The resize drain's retry rule.
static RESIZE_RETRY: EditorDrainRetry = EditorDrainRetry::new("editor resize");

#[cfg(test)]
pub(crate) fn resize_retry() -> &'static EditorDrainRetry {
    &RESIZE_RETRY
}

/// Apply one instance's pending resize where its window lives.
///
/// Moving the window waits for the window server's answer on the shell's
/// thread, so the apply is carried there — bounded by the drain's hop budget,
/// with the audio access seam claimed only once it has landed. A resize the hop
/// never ran stays recorded for the retry. An instance with a resizer and no
/// window to carry it to applies it in place; only a test installs one.
fn apply_instance_resize(
    runtime: &SharedHostedPlugin,
) -> Result<(), PluginControlError<UiThreadError>> {
    let visit = runtime.try_control_visit()?;
    let window = visit.with_seam(DRAIN_CONTROL_TIMEOUT, |plugin| {
        Ok::<_, UiThreadError>(plugin.editor_window_with_pending_resize())
    })?;
    let Some(window) = window else {
        return visit
            .with_seam(DRAIN_CONTROL_TIMEOUT, |plugin| {
                Ok::<_, UiThreadError>(plugin.apply_pending_editor_resize())
            })
            .map(drop);
    };
    visit
        .on_ui_thread_within(
            &EditorWindowThread(window),
            EDITOR_DRAIN_HOP_DEADLINE,
            DRAIN_CONTROL_TIMEOUT,
            |plugin| plugin.apply_pending_editor_resize(),
        )
        .map(drop)
}
