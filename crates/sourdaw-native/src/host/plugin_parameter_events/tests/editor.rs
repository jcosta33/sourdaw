//! Editor tests: resize, teardown, hide, dormant instances and busy stores.

use super::support::*;
use super::*;

/// The `(width, height)` host-window moves a fixture recorded, in order.
type WindowSizes = Arc<Mutex<Vec<(u32, u32)>>>;

/// One fixture whose plugin raised `clap_host_gui.request_resize` exactly as
/// a plugin does from its own callback — size slot recorded, process-wide
/// hint set, channel untouched — with every host-window move recorded into
/// the returned log.
fn wrapper_with_resize_asked(size: (u32, u32)) -> (ClapWrapper, WindowSizes) {
    let mut wrapper = fixture_wrapper();
    let applied: WindowSizes = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&applied);
    // No host-request wake: the window alone admits the ask, as it does on
    // an instance loaded before the engine ran.
    wrapper.set_editor_window_resizer(Arc::new(move |width, height| {
        sink.lock().expect("resize log").push((width, height));
    }));
    wrapper
        .engine_owned_command_fixture_host_state()
        .request_editor_resize(size.0, size.1);
    (wrapper, applied)
}

/// `gui.request_resize` is the other ask a plugin may raise from any thread,
/// and the tick is the only thing that answers it now the channel is gone: a
/// tick that skipped this leg would leave the recorded size inside the
/// instance for good. Delivered exactly once — the apply takes the slot.
#[test]
fn a_tick_applies_the_editor_resize_the_plugin_asked_for_exactly_once() {
    let _guard = hint_guard();
    let (wrapper, applied) = wrapper_with_resize_asked((1024, 768));
    let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
    let sink = RecordingEventSink::default();

    tick(&engine_plugins, &sink);

    assert_eq!(
        applied.lock().expect("resize log").as_slice(),
        [(1024, 768)],
        "the window moves to the size the plugin named"
    );
    assert_eq!(
        sink.events(),
        Vec::new(),
        "the answer to a resize is the window changing size; nothing is emitted"
    );
    assert!(
        !take_pending_editor_resize_signal(),
        "a tick that found the hint consumes it, and an applied ask raises it for nothing"
    );

    tick(&engine_plugins, &sink);

    assert_eq!(
        applied.lock().expect("resize log").as_slice(),
        [(1024, 768)],
        "one ask moves the window once, not on every later tick"
    );
}

/// The hint is what keeps an idle session free: without the gate every tick
/// would take every instance's control seam sixty times a second.
#[test]
fn a_tick_with_no_resize_hint_applies_nothing() {
    let _guard = hint_guard();
    let (wrapper, applied) = wrapper_with_resize_asked((640, 480));
    let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
    take_pending_editor_resize_signal();
    let sink = RecordingEventSink::default();

    tick(&engine_plugins, &sink);

    assert!(
        applied.lock().expect("resize log").is_empty(),
        "a tick that found no hint must not have applied the size behind it"
    );
}

/// Coalescing, pinned: the slot holds one size, so a burst of asks leaves
/// the newest standing and one apply carries it. The channel this replaced
/// collapsed the same way — every queued follow-up read the slot at drain
/// time — so the consumer sees exactly what it always saw: the last size,
/// applied once.
#[test]
fn a_burst_of_resize_asks_applies_the_newest_size_once() {
    let _guard = hint_guard();
    let (wrapper, applied) = wrapper_with_resize_asked((640, 480));
    wrapper
        .engine_owned_command_fixture_host_state()
        .request_editor_resize(1280, 720);
    let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
    let sink = RecordingEventSink::default();

    tick(&engine_plugins, &sink);

    assert_eq!(
        applied.lock().expect("resize log").as_slice(),
        [(1280, 720)],
        "the newest size is the one applied, and it is applied once"
    );
}

/// An instance mid-unload refuses public control, and the resize leg has to
/// survive that: the plugin is going away, and the tick serves every other
/// instance and the knob drain behind it.
#[test]
fn a_resize_for_an_unloading_instance_is_dropped_rather_than_fatal() {
    let _guard = hint_guard();
    let (wrapper, applied) = wrapper_with_resize_asked((1024, 768));
    let (engine_plugins, _queue, runtime) = instance_map(wrapper);
    runtime.begin_unload();
    let sink = RecordingEventSink::default();

    tick(&engine_plugins, &sink);

    assert!(
        applied.lock().expect("resize log").is_empty(),
        "an instance that refuses public control cannot have been resized"
    );
    assert!(
        !take_pending_editor_resize_signal(),
        "an instance that is never coming back must not have the hint raised for it again"
    );
}

/// The gate an instance's control commands serialize on is held for as long
/// as the command holding it runs, and `open_gui` or `set_state` on a large
/// preset is unbounded third-party code. A resize leg that queued on it
/// would park this thread — and with it every other plugin's knob feed — for
/// that whole duration.
///
/// The tick runs on its own thread here so a leg that parks fails the test
/// rather than hanging the suite.
#[test]
fn a_tick_skips_a_resize_for_an_instance_whose_control_gate_is_held_and_asks_again_later() {
    let _guard = hint_guard();
    let (wrapper, applied) = wrapper_with_resize_asked((1024, 768));
    let (engine_plugins, _queue, runtime) = instance_map(wrapper);
    let sink = Arc::new(RecordingEventSink::default());

    let (holding, gate_taken) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    let holder = std::thread::spawn(move || {
        runtime
            .with_control(Duration::from_secs(5), |_plugin| {
                holding.send(()).expect("the test is still listening");
                released.recv().expect("the test releases the gate");
                Ok::<_, String>(())
            })
            .expect("a live fixture accepts control");
    });
    gate_taken
        .recv_timeout(Duration::from_secs(2))
        .expect("the holder takes the gate");

    let (finished, ticked) = std::sync::mpsc::channel();
    let ticking_plugins = Arc::clone(&engine_plugins);
    let ticking_sink = Arc::clone(&sink);
    std::thread::spawn(move || {
        run_tick(
            &ticking_plugins,
            &CommandPlugins::default(),
            &mut OpenGestures::new(),
            ticking_sink.as_ref(),
        );
        let _ = finished.send(());
    });

    ticked
        .recv_timeout(Duration::from_secs(2))
        .expect("the tick must not queue on a control gate another caller holds");
    assert!(
        applied.lock().expect("resize log").is_empty(),
        "an instance the resize could not get into has not been resized"
    );
    assert!(
        take_pending_editor_resize_signal(),
        "a live instance the resize skipped must be asked again on the next tick"
    );

    release.send(()).expect("the holder is still waiting");
    holder.join().expect("the holder thread finishes");
}

/// A plugin that reports its editor destroyed from its own thread is
/// answered on the next tick, and on the editor window's own thread: the
/// `gui.destroy` acknowledgement and the window's teardown both run where
/// the shell drains its editor work, never on the drain thread itself.
#[test]
fn a_tick_acknowledges_an_editor_the_plugin_destroyed_on_its_windows_thread() {
    let _guard = hint_guard();
    let shell = DedicatedUiWindowHost::start();
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), true);
    assert!(wrapper.set_plugin_host_request_notifier(Box::new(|_| {})));
    let editor_calls = wrapper
        .engine_owned_command_fixture_gui_threads()
        .expect("a fixture logs its editor calls");
    let window: Arc<dyn PluginEditorWindow> = Arc::from(
        shell
            .create_editor_window("plugin-editor-inst-1", "Drain Fixture", "inst-1")
            .expect("the shell opens a window"),
    );
    wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
    wrapper.set_editor_window(editor_window_host(&window));
    wrapper
        .open_gui(std::ptr::null_mut())
        .expect("the fixture opens its editor");
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_editor_closed(true);
    let (engine_plugins, _queue, runtime) = instance_map(wrapper);

    tick(&engine_plugins, &RecordingEventSink::default());

    assert_eq!(
        editor_calls.lock().expect("editor call log").last(),
        Some(&shell.thread_id),
        "the acknowledgement must run on the window's thread"
    );
    assert_eq!(shell.window_calls(), vec![("destroy", shell.thread_id)]);
    let reopened = runtime.try_with_control(Duration::from_secs(1), |plugin| {
        plugin
            .open_gui(std::ptr::null_mut())
            .map_err(|error| error.to_string())
    });
    assert!(
        reopened.is_ok(),
        "the acknowledged session leaves room for a new editor: {reopened:?}"
    );
}

/// A window whose thread refuses its first hop, as a shell mid-teardown does,
/// and carries every later one out.
struct WindowRefusingItsFirstHop {
    inner: Arc<dyn PluginEditorWindow>,
    refused: AtomicBool,
}

impl PluginEditorWindow for WindowRefusingItsFirstHop {
    fn native_handle_ptr(
        &self,
    ) -> Result<*mut std::ffi::c_void, crate::host::plugin_window::PluginWindowError> {
        self.inner.native_handle_ptr()
    }

    fn set_size(&self, width: u32, height: u32) {
        self.inner.set_size(width, height);
    }

    fn set_resizable(&self, resizable: bool) {
        self.inner.set_resizable(resizable);
    }

    fn set_aspect_ratio(&self, aspect_ratio: Option<f64>) {
        self.inner.set_aspect_ratio(aspect_ratio);
    }

    fn show_and_focus(&self) {
        self.inner.show_and_focus();
    }

    fn destroy(&self) {
        self.inner.destroy();
    }

    fn show(&self) {
        self.inner.show();
    }

    fn hide(&self) {
        self.inner.hide();
    }

    fn run_on_ui_thread(&self, work: Box<dyn FnOnce() + Send>) -> Result<(), String> {
        if !self.refused.swap(true, Ordering::SeqCst) {
            return Err("the shell's thread is not taking work".to_string());
        }
        self.inner.run_on_ui_thread(work)
    }
}

/// A hop the window's thread refused never ran, so the plugin's ask is still
/// owed an answer: the next tick makes it, rather than leaving a dead window
/// standing and the editor impossible to reopen.
#[test]
fn an_ask_whose_hop_the_window_thread_refused_is_answered_on_the_next_tick() {
    let _guard = hint_guard();
    let shell = DedicatedUiWindowHost::start();
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), true);
    assert!(wrapper.set_plugin_host_request_notifier(Box::new(|_| {})));
    let window: Arc<dyn PluginEditorWindow> = Arc::new(WindowRefusingItsFirstHop {
        inner: Arc::from(
            shell
                .create_editor_window("plugin-editor-inst-1", "Drain Fixture", "inst-1")
                .expect("the shell opens a window"),
        ),
        refused: AtomicBool::new(false),
    });
    wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
    wrapper.set_editor_window(editor_window_host(&window));
    wrapper
        .open_gui(std::ptr::null_mut())
        .expect("the fixture opens its editor");
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_editor_closed(true);
    let (engine_plugins, _queue, _runtime) = instance_map(wrapper);

    tick(&engine_plugins, &RecordingEventSink::default());

    assert_eq!(
        shell.window_calls(),
        Vec::new(),
        "a refused hop answers nothing"
    );
    assert!(
        take_pending_editor_resize_signal(),
        "the unanswered ask raises the hint again for the next tick"
    );
    daw_plugin_host::signal_pending_editor_resize();

    tick(&engine_plugins, &RecordingEventSink::default());

    assert_eq!(shell.window_calls(), vec![("destroy", shell.thread_id)]);
}

/// A plugin that ended its editor and asked for nothing else is answered by
/// the acknowledgement alone: the window is torn down.
#[test]
fn a_closed_ask_with_no_other_asks_tears_the_editor_down() {
    let _guard = hint_guard();
    let shell = DedicatedUiWindowHost::start();
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), true);
    assert!(wrapper.set_plugin_host_request_notifier(Box::new(|_| {})));
    let window: Arc<dyn PluginEditorWindow> = Arc::from(
        shell
            .create_editor_window("plugin-editor-inst-1", "Drain Fixture", "inst-1")
            .expect("the shell opens a window"),
    );
    wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
    wrapper.set_editor_window(editor_window_host(&window));
    wrapper
        .open_gui(std::ptr::null_mut())
        .expect("the fixture opens its editor");
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_editor_closed(false);
    let (engine_plugins, _queue, _runtime) = instance_map(wrapper);

    tick(&engine_plugins, &RecordingEventSink::default());

    assert_eq!(shell.window_calls(), vec![("destroy", shell.thread_id)]);
}

/// One instance loaded before the engine ran: in the command-owned store
/// alone, with the engine's store empty.
fn dormant_map(wrapper: ClapWrapper) -> CommandPlugins {
    let mut map = HashMap::new();
    map.insert(
        "inst-1".to_string(),
        PluginInstanceData::dormant_fixture(wrapper.into()),
    );
    Arc::new(Mutex::new(map))
}

fn tick_with_dormant(command_plugins: &CommandPlugins) {
    run_tick(
        &EnginePlugins::default(),
        command_plugins,
        &mut OpenGestures::new(),
        &RecordingEventSink::default(),
    );
}

/// An editor opens on an instance the engine does not own yet, so the
/// plugin's own close reaches the shell window before playback ever starts.
#[test]
fn a_tick_tears_down_the_editor_a_dormant_instance_reported_closed() {
    let _guard = hint_guard();
    let shell = DedicatedUiWindowHost::start();
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), true);
    let window: Arc<dyn PluginEditorWindow> = Arc::from(
        shell
            .create_editor_window("plugin-editor-inst-1", "Drain Fixture", "inst-1")
            .expect("the shell opens a window"),
    );
    wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
    wrapper.set_editor_window(editor_window_host(&window));
    wrapper
        .open_gui(std::ptr::null_mut())
        .expect("the fixture opens its editor");
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_editor_closed(true);
    let command_plugins = dormant_map(wrapper);

    tick_with_dormant(&command_plugins);

    assert_eq!(shell.window_calls(), vec![("destroy", shell.thread_id)]);
}

/// A dormant load installs no host-request wake, so the window is all that
/// admits a plugin's hide; the tick still carries it to the shell window.
#[test]
fn a_tick_hides_the_editor_a_dormant_instance_asked_to_hide() {
    let _guard = hint_guard();
    let shell = DedicatedUiWindowHost::start();
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), true);
    let window: Arc<dyn PluginEditorWindow> = Arc::from(
        shell
            .create_editor_window("plugin-editor-inst-1", "Drain Fixture", "inst-1")
            .expect("the shell opens a window"),
    );
    wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
    wrapper.set_editor_window(editor_window_host(&window));
    wrapper
        .open_gui(std::ptr::null_mut())
        .expect("the fixture opens its editor");
    assert!(
        wrapper
            .engine_owned_command_fixture_host_state()
            .request_editor_visibility(EditorVisibility::Hide),
        "a window admits the hide with no wake installed"
    );
    let command_plugins = dormant_map(wrapper);

    tick_with_dormant(&command_plugins);

    assert_eq!(shell.window_calls(), vec![("hide", shell.thread_id)]);
}

#[test]
fn a_tick_applies_the_editor_resize_a_dormant_instance_asked_for() {
    let _guard = hint_guard();
    let (wrapper, applied) = wrapper_with_resize_asked((1024, 768));
    let command_plugins = dormant_map(wrapper);

    tick_with_dormant(&command_plugins);

    assert_eq!(
        applied.lock().expect("resize log").as_slice(),
        [(1024, 768)]
    );
}

/// A worker may hold the command-owned store while it waits for the shell's
/// UI thread. The tick does not queue behind it, which would hold every
/// plugin's knob edits too; it asks again and serves the instance once the
/// store is free.
#[test]
fn a_tick_that_finds_the_command_store_busy_serves_it_on_the_next_tick() {
    let _guard = hint_guard();
    let (wrapper, applied) = wrapper_with_resize_asked((800, 600));
    let command_plugins = dormant_map(wrapper);

    let held = command_plugins.lock().expect("plugins lock");
    tick_with_dormant(&command_plugins);
    drop(held);

    assert!(applied.lock().expect("resize log").is_empty());
    assert!(
        take_pending_editor_resize_signal(),
        "a busy store raises the editor hint again"
    );
    daw_plugin_host::signal_pending_editor_resize();

    tick_with_dormant(&command_plugins);

    assert_eq!(applied.lock().expect("resize log").as_slice(), [(800, 600)]);
}
