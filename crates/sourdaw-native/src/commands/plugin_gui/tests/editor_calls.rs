use super::super::*;
use super::support::*;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::state::AppState;
use daw_plugin_host::SharedEditorWindow;
use std::sync::Arc;

/// CLAP marks the `gui` extension `[main-thread]` and VST3 binds `IPlugView`
/// to the thread that owns the parent window, and the command runs on a
/// worker — so the open has to land on the shell's thread, not on the one
/// that took the control claim.
#[test]
fn opening_an_editor_runs_the_plugins_gui_lifecycle_on_the_shell_thread() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "engine-owned-fixture", true);
    let windows = DedicatedUiWindowHost::start();

    crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");

    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id],
        "the editor lifecycle must run on the shell's thread and nowhere else"
    );
    assert_ne!(
        windows.thread_id,
        std::thread::current().id(),
        "the fake shell thread must not be this one, or this test proves nothing"
    );
}

/// A host-driven resize is as thread-affine as the open: it calls
/// `checkSizeConstraint` and `onSize` on VST3, and `adjust_size` and
/// `set_size` on CLAP, all of them bound to the thread that owns the window.
/// The command runs on a worker, so the call has to be carried across.
#[test]
fn resizing_an_editor_runs_the_plugins_gui_lifecycle_on_the_shell_thread() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "engine-owned-fixture", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");

    let granted = crate::block_on_test(resize_plugin_gui(
        "engine-owned-fixture".to_string(),
        1024,
        768,
        &windows,
        &state,
    ))
    .expect("an open editor should accept a host resize");

    assert_eq!(
        granted,
        PluginEditorSize {
            width: 1024,
            height: 768
        },
        "the size the plugin granted is what the shell must snap its window to"
    );
    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "the resize must reach the plugin on the shell's thread, like the open"
    );
}

/// The scale half of the same crossing: a window moved to another display
/// tells its editor, and both formats bind that call to the editor's thread.
#[test]
fn re_scaling_an_editor_runs_the_plugins_gui_lifecycle_on_the_shell_thread() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "engine-owned-fixture", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");

    crate::block_on_test(apply_plugin_gui_scale(
        "engine-owned-fixture".to_string(),
        2.0,
        &windows,
        &state,
    ))
    .expect("an open editor should accept the scale of the display it moved to");

    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "the re-scale must reach the plugin on the shell's thread too"
    );
}

/// A command that names nothing must say so rather than reaching into the
/// engine's store for an instance that is not there.
#[test]
fn resizing_an_instance_that_does_not_exist_is_refused_by_name() {
    let state = AppState::default();
    let windows = DedicatedUiWindowHost::start();

    let refused = crate::block_on_test(resize_plugin_gui(
        "ghost".to_string(),
        800,
        600,
        &windows,
        &state,
    ));

    assert_eq!(refused, Err("No plugin instance: ghost".to_string()));
}

/// The window is created before the plugin can be asked whether its editor
/// resizes, so the answer has to reach the shell on the open. A host that
/// decided for itself gives every fixed-layout editor a draggable frame, or
/// freezes every resizable one.
#[test]
fn the_window_is_told_whether_the_plugins_own_editor_accepts_a_host_size() {
    for editor_resizable in [true, false] {
        let state = AppState::default();
        insert_engine_owned_fixture_with_resize_answer(
            &state,
            "engine-owned-fixture",
            editor_resizable,
        );
        let windows = DedicatedUiWindowHost::start();

        crate::block_on_test(open_plugin_gui(
            "engine-owned-fixture".to_string(),
            &windows,
            &state,
        ))
        .expect("the fixture editor should open");

        assert_eq!(
            windows.editor_resizable(),
            Some(editor_resizable),
            "the window must be told the plugin's own answer"
        );
        assert_eq!(
            windows.editor_aspect_ratio(),
            Some(None),
            "the window must be told the plugin's aspect ratio answer on open"
        );
    }
}

/// A host window nothing is ever asked of.
struct UnaddressedWindow;

impl daw_plugin_host::EditorWindowHost for UnaddressedWindow {
    fn show(&self) {}
    fn hide(&self) {}
    fn set_resizable(&self, _resizable: bool) {}
    fn destroy(&self) {}
    fn run_on_window_thread(&self, work: Box<dyn FnOnce() + Send>) -> Result<(), String> {
        work();
        Ok(())
    }
}

/// Where that answer comes from. The plugin is asked while its view is open
/// — the only state in which either format defines the answer — so a host
/// that read it before the open, or after the close, would report a default
/// for every plugin.
#[test]
fn an_opened_editor_reports_the_plugins_own_resize_answer() {
    for (can_resize, aspect_ratio) in [(true, Some(16.0 / 9.0)), (true, None), (false, None)] {
        let mut plugin = RecordingPlugin {
            opens: Some((640, 480)),
            calls: Vec::new(),
            can_resize,
            aspect_ratio,
            editor_window: None,
        };

        let opened = open_editor_reporting_resizability(
            &mut plugin,
            HostWindow {
                resize: Arc::new(|_, _| {}),
                window: Arc::new(UnaddressedWindow),
                scale_factor: 1.0,
            },
            std::ptr::null_mut::<std::ffi::c_void>() as usize,
        )
        .expect("the recording plugin's editor should open");

        assert_eq!(
            opened.can_resize, can_resize,
            "the opened editor must report the plugin's own answer"
        );
        assert_eq!(
            opened.aspect_ratio, aspect_ratio,
            "the opened editor must report the plugin's own aspect ratio"
        );
    }
}

/// A host window that counts the destroys asked of it.
#[derive(Default)]
struct DestroyCountingWindow {
    destroys: std::sync::atomic::AtomicUsize,
}

impl daw_plugin_host::EditorWindowHost for DestroyCountingWindow {
    fn show(&self) {}
    fn hide(&self) {}
    fn set_resizable(&self, _resizable: bool) {}
    fn destroy(&self) {
        self.destroys
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
    fn run_on_window_thread(&self, work: Box<dyn FnOnce() + Send>) -> Result<(), String> {
        work();
        Ok(())
    }
}

/// The open is the only place a plugin learns where its show, hide, closed
/// and new-hints asks are answered. A plugin opened without that window
/// keeps asking into nothing, and every one of those callbacks goes dead.
#[test]
fn an_opened_editor_is_handed_the_window_its_asks_are_answered_in() {
    let window = Arc::new(DestroyCountingWindow::default());
    let mut plugin = RecordingPlugin {
        opens: Some((640, 480)),
        calls: Vec::new(),
        can_resize: false,
        aspect_ratio: None,
        editor_window: None,
    };

    open_editor_reporting_resizability(
        &mut plugin,
        HostWindow {
            resize: Arc::new(|_, _| {}),
            window: Arc::clone(&window) as SharedEditorWindow,
            scale_factor: 1.0,
        },
        std::ptr::null_mut::<std::ffi::c_void>() as usize,
    )
    .expect("the recording plugin's editor should open");

    plugin
        .editor_window
        .as_ref()
        .expect("the open must hand the plugin its host window")
        .destroy();
    assert_eq!(
        window.destroys.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "the window handed over must be the editor's own host window"
    );
}

/// `close_gui` is what reaches VST3 `removed` and CLAP `gui.destroy`, both
/// as thread-affine as the open, and it runs from a different command whose
/// owner lookup waits out an attach transit.
#[test]
fn closing_an_editor_runs_the_plugins_gui_lifecycle_on_the_shell_thread() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "engine-owned-fixture", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");

    crate::block_on_test(close_plugin_gui(
        "engine-owned-fixture".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should close");

    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "the close must reach the plugin on the shell's thread, like the open"
    );
}

/// Whether the audio thread could claim this instance right now: the access
/// seam `with_process` compare-exchanges against is free.
fn audio_seam_is_free(runtime: &SharedHostedPlugin) -> bool {
    runtime.try_claim_control().is_some()
}

/// Runs `editor_call` with the shell's thread parked on the first task it
/// is handed, and reports whether the audio access seam was free while it
/// was parked there. The task is then released and the call's own answer
/// returned with that report.
fn seam_free_while_the_hop_is_parked<Answer: Send>(
    windows: &DedicatedUiWindowHost,
    runtime: &SharedHostedPlugin,
    editor_call: impl FnOnce() -> Answer + Send,
) -> (bool, Answer) {
    let held = windows.hold_next_task();
    std::thread::scope(|scope| {
        let calling = scope.spawn(editor_call);
        held.until_held();
        let free = audio_seam_is_free(runtime);
        held.release();
        (
            free,
            calling.join().expect("the editor call should not panic"),
        )
    })
}

/// The shell's thread has taken the open but not run it, and the plugin's
/// blocks must still be served — a shell busy elsewhere delays the editor,
/// never the audio.
#[test]
fn an_open_waiting_for_the_shell_thread_leaves_the_audio_seam_free() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "parked-open", true);
    let runtime = engine_fixture_runtime(&state, "parked-open");
    let windows = DedicatedUiWindowHost::start();

    let (free, opened) = seam_free_while_the_hop_is_parked(&windows, &runtime, || {
        crate::block_on_test(open_plugin_gui("parked-open".to_string(), &windows, &state))
    });

    assert!(
        free,
        "the audio thread must be able to claim the plugin while the open waits for the shell"
    );
    assert!(
        opened
            .expect("the open should succeed once the shell runs it")
            .is_open
    );
}

#[test]
fn a_close_waiting_for_the_shell_thread_leaves_the_audio_seam_free() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "parked-close", true);
    let runtime = engine_fixture_runtime(&state, "parked-close");
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "parked-close".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");

    let (free, closed) = seam_free_while_the_hop_is_parked(&windows, &runtime, || {
        crate::block_on_test(close_plugin_gui(
            "parked-close".to_string(),
            &windows,
            &state,
        ))
    });

    assert!(
        free,
        "the audio thread must be able to claim the plugin while the close waits for the shell"
    );
    closed.expect("the close should succeed once the shell runs it");
    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "the close still reaches the plugin on the shell's thread"
    );
}

#[test]
fn is_plugin_gui_supported_queries_the_engine_owned_runtime_owner() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", true);

    let result = crate::block_on_test(is_plugin_gui_supported(
        "engine-owned-fixture".to_string(),
        &state,
    ));

    assert_eq!(result, Ok(true));
}

#[test]
fn opening_a_dormant_editor_runs_with_the_plugin_map_released() {
    let (state, calls) = state_with_a_held_dormant_editor();
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .remove("held");
    let windows = Arc::new(DedicatedUiWindowHost::start());
    let opening_windows = Arc::clone(&windows);
    let (map_was_free, other_answer, opened) =
        editor_call_held_inside_the_plugin(&state, calls, move |state| {
            crate::block_on_test(open_editor_in_new_window(
                "held".to_string(),
                opening_windows.as_ref(),
                state,
            ))
            .map(|info| info.is_open)
            .map_err(|error| error.to_string())
        });

    assert_only_the_held_instance_was_held(map_was_free, other_answer);
    assert_eq!(opened, Ok(true));
}
