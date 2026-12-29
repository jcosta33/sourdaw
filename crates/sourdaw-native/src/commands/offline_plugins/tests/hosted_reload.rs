use super::support::*;
use super::*;
use crate::commands::plugins::{
    activate_plugin_with_backend, set_plugin_state_bytes, PluginActivation,
    PluginActivationDisposition,
};
use crate::host::hosted_reload::{state_digest, HostedPluginDocument, HostedReloadRequest};
use crate::host::native_bridge::PARAMETER_TEXT_BUDGET;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::host::plugin_window::{PluginEditorWindow, PluginWindowError, PluginWindowHost};
use crate::host::ui_thread::{UiThread, UiThreadError};
use daw_core::{PluginId, PluginInstanceId};

#[test]
fn vst3_hosted_reload_recovers_the_same_accepted_runtime() {
    exercise_vst3_hosted_reload(false);
}

#[test]
fn vst3_hosted_reload_recovers_the_same_engine_owned_runtime() {
    exercise_vst3_hosted_reload(true);
}

fn exercise_vst3_hosted_reload(engine_owned: bool) {
    let fx = InstalledFx::create("vst3-hosted-reload");
    let state = AppState::default();
    let host = ReloadUi::new();
    let _engine_receivers = if engine_owned {
        let (engine, commands, retired) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().unwrap() = Some(engine);
        Some((commands, retired))
    } else {
        None
    };
    let descriptor = format_class_id(&VST3_CLASS_ID);
    let resolution = fx.load_resolution(Format::Vst3, &descriptor);
    let mut entry = resolution.entry;
    entry.scanned_fingerprint = Some(resolution.fingerprint);
    state
        .plugin_registry
        .lock()
        .unwrap()
        .insert("reload-fx".into(), entry);
    let outgoing = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "outgoing".into(),
    };
    let incoming = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "incoming".into(),
    };
    let saved = daw_plugin_host::vst3_wrapper::encode_state(
        &sourdaw_harness_fx::state::encode(RecordedState {
            gain: 0.499,
            configured_mode: 0,
            last_block_mode: -1,
            declared_min_frames: u32::MAX,
            smallest_block_frames: u32::MAX,
        }),
        &[],
    );
    let request = HostedReloadRequest {
        project_id: "aaaa4050-9999-4368-851f-c754297c6180".into(),
        device_id: "saved-device".into(),
        saved_state_sha256: Some(state_digest(&saved)),
    };
    let constructed = Arc::new(AtomicUsize::new(0));
    let activate = |document: &HostedPluginDocument| {
        let constructed = Arc::clone(&constructed);
        block_on_test(activate_plugin_with_backend(
            PluginActivation {
                plugin_id: PluginId("reload-fx".into()),
                instance_id: PluginInstanceId("reload-instance".into()),
                scope: Some((document, Some(&request))),
            },
            &host,
            &state,
            PluginScanPolicy::with_allowed_roots(vec![fx.root.clone()]),
            |_: &str, _: &Path, _: &str, _: &str| panic!("unchanged fixture must not rescan"),
            move |backend, path: &str, descriptor: &str, sample_rate, block_size| {
                constructed.fetch_add(1, Ordering::SeqCst);
                create_hosted_runtime(backend, path, descriptor, sample_rate, block_size)
            },
        ))
    };
    state
        .set_hosted_plugin_document(Some(outgoing.clone()))
        .unwrap();
    assert_eq!(
        activate(&outgoing).unwrap().disposition,
        PluginActivationDisposition::Loaded
    );
    block_on_test(set_plugin_state_bytes(
        "reload-instance".into(),
        &saved,
        outgoing,
        &state,
    ))
    .unwrap();
    let retained = || {
        if engine_owned {
            crate::host::dormant_attach_wake::RuntimeClone::engine_owned(
                &state
                    .engine_plugins
                    .lock()
                    .unwrap()
                    .get("reload-instance")
                    .unwrap()
                    .runtime,
            )
        } else {
            crate::commands::plugins::dormant_plugin_runtime(&state, "reload-instance")
                .unwrap()
                .unwrap()
        }
    };
    let before = retained();
    state
        .set_hosted_plugin_document(Some(incoming.clone()))
        .unwrap();
    let before_hops = host.bounded_reads.load(Ordering::SeqCst);
    host.refuse.store(true, Ordering::SeqCst);
    let refusal = activate(&incoming).expect_err("a UI hop withdrawn unrun refuses adoption");
    assert!(refusal.to_string().contains("UI"), "{refusal}");
    host.refuse.store(false, Ordering::SeqCst);
    if !engine_owned {
        before
            .with_control(Duration::from_secs(1), |plugin| {
                plugin.set_parameter(GAIN_PARAM_ID, 0.375);
                Ok::<_, std::convert::Infallible>(())
            })
            .unwrap();
    }
    host.refuse_after.store(before_hops + 2, Ordering::SeqCst);
    let expected_gain = if engine_owned { 0.499 } else { 0.375 };
    let adopted = activate(&incoming).expect("matching accepted VST3 survives a new document");
    assert!(
        host.bounded_reads.load(Ordering::SeqCst) >= before_hops + 3,
        "enumeration and display use bounded UI hops after the refused hop"
    );
    let optional_text_deadline = host
        .requested_deadline
        .lock()
        .unwrap()
        .expect("the optional text visit requested a deadline");
    assert!(
        optional_text_deadline <= PARAMETER_TEXT_BUDGET,
        "optional text uses its own budget, not the mandatory metadata deadline"
    );
    assert!(!host.wrong_thread.load(Ordering::SeqCst));
    assert_eq!(
        adopted
            .instance
            .parameters
            .iter()
            .find(|p| p.id == GAIN_PARAM_ID)
            .unwrap()
            .value,
        expected_gain
    );
    assert!(
        adopted
            .instance
            .parameters
            .iter()
            .all(|p| p.display_text.is_none()),
        "optional UI text withdrawal keeps numeric metadata and permits adoption"
    );
    host.refuse_after.store(usize::MAX, Ordering::SeqCst);
    assert_eq!(adopted.disposition, PluginActivationDisposition::Adopted);
    let after = retained();
    assert!(Arc::ptr_eq(&before, &after));
    assert_eq!(constructed.load(Ordering::SeqCst), 1);
    let bytes = read_plugin_state_chunk("reload-instance", &state).unwrap();
    assert_eq!(
        decode(&decode_vst3_container(&bytes).unwrap().0)
            .unwrap()
            .gain,
        expected_gain
    );
    assert!(
        activate(&incoming).is_err(),
        "ordinary same-document duplicate stays refused"
    );
    let wrong_state_document = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "wrong-state".into(),
    };
    state
        .set_hosted_plugin_document(Some(wrong_state_document.clone()))
        .unwrap();
    let wrong_state = HostedReloadRequest {
        project_id: request.project_id.clone(),
        device_id: request.device_id.clone(),
        saved_state_sha256: Some(state_digest(&[1, 2, 3])),
    };
    let refusal = block_on_test(activate_plugin_with_backend(
        PluginActivation {
            plugin_id: PluginId("reload-fx".into()),
            instance_id: PluginInstanceId("reload-instance".into()),
            scope: Some((&wrong_state_document, Some(&wrong_state))),
        },
        &host,
        &state,
        PluginScanPolicy::with_allowed_roots(vec![fx.root.clone()]),
        |_: &str, _: &Path, _: &str, _: &str| panic!("unchanged fixture must not rescan"),
        |_, _, _, _, _| panic!("mismatched saved state must not construct"),
    ))
    .expect_err("different saved state cannot adopt a retained instance");
    assert!(refusal.to_string().contains("already exists"));
    let wrong_window = HostedPluginDocument {
        window_id: "another-window".into(),
        document_id: "another-document".into(),
    };
    state
        .set_hosted_plugin_document(Some(wrong_window.clone()))
        .unwrap();
    assert!(activate(&wrong_window)
        .unwrap_err()
        .to_string()
        .contains("already exists"));
    assert!(Arc::ptr_eq(&before, &retained()));
    assert_eq!(constructed.load(Ordering::SeqCst), 1);
}

#[test]
fn vst3_state_command_preserves_state_when_component_refuses() {
    let fx = InstalledFx::create("vst3-state-refusal");
    let state = AppState::default();
    let host = ReloadUi::new();
    let document = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "document".into(),
    };
    state
        .set_hosted_plugin_document(Some(document.clone()))
        .unwrap();

    let descriptor = format_class_id(&VST3_CLASS_ID);
    let resolution = fx.load_resolution(Format::Vst3, &descriptor);
    let mut entry = resolution.entry;
    entry.scanned_fingerprint = Some(resolution.fingerprint);
    state
        .plugin_registry
        .lock()
        .unwrap()
        .insert("refusal-fx".into(), entry);
    let activated = block_on_test(activate_plugin_with_backend(
        PluginActivation {
            plugin_id: PluginId("refusal-fx".into()),
            instance_id: PluginInstanceId("refusal-instance".into()),
            scope: Some((&document, None)),
        },
        &host,
        &state,
        PluginScanPolicy::with_allowed_roots(vec![fx.root.clone()]),
        |_: &str, _: &Path, _: &str, _: &str| panic!("unchanged fixture must not rescan"),
        |backend, path, descriptor, sample_rate, block_size| {
            create_hosted_runtime(backend, path, descriptor, sample_rate, block_size)
        },
    ))
    .unwrap();
    assert_eq!(activated.disposition, PluginActivationDisposition::Loaded);

    let saved = |gain| {
        daw_plugin_host::vst3_wrapper::encode_state(
            &sourdaw_harness_fx::state::encode(RecordedState {
                gain,
                configured_mode: 0,
                last_block_mode: MODE_NEVER_SET,
                declared_min_frames: u32::MAX,
                smallest_block_frames: u32::MAX,
            }),
            &[],
        )
    };
    block_on_test(set_plugin_state_bytes(
        "refusal-instance".into(),
        &saved(0.375),
        document.clone(),
        &state,
    ))
    .unwrap();
    let before = read_plugin_state_chunk("refusal-instance", &state).unwrap();
    assert_eq!(
        decode(&decode_vst3_container(&before).unwrap().0).unwrap().gain,
        0.375
    );

    let refused = daw_plugin_host::vst3_wrapper::encode_state(b"invalid component state", &[]);
    let error = block_on_test(set_plugin_state_bytes(
        "refusal-instance".into(),
        &refused,
        document.clone(),
        &state,
    ))
    .unwrap_err();
    assert!(error.contains("refused the processor state saved in this project"), "{error}");
    assert_eq!(read_plugin_state_chunk("refusal-instance", &state).unwrap(), before);

    block_on_test(set_plugin_state_bytes(
        "refusal-instance".into(),
        &saved(0.625),
        document,
        &state,
    ))
    .unwrap();
    let after = read_plugin_state_chunk("refusal-instance", &state).unwrap();
    assert_eq!(
        decode(&decode_vst3_container(&after).unwrap().0).unwrap().gain,
        0.625
    );
}

struct ReloadUi {
    ui: DedicatedUiWindowHost,
    bounded_reads: AtomicUsize,
    requested_deadline: Mutex<Option<Duration>>,
    refuse: AtomicBool,
    refuse_after: AtomicUsize,
    wrong_thread: Arc<AtomicBool>,
}
impl ReloadUi {
    fn new() -> Self {
        Self {
            ui: DedicatedUiWindowHost::start(),
            bounded_reads: AtomicUsize::new(0),
            requested_deadline: Mutex::new(None),
            refuse: AtomicBool::new(false),
            refuse_after: AtomicUsize::new(usize::MAX),
            wrong_thread: Arc::new(AtomicBool::new(false)),
        }
    }
}
impl UiThread for ReloadUi {
    fn is_ui_thread(&self) -> bool {
        self.ui.is_ui_thread()
    }
    fn run_on_ui_thread(&self, task: &Arc<UiThreadTask>) -> Result<(), UiThreadError> {
        self.ui.run_on_ui_thread(task)
    }
    fn run_on_ui_thread_within(
        &self,
        task: &Arc<UiThreadTask>,
        deadline: Duration,
    ) -> Result<(), UiThreadError> {
        assert!(deadline <= Duration::from_secs(2));
        *self.requested_deadline.lock().unwrap() = Some(deadline);
        let call = self.bounded_reads.fetch_add(1, Ordering::SeqCst) + 1;
        if self.refuse.load(Ordering::SeqCst) || call > self.refuse_after.load(Ordering::SeqCst) {
            return Err(UiThreadError::NotRunInTime);
        }
        let expected = self.ui.thread_id;
        let wrong = Arc::clone(&self.wrong_thread);
        let task = Arc::clone(task);
        self.ui.run_on_ui_thread(&UiThreadTask::new(move || {
            if thread::current().id() != expected {
                wrong.store(true, Ordering::SeqCst);
            }
            task.run();
        }))
    }
}
impl PluginWindowHost for ReloadUi {
    fn window_exists(&self, _: &str) -> bool {
        false
    }
    fn create_editor_window(
        &self,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<Box<dyn PluginEditorWindow>, PluginWindowError> {
        Err(PluginWindowError::NoWindowServer)
    }
    fn destroy_window(&self, _: &str) {}
    fn hide_window(&self, _: &str) {}
    fn show_window(&self, _: &str) {}
}
