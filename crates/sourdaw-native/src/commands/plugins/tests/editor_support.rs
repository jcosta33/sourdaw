use super::super::*;
use super::support::scan::*;
use super::support::ui::*;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use crate::state::PluginRegistryEntry;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use daw_plugin_host::PluginError;
use std::sync::Arc;
use std::sync::Mutex;

/// A plugin that records the thread its editor support was asked on. The
/// real VST3 backend's ask is a `createView` — the format has no other
/// "has an editor" query — so this stands in for exactly the call the load
/// path must not make on its own worker.
struct EditorSupportThreadPlugin {
    offered: bool,
    asked_on: Arc<Mutex<Vec<std::thread::ThreadId>>>,
}

impl AudioPlugin for EditorSupportThreadPlugin {
    fn has_gui(&self) -> bool {
        self.asked_on
            .lock()
            .expect("asked-on log")
            .push(std::thread::current().id());
        self.offered
    }

    fn process(&mut self, _: &[&[f32]], _: &mut [&mut [f32]], _: usize) {}
    fn set_parameter(&mut self, _: u32, _: f64) {}
    fn get_parameters(&self) -> Vec<PluginParameter> {
        Vec::new()
    }
    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        Ok(Vec::new())
    }
    fn set_state(&mut self, _: &[u8]) -> Result<(), PluginError> {
        Ok(())
    }
}

/// The editor-support helper's own contract, apart from any load: the ask
/// is an editor call for VST3 — a real `createView` before any window
/// exists — so it has to reach the plugin on the shell's UI thread like the
/// open it precedes, not on the worker that took it. Both answers cross: a
/// plugin that offers an editor and one that does not must keep their own
/// answer through the hop.
#[test]
fn editor_support_keeps_the_plugins_answer_across_the_thread_hop() {
    for offered in [true, false] {
        let asked_on = Arc::new(Mutex::new(Vec::new()));
        let mut plugin = EditorSupportThreadPlugin {
            offered,
            asked_on: Arc::clone(&asked_on),
        };
        let windows = DedicatedUiWindowHost::start();

        let answer =
            editor_support_on_ui_thread(&windows, &mut plugin).expect("the ask must be answered");

        assert_eq!(
            answer, offered,
            "the plugin's own answer must survive the hop, whatever it is"
        );
        assert_eq!(
            *asked_on.lock().expect("asked-on log"),
            [windows.thread_id],
            "the editor-support ask must reach the plugin on the shell's thread and nowhere \
                 else"
        );
        assert_ne!(
            windows.thread_id,
            std::thread::current().id(),
            "the fake shell thread must not be this one, or this test proves nothing"
        );
    }
}

/// The registry row the load-path tests resolve. The format is `clap`
/// because the runtime they inject is a CLAP fixture; nothing else in the
/// row reaches the plugin, whose construction the test replaces.
fn register_editor_support_fixture(plugins: &LoadFixtureRoot, state: &AppState) {
    plugins.insert_entry(
        state,
        "editor-support-fixture".to_string(),
        PluginRegistryEntry {
            path: "/plugins/editor-support-fixture.clap".to_string(),
            stable_id: "editor-support-fixture".to_string(),
            descriptor_id: "com.sourdaw.editor-support-fixture".to_string(),
            format: "clap".to_string(),
            name: "Editor Support Fixture".to_string(),
            num_inputs: 2,
            num_outputs: 2,
            has_custom_ui: true,
            capability_metadata_reason: None,
            chain_kind: DeviceKind::Effect,
            scanned_fingerprint: None,
        },
    );
}

/// The load path's own routing, one level deeper than the helper test
/// above: the ask has to cross inside the real `load_plugin`, from the
/// worker that took the load, against a runtime the load itself
/// constructed. The fixture records the thread its support was asked on,
/// so the assertion is the plugin's own observation of its caller.
#[test]
fn loading_a_plugin_asks_its_editor_support_on_the_shells_ui_thread() {
    let plugins =
        LoadFixtureRoot::create("loading-a-plugin-asks-its-editor-support-on-the-shells-ui-th");
    let state = AppState::default();
    register_editor_support_fixture(&plugins, &state);
    let wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Editor Support Fixture", Vec::new(), true);
    let asked_on = wrapper
        .engine_owned_command_fixture_editor_support_threads()
        .expect("the command fixture records its editor-support asks");
    let runtime_slot = Arc::new(Mutex::new(Some(HostedRuntime::from(wrapper))));
    let slot = Arc::clone(&runtime_slot);
    let windows = DedicatedUiWindowHost::start();

    let instance = crate::block_on_test(load_plugin_with_backend(
        PluginId("editor-support-fixture".to_string()),
        PluginInstanceId("editor-support-instance".to_string()),
        &windows,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
            Ok(slot
                .lock()
                .expect("fixture runtime slot")
                .take()
                .expect("the fixture runtime is single-use"))
        },
    ))
    .expect("the fixture plugin should load");

    assert_ne!(
        windows.thread_id,
        std::thread::current().id(),
        "the fake shell thread must not be this one, or this test proves nothing"
    );
    assert_eq!(
        instance.name, "Editor Support Fixture",
        "the loaded instance must be the fixture the load constructed"
    );
    assert!(
        state
            .plugins
            .lock()
            .expect("plugins lock")
            .contains_key("editor-support-instance"),
        "a load with no engine behind it keeps its plugin in the command-owned map"
    );
    assert_eq!(
        *asked_on.lock().expect("editor-support ask log"),
        [windows.thread_id],
        "the load's editor-support ask must reach the plugin on the shell's thread and \
             nowhere else"
    );
}

/// Register one fixture row per hosted format, so a load test can name the
/// format it is loading.
fn register_thread_fixture(
    plugins: &LoadFixtureRoot,
    state: &AppState,
    plugin_id: &str,
    format: &str,
) {
    plugins.insert_entry(
        state,
        plugin_id.to_string(),
        PluginRegistryEntry {
            path: format!("/plugins/{plugin_id}.{format}"),
            stable_id: plugin_id.to_string(),
            descriptor_id: "0123456789ABCDEF0123456789ABCDEF".to_string(),
            format: format.to_string(),
            name: "Thread Fixture".to_string(),
            num_inputs: 2,
            num_outputs: 2,
            has_custom_ui: false,
            capability_metadata_reason: None,
            chain_kind: DeviceKind::Effect,
            scanned_fingerprint: None,
        },
    );
}

/// A fixture runtime whose teardown appends the thread it ran on to the
/// returned log.
fn runtime_recording_teardown(
    activated: bool,
) -> (HostedRuntime, Arc<Mutex<Vec<std::thread::ThreadId>>>) {
    let torn_down_on = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&torn_down_on);
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Thread Fixture", Vec::new(), false);
    if !activated {
        wrapper.deactivate_engine_owned_command_fixture();
    }
    wrapper.observe_engine_owned_command_fixture_teardown(Box::new(move || {
        log.lock()
            .expect("teardown log")
            .push(std::thread::current().id());
    }));
    (HostedRuntime::from(wrapper), torn_down_on)
}

/// The defect behind #6588: a VST3 module's entry, its factory and the
/// component's `initialize` ran on the worker that took the load, and a
/// plugin whose module startup builds a Qt application asserted it was on
/// the main queue and killed the app. Both formats bind instantiation to
/// the host's main thread — CLAP marks `plugin.init` and `activate`
/// `[main-thread]` — so the construction the load injects must run on the
/// shell's UI thread, whichever format the registry names.
#[test]
fn loading_a_plugin_constructs_its_runtime_on_the_shells_ui_thread() {
    let plugins =
        LoadFixtureRoot::create("loading-a-plugin-constructs-its-runtime-on-the-shells-ui-thr");
    for format in ["vst3", "clap"] {
        let state = AppState::default();
        let plugin_id = format!("thread-fixture-{format}");
        register_thread_fixture(&plugins, &state, &plugin_id, format);
        let windows = DedicatedUiWindowHost::start();
        let constructed_on = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&constructed_on);

        crate::block_on_test(load_plugin_with_backend(
            PluginId(plugin_id.clone()),
            PluginInstanceId(format!("{plugin_id}-instance")),
            &windows,
            &state,
            plugins.scan_policy(),
            unexpected_rescan,
            move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
                log.lock()
                    .expect("construction log")
                    .push(std::thread::current().id());
                Ok(runtime_recording_teardown(true).0)
            },
        ))
        .expect("the fixture plugin should load");

        assert_ne!(
            windows.thread_id,
            std::thread::current().id(),
            "the fake shell thread must not be this one, or this test proves nothing"
        );
        assert_eq!(
            *constructed_on.lock().expect("construction log"),
            [windows.thread_id],
            "a {format} runtime must be constructed on the shell's UI thread and nowhere else"
        );
    }
}

/// Unloading is the other half of the same law: dropping the runtime runs
/// the plugin's `deactivate`/`destroy` (CLAP) or `setActive(false)`,
/// `terminate` and module exit (VST3), all main-thread work.
#[test]
fn unloading_a_plugin_tears_its_runtime_down_on_the_shells_ui_thread() {
    let plugins =
        LoadFixtureRoot::create("unloading-a-plugin-tears-its-runtime-down-on-the-shells-ui-t");
    let state = AppState::default();
    register_thread_fixture(&plugins, &state, "thread-fixture-unload", "vst3");
    let windows = DedicatedUiWindowHost::start();
    let (runtime, torn_down_on) = runtime_recording_teardown(true);

    crate::block_on_test(load_plugin_with_backend(
        PluginId("thread-fixture-unload".to_string()),
        PluginInstanceId("thread-fixture-unload-instance".to_string()),
        &windows,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| Ok(runtime),
    ))
    .expect("the fixture plugin should load");
    let reply = crate::block_on_test(unload_plugin(
        Some(PluginInstanceId(
            "thread-fixture-unload-instance".to_string(),
        )),
        &windows,
        &state,
    ))
    .expect("the unload runs");

    assert_eq!(
        reply.unloaded_instance_ids,
        ["thread-fixture-unload-instance"]
    );
    assert_eq!(
        *torn_down_on.lock().expect("teardown log"),
        [windows.thread_id],
        "the unloaded runtime must be torn down on the shell's UI thread and nowhere else"
    );
}

/// A load refused after its runtime was built tears that runtime down on
/// the shell's UI thread too: a refusal is a teardown like any other.
#[test]
fn a_refused_load_tears_its_runtime_down_on_the_shells_ui_thread() {
    let plugins =
        LoadFixtureRoot::create("a-refused-load-tears-its-runtime-down-on-the-shells-ui-threa");
    let state = AppState::default();
    register_thread_fixture(&plugins, &state, "thread-fixture-refused", "vst3");
    let windows = DedicatedUiWindowHost::start();
    let (runtime, torn_down_on) = runtime_recording_teardown(false);

    crate::block_on_test(load_plugin_with_backend(
        PluginId("thread-fixture-refused".to_string()),
        PluginInstanceId("thread-fixture-refused-instance".to_string()),
        &windows,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| Ok(runtime),
    ))
    .expect_err("a plugin that never activated must not load");

    assert_eq!(
        *torn_down_on.lock().expect("teardown log"),
        [windows.thread_id],
        "the refused runtime must be torn down on the shell's UI thread and nowhere else"
    );
}

/// A refusal whose teardown hop never lands must not fall back to tearing
/// the runtime down on the worker — that is the crash — nor leak it: the
/// runtime is retired, and the next sweep that reaches the UI thread frees
/// it.
#[test]
fn a_refused_load_whose_teardown_hop_never_lands_retires_the_runtime() {
    let plugins =
        LoadFixtureRoot::create("a-refused-load-whose-teardown-hop-never-lands-retires-the-ru");
    let state = AppState::default();
    register_thread_fixture(&plugins, &state, "thread-fixture-deferred", "vst3");
    let (runtime, torn_down_on) = runtime_recording_teardown(false);

    crate::block_on_test(load_plugin_with_backend(
        PluginId("thread-fixture-deferred".to_string()),
        PluginInstanceId("thread-fixture-deferred-instance".to_string()),
        &ScriptedUiWindowHost::new(&[true, false]),
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| Ok(runtime),
    ))
    .expect_err("a plugin that never activated must not load");

    assert!(
        torn_down_on.lock().expect("teardown log").is_empty(),
        "a teardown that could not reach the UI thread must not run on this one"
    );
    assert_eq!(
        state
            .retired_engine_plugins
            .lock()
            .expect("retirement lock")
            .len(),
        1,
        "the runtime must be retired for a later sweep, not lost"
    );

    let windows = DedicatedUiWindowHost::start();
    state.sweep_retired_engine_plugins(&windows);
    assert_eq!(
        *torn_down_on.lock().expect("teardown log"),
        [windows.thread_id]
    );
}

/// A registration refused after the runtime moved into its shared owner,
/// while another holder — a watcher that cloned it out of `engine_plugins`
/// — still has it. Dropping the refusal's reference would make that holder
/// the final owner, and its thread would run the plugin's teardown; the
/// owner is retired instead, so the sweep frees it on the shell's UI thread.
#[test]
fn a_registration_refusal_that_cannot_take_its_runtime_back_retires_it() {
    let state = AppState::default();
    let (runtime, torn_down_on) = runtime_recording_teardown(true);
    let shared = Arc::new(SharedHostedPlugin::new(runtime));
    let watcher_clone = Arc::clone(&shared);

    let refusal = RegistrationRefusal::recovered(PluginCommandError::SessionFull, shared, &state);
    drop(watcher_clone);

    assert!(
        refusal.runtime.is_none(),
        "a runtime another holder is inside cannot be handed back"
    );
    assert!(
        torn_down_on.lock().expect("teardown log").is_empty(),
        "the holder letting go must not have torn the runtime down on its thread"
    );
    let windows = DedicatedUiWindowHost::start();
    state.sweep_retired_engine_plugins(&windows);
    assert_eq!(
        *torn_down_on.lock().expect("teardown log"),
        [windows.thread_id],
        "the retired runtime must be torn down by the sweep, on the shell's UI thread"
    );
}

/// A shell whose UI thread cannot take the lend — the give-up the real
/// seam's deadline produces. Swallowing it (`.unwrap_or(false)`) would
/// report a successful load whose plugin has its GUI permanently hidden,
/// so the load must refuse with the lend's own failure and leave no
/// instance behind.
#[test]
fn a_load_whose_editor_support_lend_never_lands_refuses_the_plugin() {
    let plugins =
        LoadFixtureRoot::create("a-load-whose-editor-support-lend-never-lands-refuses-the-plu");
    let state = AppState::default();
    register_editor_support_fixture(&plugins, &state);
    let wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Editor Support Fixture", Vec::new(), true);
    let asked_on = wrapper
        .engine_owned_command_fixture_editor_support_threads()
        .expect("the command fixture records its editor-support asks");
    let runtime_slot = Arc::new(Mutex::new(Some(HostedRuntime::from(wrapper))));
    let slot = Arc::clone(&runtime_slot);

    let error = crate::block_on_test(load_plugin_with_backend(
        PluginId("editor-support-fixture".to_string()),
        PluginInstanceId("lend-refused-instance".to_string()),
        &ScriptedUiWindowHost::refusing_the_editor_ask(),
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
            Ok(slot
                .lock()
                .expect("fixture runtime slot")
                .take()
                .expect("the fixture runtime is single-use"))
        },
    ))
    .expect_err("a load whose editor-support lend fails must refuse")
    .to_string();

    assert_eq!(
        error, "the shell's UI thread did not take the editor call",
        "the refusal must be the lend's own failure, not a later one"
    );
    assert!(
        asked_on.lock().expect("editor-support ask log").is_empty(),
        "a lend that never landed must not have reached the plugin either"
    );
    assert!(
        !state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .contains_key("lend-refused-instance")
            && !state
                .plugins
                .lock()
                .expect("plugins lock")
                .contains_key("lend-refused-instance"),
        "a refused load must leave no instance behind"
    );
}

/// An empty descriptor id used to be replaced by the display name, which is
/// not a CLAP id: the load failed later, blaming the plugin's own entry
/// point for an id this host invented.
#[test]
fn load_plugin_refuses_a_clap_entry_with_no_descriptor_id() {
    let plugins = LoadFixtureRoot::create("load-plugin-refuses-a-clap-entry-with-no-descriptor-id");
    let state = AppState::default();
    let path = plugins.insert_entry(
        &state,
        "clap-without-descriptor-id".to_string(),
        PluginRegistryEntry {
            path: "/plugins/no-descriptor-id.clap".to_string(),
            stable_id: "clap-without-descriptor-id".to_string(),
            descriptor_id: String::new(),
            format: "clap".to_string(),
            name: "Nameless".to_string(),
            num_inputs: 2,
            num_outputs: 2,
            has_custom_ui: false,
            capability_metadata_reason: None,
            chain_kind: DeviceKind::Effect,
            scanned_fingerprint: None,
        },
    );

    let result = crate::block_on_test(load_plugin_with_backend(
        PluginId("clap-without-descriptor-id".to_string()),
        PluginInstanceId("clap-instance".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        create_hosted_runtime,
    ));

    let error = result
        .expect_err("a registry entry with no CLAP id must not load")
        .to_string();
    // Exact, because the substitute id produced a library-load failure that
    // also named the file: only the refusal's own wording distinguishes
    // "this entry carries no CLAP id" from "the file would not load".
    assert_eq!(
        error,
        format!(
            "CLAP plugin {path} reports no descriptor id in the registry \
                 entry for clap-without-descriptor-id. Rescan the plugin directory."
        )
    );
    assert!(
        !state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .contains_key("clap-instance")
            && !state
                .plugins
                .lock()
                .expect("plugins lock")
                .contains_key("clap-instance"),
        "a refused load must leave no instance behind"
    );
}
