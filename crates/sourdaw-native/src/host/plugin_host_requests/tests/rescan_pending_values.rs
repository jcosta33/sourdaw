use super::*;
use crate::commands::plugins::{get_plugin_parameters, set_plugin_parameter};
use crate::host::native_bridge::HostedPluginSlot;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::host::ui_thread::{call_on_ui_thread, UiThreadTask};
use crate::state::AppState;
use daw_core::PluginInstanceId;
use daw_engine::plugin_slot::NativePlugin;
use daw_plugin_host::PluginParameter;
use sourdaw_harness_fx::{GAIN_DEFAULT, GAIN_PARAM_ID};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

fn instance_id() -> PluginInstanceId {
    PluginInstanceId("inst-1".to_string())
}

fn rescan_wake(state: &AppState) -> Vec<(String, serde_json::Value)> {
    let events = RecordingEventSink::default();
    assert!(serve_channel_wake(
        ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
        &state.engine_plugins,
        &events,
    )
    .is_none());
    events.events()
}

fn parameters(state: &AppState) -> Vec<PluginParameter> {
    crate::block_on_test(get_plugin_parameters(instance_id(), state))
        .expect("the loaded instance answers its parameter command")
}

#[test]
fn a_clap_rescan_keeps_pending_writable_values_and_refreshes_metadata_and_read_only_values() {
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(ui as Arc<dyn UiThread>));

    for pending in [false, true] {
        let mut renamed = fixture_parameter(7);
        renamed.name = "Rescaled cutoff".to_string();
        renamed.value = 0.2;
        renamed.default_value = 0.25;
        renamed.min_value = -2.0;
        renamed.max_value = 2.0;
        renamed.unit = Some("kHz".to_string());
        renamed.step_count = 8;
        renamed.is_list = true;
        renamed.display_text = Some("fresh spelling".to_string());
        let mut read_only = fixture_parameter(8);
        read_only.value = 0.9;
        read_only.is_read_only = true;
        read_only.is_automatable = false;
        let added = fixture_parameter(10);
        let mut newly_writable = fixture_parameter(11);
        newly_writable.value = 0.3;
        let mut previously_read_only = fixture_parameter(11);
        previously_read_only.is_read_only = true;
        let mut sibling = fixture_parameter(12);
        sibling.value = 0.6;
        let mut cached_sibling = fixture_parameter(12);
        cached_sibling.value = 0.1;
        let (plugins, runtime) = rescan_fixture(
            vec![renamed, read_only, added, newly_writable, sibling],
            true,
        );
        plugins
            .lock()
            .expect("plugins")
            .get_mut("inst-1")
            .expect("the fixture is loaded")
            .parameters = vec![
            fixture_parameter(7),
            fixture_parameter(8),
            fixture_parameter(9),
            previously_read_only,
            cached_sibling,
        ];
        let state = AppState {
            engine_plugins: plugins,
            ..AppState::default()
        };

        if pending {
            crate::block_on_test(set_plugin_parameter(instance_id(), 7, 0.75, &state))
                .expect("the host accepts the parameter write");
            assert_eq!(parameters(&state)[0].value, 0.75);
        }
        assert_eq!(runtime.has_pending_parameter_writes(), pending);

        assert_eq!(
            rescan_wake(&state),
            vec![(
                PLUGIN_PARAMETERS_RESCANNED_EVENT.to_string(),
                serde_json::json!({ "instance_id": "inst-1" }),
            )]
        );

        let expected_value = if pending { 0.75 } else { 0.2 };
        assert_eq!(
            state.engine_plugins.lock().expect("plugins")["inst-1"].parameters[0].value,
            expected_value
        );
        assert_eq!(
            state.engine_plugins.lock().expect("plugins")["inst-1"].parameters[4].value,
            0.6
        );
        let refreshed = parameters(&state);
        let cutoff = &refreshed[0];
        assert_eq!(cutoff.value, expected_value);
        assert_eq!(cutoff.name, "Rescaled cutoff");
        assert_eq!(cutoff.default_value, 0.25);
        assert_eq!((cutoff.min_value, cutoff.max_value), (-2.0, 2.0));
        assert_eq!(cutoff.unit.as_deref(), Some("kHz"));
        assert_eq!(cutoff.step_count, 8);
        assert!(cutoff.is_list);
        assert_eq!(cutoff.display_text.as_deref(), Some("fresh spelling"));
        assert_eq!(refreshed[1].value, 0.9);
        assert!(refreshed[1].is_read_only);
        assert_eq!(refreshed[3].value, 0.3);
        assert!(!refreshed[3].is_read_only);
        assert_eq!(refreshed[4].value, 0.6);
        assert_eq!(
            refreshed.iter().map(|entry| entry.id).collect::<Vec<_>>(),
            vec![7, 8, 10, 11, 12]
        );
        assert_eq!(runtime.has_pending_parameter_writes(), pending);
    }
}

struct InstalledClap {
    root: PathBuf,
    path: PathBuf,
}

impl InstalledClap {
    fn create() -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("the clock is after the epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "sourdaw-rescan-clap-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).expect("the fixture directory is created");
        let installed = Self {
            path: root.join("HarnessFx.clap"),
            root,
        };
        std::fs::copy(built_harness_cdylib(), &installed.path)
            .expect("the built CLAP harness is installed");
        installed
    }
}

impl Drop for InstalledClap {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.root).expect("the fixture directory is removed");
    }
}

struct LiveClap {
    state: AppState,
    ui: Arc<DedicatedUiWindowHost>,
    _installed: InstalledClap,
}

impl LiveClap {
    fn create(ui: Arc<DedicatedUiWindowHost>) -> Self {
        let installed = InstalledClap::create();
        let path = installed.path.clone();
        let (runtime, parameters) = call_on_ui_thread(ui.as_ref(), move || {
            let wrapper = ClapWrapper::new(
                path.to_str().expect("the test path is UTF-8"),
                sourdaw_harness_fx::CLAP_PLUGIN_ID,
                48_000.0,
            )
            .expect("the real CLAP harness loads");
            wrapper
                .engine_owned_command_fixture_host_state()
                .mark_parameters_rescan();
            let parameters = wrapper.get_parameters();
            (
                Arc::new(SharedHostedPlugin::new(wrapper.into())),
                parameters,
            )
        })
        .expect("construction runs on the registered UI thread");
        let state = AppState::default();
        state.engine_plugins.lock().expect("plugins").insert(
            "inst-1".to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 11,
                runtime,
                name: "Sourdaw Harness Fx".to_string(),
                parameters,
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events: None,
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
        Self {
            state,
            ui,
            _installed: installed,
        }
    }

    fn runtime(&self) -> Arc<SharedHostedPlugin> {
        Arc::clone(&self.state.engine_plugins.lock().expect("plugins")["inst-1"].runtime)
    }

    fn vendor_gain(&self) -> Option<f64> {
        let runtime = self.runtime();
        let visit = runtime
            .control_visit()
            .expect("the vendor read acquires the control gate");
        visit
            .on_ui_thread(self.ui.as_ref(), CONTROL_TIMEOUT, |plugin| {
                plugin
                    .get_parameters()
                    .into_iter()
                    .find(|parameter| parameter.id == GAIN_PARAM_ID)
                    .map(|parameter| parameter.value)
            })
            .expect("the vendor answers on its registered UI thread")
    }
}

impl Drop for LiveClap {
    fn drop(&mut self) {
        let instances = std::mem::take(&mut *self.state.engine_plugins.lock().expect("plugins"));
        for instance in instances.values() {
            instance.runtime.leave_processing_after_last_block();
        }
        call_on_ui_thread(self.ui.as_ref(), move || drop(instances))
            .expect("the real CLAP instance is destroyed on its UI thread");
    }
}

#[test]
fn a_clap_rescan_keeps_the_accepted_value_until_the_native_slot_delivers_it() {
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let live = LiveClap::create(ui);
    let runtime = live.runtime();
    let mut slot = HostedPluginSlot::new(Arc::clone(&runtime));
    assert_eq!(parameters(&live.state)[0].value, GAIN_DEFAULT);

    crate::block_on_test(set_plugin_parameter(
        instance_id(),
        GAIN_PARAM_ID,
        0.75,
        &live.state,
    ))
    .expect("the host accepts the gain write");
    assert!(runtime.has_pending_parameter_writes());
    assert_eq!(parameters(&live.state)[0].value, 0.75);

    assert_eq!(live.vendor_gain(), Some(GAIN_DEFAULT));

    assert_eq!(rescan_wake(&live.state).len(), 1);
    assert!(runtime.has_pending_parameter_writes());
    assert_eq!(parameters(&live.state)[0].value, 0.75);

    let mut left = [0.0; 64];
    let mut right = [0.0; 64];
    slot.process_audio(&mut left, &mut right, 64);

    assert_eq!(live.vendor_gain(), Some(0.75));
    assert!(!runtime.has_pending_parameter_writes());
    assert_eq!(parameters(&live.state)[0].value, 0.75);
}

struct ReturningEnumerationUi {
    ui: Arc<DedicatedUiWindowHost>,
    first: AtomicBool,
    enumerated: std::sync::mpsc::Sender<()>,
    resume: Mutex<std::sync::mpsc::Receiver<()>>,
}

impl UiThread for ReturningEnumerationUi {
    fn is_ui_thread(&self) -> bool {
        self.ui.is_ui_thread()
    }

    fn run_on_ui_thread(&self, task: &Arc<UiThreadTask>) -> Result<(), UiThreadError> {
        self.ui.run_on_ui_thread(task)?;
        if self.first.swap(false, Ordering::AcqRel) {
            self.enumerated
                .send(())
                .expect("the test awaits enumeration");
            self.resume
                .lock()
                .expect("the resume channel")
                .recv_timeout(Duration::from_secs(10))
                .expect("the test releases the enumeration reply");
        }
        Ok(())
    }
}

#[test]
fn a_clap_rescan_keeps_the_accepted_value_when_audio_drains_before_cache_publication() {
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let live = LiveClap::create(Arc::clone(&ui));
    let runtime = live.runtime();
    let mut slot = HostedPluginSlot::new(Arc::clone(&runtime));
    crate::block_on_test(set_plugin_parameter(
        instance_id(),
        GAIN_PARAM_ID,
        0.75,
        &live.state,
    ))
    .expect("the host accepts the gain write");

    let (enumerated, was_enumerated) = std::sync::mpsc::channel();
    let (resume, may_return) = std::sync::mpsc::channel();
    let returning_ui = ReturningEnumerationUi {
        ui,
        first: AtomicBool::new(true),
        enumerated,
        resume: Mutex::new(may_return),
    };
    let events = RecordingEventSink::default();
    std::thread::scope(|scope| {
        let rescan = scope.spawn(|| {
            rescan_parameters(
                &runtime,
                "inst-1",
                &live.state.engine_plugins,
                &events,
                &returning_ui,
            )
        });
        was_enumerated
            .recv_timeout(Duration::from_secs(10))
            .expect("the UI has enumerated the old vendor value");
        assert!(runtime.has_pending_parameter_writes());

        let mut left = [0.0; 64];
        let mut right = [0.0; 64];
        slot.process_audio(&mut left, &mut right, 64);
        assert!(!runtime.has_pending_parameter_writes());
        resume.send(()).expect("the rescan awaits its UI reply");
        rescan
            .join()
            .expect("the rescan thread completes")
            .expect("the rescan succeeds");
    });

    assert_eq!(
        live.state.engine_plugins.lock().expect("plugins")["inst-1"].parameters[0].value,
        0.75
    );
    assert_eq!(events.events().len(), 1);
    assert_eq!(parameters(&live.state)[0].value, 0.75);
}
