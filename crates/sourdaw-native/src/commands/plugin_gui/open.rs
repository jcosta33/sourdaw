use super::close::retire_stale_editor_for_reopen;
use super::control::EDITOR_CONTROL_TIMEOUT;
use super::errors::PluginGuiError;
use super::types::PluginGuiInfo;
use crate::host::dormant_attach_wake::RuntimeClone;
use crate::host::plugin_editor_asks::editor_window_host;
use crate::host::plugin_window::next_editor_open_sequence;
use crate::host::plugin_window::plugin_editor_window_label;
use crate::host::plugin_window::PluginEditorWindow;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::AppState;
use crate::state::PluginWindowRecords;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::EditorWindowResizer;
use daw_plugin_host::SharedEditorWindow;
use std::sync::Arc;

/// Everything about the host window a plugin is told before its editor opens.
pub(super) struct HostWindow {
    pub(super) resize: EditorWindowResizer,
    /// Where the plugin's later asks of its window — show, hide, closed, new
    /// resize hints — are answered.
    pub(super) window: SharedEditorWindow,
    pub(super) scale_factor: f64,
}

/// What an editor that just opened tells the shell about the window it is in.
pub(super) struct OpenedEditor {
    pub(super) size: (u32, u32),
    /// Whether the user may drag this window's edges. Unknowable before the
    /// open: both formats answer it through a view that does not exist yet.
    pub(super) can_resize: bool,
    /// Optional aspect ratio (`width / height`) to preserve while resizing.
    pub(super) aspect_ratio: Option<f64>,
}

/// The host's answer to a plugin that resizes its own editor.
///
/// Format-neutral by construction: the plugin's backend calls this while it is
/// mid-handshake with its view, and all it may know about the host is that a
/// size can be delivered.
fn editor_window_resizer(window: &Arc<dyn PluginEditorWindow>) -> EditorWindowResizer {
    let window = Arc::clone(window);
    Arc::new(move |width, height| window.set_size(width, height))
}

/// Give the plugin everything about the host window, then open its editor.
///
/// The order is the point: a view laying itself out against its new parent may
/// resize itself, and may state its size in units it has to be told the scale
/// for, both from inside the attach. A plugin told either of those after the
/// open draws at a size the window never took.
pub(super) fn open_editor_with_host_window_stated_first<Plugin: ?Sized, Opened>(
    plugin: &mut Plugin,
    state_host_window: impl FnOnce(&mut Plugin),
    open_editor: impl FnOnce(&mut Plugin) -> Opened,
) -> Opened {
    state_host_window(plugin);
    open_editor(plugin)
}

/// Open the editor, and give the host window back when the open fails.
///
/// The window was already stated to the plugin by the time `open_gui` can fail,
/// so a failure that just returned would leave the plugin holding a resizer for
/// the window this command then destroys — and answering the plugin's resize
/// requests `true` against it forever after. `close_gui` is the format-neutral
/// release, and a no-op on an editor that never opened.
pub(super) fn open_editor_or_release_host_window<Plugin: AudioPlugin + ?Sized, Refusal>(
    plugin: &mut Plugin,
    state_host_window: impl FnOnce(&mut Plugin),
    open_editor: impl FnOnce(&mut Plugin) -> Result<(u32, u32), Refusal>,
) -> Result<(u32, u32), Refusal> {
    let opened = open_editor_with_host_window_stated_first(plugin, state_host_window, open_editor);
    if opened.is_err() {
        plugin.close_gui();
    }
    opened
}

/// Open the plugin GUI in a floating native window.
///
/// MUST be async — creating windows from a synchronous command deadlocks on
/// Windows.
///
/// A recorded window label the shell still has means the editor is already
/// open; a recorded label the shell no longer has is stale and is retired with
/// its editor before the new one opens. The new native window is bare (no
/// WebView), owned by the DAW window (Windows owner / macOS child window / X11
/// transient-for) so it floats above the DAW. The host's resizer and handle go
/// to the plugin's `open_gui` lifecycle, and the window is published and
/// resized to the plugin's preferred size.
pub async fn open_plugin_gui(
    instance_id: String,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<PluginGuiInfo, String> {
    open_editor_in_new_window(instance_id, windows_host, state)
        .await
        .map_err(|error| error.to_string())
}

pub(super) async fn open_editor_in_new_window(
    instance_id: String,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<PluginGuiInfo, PluginGuiError> {
    let (plugin_name, runtime) = {
        let plugins = state
            .plugins
            .lock()
            .map_err(PluginGuiError::lock("plugins"))?;
        match plugins.get(&instance_id) {
            Some(instance) => {
                if !instance.has_gui {
                    return Err(PluginGuiError::GuiUnsupported);
                }

                instance
                    .plugin
                    .ensure_public_control_allowed()
                    .map_err(PluginGuiError::from)?;

                (
                    instance.name.clone(),
                    RuntimeClone::dormant(&instance.plugin),
                )
            }
            None => {
                let engine_plugins = state
                    .engine_plugins
                    .lock()
                    .map_err(PluginGuiError::lock("engine_plugins"))?;
                if let Some(engine_instance) = engine_plugins.get(&instance_id) {
                    if !engine_instance.has_gui {
                        return Err(PluginGuiError::GuiUnsupported);
                    }

                    engine_instance
                        .runtime
                        .ensure_public_control_allowed()
                        .map_err(PluginGuiError::from)?;

                    (
                        engine_instance.name.clone(),
                        RuntimeClone::engine_owned(&engine_instance.runtime),
                    )
                } else {
                    return Err(PluginGuiError::no_instance(&instance_id));
                }
            }
        }
    };

    // Already open? The recorded label is the only way to ask: a label names one
    // opening, so there is nothing to derive and hand the shell. Recorded but
    // gone from the shell is a stale entry — an editor the OS has already ended
    // whose reset has not run — which this open retires before opening the new
    // one.
    let mut open_window_label = {
        let windows = state
            .plugin_windows
            .lock()
            .map_err(PluginGuiError::lock("plugin_windows"))?;
        windows.get(&instance_id).cloned()
    };
    if open_window_label
        .as_deref()
        .is_some_and(|label| windows_host.window_exists(label))
    {
        return Err(PluginGuiError::AlreadyOpen);
    }

    let window_label = plugin_editor_window_label(&instance_id, next_editor_open_sequence());

    // Shared rather than owned: the resizer installed below outlives this
    // command, because a plugin editor resizes itself while it is open.
    let plugin_window: Arc<dyn PluginEditorWindow> = Arc::from(
        windows_host
            .create_editor_window(&window_label, &plugin_name, &instance_id)
            .map_err(PluginGuiError::from)?,
    );

    // Retire the stale record this open's check identified, and with it the
    // editor behind it: a create that succeeded is the shell answering, so the
    // "no window" that named this record stale was an answer rather than an
    // unreachable host — and an unreachable host must not have a live editor
    // closed on its say-so.
    if let Some(stale_label) = open_window_label.take() {
        if let Err(error) =
            retire_stale_editor_for_reopen(&instance_id, &stale_label, windows_host, state).await
        {
            plugin_window.destroy();
            return Err(error);
        }
    }

    let handle_ptr = match plugin_window.native_handle_ptr() {
        Ok(handle_ptr) => handle_ptr,
        Err(error) => {
            plugin_window.destroy();
            return Err(PluginGuiError::from(error));
        }
    };

    let resize_window = editor_window_resizer(&plugin_window);
    let editor_window = editor_window_host(&plugin_window);
    let scale_factor = plugin_window.scale_factor();
    // Carried as an integer because a raw pointer cannot cross a thread, and
    // cast back on the far side — the same representation `JsEditorWindow` holds
    // it in for the same reason.
    let handle = handle_ptr as usize;
    let open_editor = move |plugin: &mut dyn AudioPlugin| -> Result<OpenedEditor, PluginGuiError> {
        open_editor_reporting_resizability(
            plugin,
            HostWindow {
                resize: resize_window,
                window: editor_window,
                scale_factor,
            },
            handle,
        )
    };
    let gui_size_result = runtime
        .with_control_on_ui_thread(EDITOR_CONTROL_TIMEOUT, windows_host, move |plugin| {
            open_editor(plugin)
        })
        .map_err(PluginGuiError::from)
        .and_then(|opened| opened);

    let OpenedEditor {
        size: (width, height),
        can_resize,
        aspect_ratio,
    } = match gui_size_result {
        Ok(opened) => opened,
        Err(error) => {
            plugin_window.destroy();
            return Err(error);
        }
    };

    let publish_window = || -> Result<(), PluginGuiError> {
        publish_plugin_gui_window_in_label_order(
            || {
                let mut windows = state
                    .plugin_windows
                    .lock()
                    .map_err(PluginGuiError::lock("plugin_windows"))?;
                claim_editor_record_for_opened_window(
                    &mut windows,
                    &instance_id,
                    open_window_label.as_deref(),
                    &window_label,
                )
            },
            || {
                // Before the window is shown, so a fixed-size editor never
                // appears with edges the user can drag and the plugin refuses.
                plugin_window.set_resizable(can_resize);
                plugin_window.set_aspect_ratio(aspect_ratio);
                plugin_window.set_size(width, height);
                plugin_window.show_and_focus();
            },
        )
    };

    // A publish refused for any reason unwinds the same way: the editor is open
    // inside the plugin and its window exists, and returning with both standing
    // leaks a window the user cannot reach and an editor the next open is
    // refused for.
    let publish_result = publish_engine_gui_window_with_lifecycle_checks(
        || {
            runtime
                .ensure_public_control_allowed()
                .map_err(PluginGuiError::from)
        },
        publish_window,
    );
    cleanup_opened_engine_gui_after_rejected_lifecycle(
        publish_result,
        || {
            let _ = runtime.with_unload_control_on_ui_thread(
                EDITOR_CONTROL_TIMEOUT,
                windows_host,
                |plugin| plugin.close_gui(),
            );
        },
        || {
            if let Ok(mut windows) = state.plugin_windows.lock() {
                let should_remove = windows
                    .get(&instance_id)
                    .map(|label| label == &window_label)
                    .unwrap_or(false);
                if should_remove {
                    windows.remove(&instance_id);
                }
            }
        },
        || {
            plugin_window.destroy();
        },
    )?;

    Ok(PluginGuiInfo {
        has_gui: true,
        is_open: true,
        width,
        height,
        window_label: window_label.clone(),
    })
}

/// Open one plugin's editor onto the host window, and report — from inside the
/// same visit — whether that editor accepts a size the host chooses.
///
/// Standing alone rather than inlined in [`open_plugin_gui`] because the second
/// answer is the whole reason the question is asked here: `editor_can_resize`
/// is defined only while a view is open, on the thread it opened on, so the one
/// visit that opens the editor is the only place it can be read. A host that
/// decided for itself gives every fixed-layout editor a draggable frame, or
/// freezes every resizable one — and that is a per-plugin answer no store here
/// holds.
pub(super) fn open_editor_reporting_resizability(
    plugin: &mut dyn AudioPlugin,
    host_window: HostWindow,
    handle: usize,
) -> Result<OpenedEditor, PluginGuiError> {
    let size = open_editor_or_release_host_window(
        plugin,
        |plugin| {
            plugin.set_editor_window_resizer(host_window.resize);
            plugin.set_editor_window(host_window.window);
            plugin.set_editor_content_scale(host_window.scale_factor);
        },
        |plugin| plugin.open_gui(handle as *mut std::ffi::c_void),
    )
    .map_err(PluginGuiError::Editor)?;

    Ok(OpenedEditor {
        size,
        can_resize: plugin.editor_can_resize(),
        aspect_ratio: plugin.editor_aspect_ratio(),
    })
}

pub(super) fn publish_engine_gui_window_with_lifecycle_checks<Refusal>(
    ensure_public_control_allowed: impl Fn() -> Result<(), Refusal>,
    publish_window: impl FnOnce() -> Result<(), Refusal>,
) -> Result<(), Refusal> {
    ensure_public_control_allowed()?;
    publish_window()?;
    ensure_public_control_allowed()
}

/// Record the window that just opened, but only if nothing claimed this
/// instance's editor while it was opening.
///
/// A compare-and-swap against what this open last left recorded: what its own
/// already-open check saw, or the empty record its stale-window retirement
/// left. The OS-close reset claims by removing the record, and it can do that
/// in the gap between those points — for the opening it was reported against,
/// which was legitimately still recorded. Its teardown then closes the plugin's
/// GUI, and this window would be shown over an editor that is already dead.
///
/// So a claim raised after this opening began loses the window: the open is
/// refused, its caller tears down what it built, and the user gets a refusal
/// they can act on rather than an empty frame.
pub(super) fn claim_editor_record_for_opened_window(
    windows: &mut PluginWindowRecords,
    instance_id: &str,
    observed: Option<&str>,
    window_label: &str,
) -> Result<(), PluginGuiError> {
    if windows.get(instance_id).map(String::as_str) != observed {
        return Err(PluginGuiError::EditorStateChanged);
    }

    windows.insert(instance_id.to_string(), window_label.to_string());
    Ok(())
}

/// Publish the plugin window: record the window label BEFORE showing. A close
/// racing the show path must always find the label recorded, otherwise the
/// close-requested reset would miss it and leave a stale entry behind.
pub(super) fn publish_plugin_gui_window_in_label_order<Refusal>(
    insert_label: impl FnOnce() -> Result<(), Refusal>,
    show_window: impl FnOnce(),
) -> Result<(), Refusal> {
    insert_label()?;
    show_window();
    Ok(())
}

pub(super) fn cleanup_opened_engine_gui_after_rejected_lifecycle<Refusal>(
    lifecycle_result: Result<(), Refusal>,
    close_gui: impl FnOnce(),
    remove_window_label: impl FnOnce(),
    destroy_window: impl FnOnce(),
) -> Result<(), Refusal> {
    if let Err(error) = lifecycle_result {
        close_gui();
        remove_window_label();
        destroy_window();
        return Err(error);
    }

    Ok(())
}
