//! Flush-answer tests: replaced owners, withdrawals, unloading instances and held control gates.

use super::support::*;
use super::*;

/// Raise `clap_host_params.request_flush` on a fixture exactly as a plugin
/// does from inside its own callback — flag recorded, process-wide hint set,
/// no channel touched.
fn asking_for_a_flush(wrapper: ClapWrapper) -> ClapWrapper {
    wrapper
        .engine_owned_command_fixture_host_state()
        .request_parameters_flush();
    wrapper
}

#[test]
fn replaced_owner_at_ui_landing_wakes_the_replacement_without_flushing_old() {
    use crate::host::plugin_host_requests::registered_ui_thread_guard;
    use crate::host::ui_thread::{UiThread, UiThreadError, UiThreadTask};
    use std::sync::atomic::Ordering;

    struct ReplacingUi {
        instances: EnginePlugins,
        replacement: Mutex<Option<EnginePluginInstanceData>>,
    }
    impl UiThread for ReplacingUi {
        fn is_ui_thread(&self) -> bool {
            false
        }
        fn run_on_ui_thread_within(
            &self,
            task: &Arc<UiThreadTask>,
            _: Duration,
        ) -> Result<(), UiThreadError> {
            if let Some(record) = self.replacement.lock().unwrap().take() {
                self.instances
                    .lock()
                    .unwrap()
                    .insert("inst-1".into(), record);
            }
            task.run();
            Ok(())
        }
    }
    let _guard = hint_guard();
    *INACTIVE_FLUSH_LAST.lock().unwrap() = None;
    INACTIVE_FLUSH_RETRY.lock().unwrap().clear();
    let mut original = fixture_wrapper();
    let old = original.install_engine_owned_flush_witness();
    original.deactivate_engine_owned_command_fixture();
    old[4].store(1, Ordering::Release);
    original.request_engine_owned_flush_witness();
    let (instances, _, _old_runtime) = instance_map(original);
    let mut replacement = fixture_wrapper();
    let new = replacement.install_engine_owned_flush_witness();
    replacement.deactivate_engine_owned_command_fixture();
    new[4].store(2, Ordering::Release);
    replacement.request_engine_owned_flush_witness();
    let (replacement_map, _, _) = instance_map(replacement);
    let record = replacement_map.lock().unwrap().remove("inst-1").unwrap();
    let ui = Arc::new(ReplacingUi {
        instances: Arc::clone(&instances),
        replacement: Mutex::new(Some(record)),
    });
    let _registered = registered_ui_thread_guard(Some(ui as Arc<dyn UiThread>));
    let sink = RecordingEventSink::default();

    tick(&instances, &sink);
    assert_eq!(old[0].load(Ordering::Acquire), 0);
    assert_eq!(new[0].load(Ordering::Acquire), 0);
    assert_eq!(new[4].load(Ordering::Acquire), 2);
    assert!(sink.events().is_empty());
    tick(&instances, &sink);
    assert_eq!(old[0].load(Ordering::Acquire), 0);
    assert_eq!(new[0].load(Ordering::Acquire), 1);
    assert_eq!(sink.events().len(), 1);
    assert_eq!(sink.events()[0].1["events"][0]["value"], 0.25);
}

#[test]
fn withdrawn_flush_does_not_run_late_or_delay_replacement() {
    use crate::host::plugin_host_requests::{registered_ui_thread_guard, use_ui_thread};
    use crate::host::ui_thread::{PostedUiThread, UiThread, UiThreadError, UiThreadTask};
    use std::sync::atomic::Ordering;

    struct UnpumpedUi(PostedUiThread);
    impl UiThread for UnpumpedUi {
        fn is_ui_thread(&self) -> bool {
            false
        }
        fn run_on_ui_thread_within(
            &self,
            task: &Arc<UiThreadTask>,
            deadline: Duration,
        ) -> Result<(), UiThreadError> {
            self.0.post_and_wait_within(task, deadline, || Ok(()))
        }
    }
    let _guard = hint_guard();
    *INACTIVE_FLUSH_LAST.lock().unwrap() = None;
    INACTIVE_FLUSH_RETRY.lock().unwrap().clear();
    let parked = Arc::new(UnpumpedUi(PostedUiThread::new(Duration::from_secs(1))));
    let _registered =
        registered_ui_thread_guard(Some(Arc::clone(&parked) as Arc<dyn UiThread>));
    let mut original = fixture_wrapper();
    let old = original.install_engine_owned_flush_witness();
    original.deactivate_engine_owned_command_fixture();
    old[4].store(1, Ordering::Release);
    original.request_engine_owned_flush_witness();
    let (instances, _, old_runtime) = instance_map(original);
    let sink = RecordingEventSink::default();
    tick(&instances, &sink);
    assert_eq!(old[0].load(Ordering::Acquire), 0);
    assert_eq!(old[4].load(Ordering::Acquire), 1);

    let mut replacement = fixture_wrapper();
    let new = replacement.install_engine_owned_flush_witness();
    replacement.deactivate_engine_owned_command_fixture();
    new[4].store(2, Ordering::Release);
    replacement.request_engine_owned_flush_witness();
    let (replacement_map, _, _) = instance_map(replacement);
    let record = replacement_map.lock().unwrap().remove("inst-1").unwrap();
    instances.lock().unwrap().insert("inst-1".into(), record);
    let ui = Arc::new(DedicatedUiWindowHost::start());
    use_ui_thread(ui as Arc<dyn UiThread>);
    parked.0.drain();
    assert_eq!(old[0].load(Ordering::Acquire), 0);
    tick(&instances, &sink);
    assert_eq!(new[0].load(Ordering::Acquire), 1);
    assert_eq!(old[0].load(Ordering::Acquire), 0);
    assert_eq!(sink.events().len(), 1);
    assert_eq!(sink.events()[0].1["events"][0]["value"], 0.25);
    drop(old_runtime);
}

#[test]
fn active_service_ends_an_old_inactive_retry_episode() {
    use crate::host::plugin_host_requests::{registered_ui_thread_guard, use_ui_thread};
    use crate::host::ui_thread::UiThread;
    use daw_plugin_host::HostedRuntime;
    use std::sync::atomic::Ordering;

    let _guard = hint_guard();
    *INACTIVE_FLUSH_LAST.lock().unwrap() = None;
    INACTIVE_FLUSH_RETRY.lock().unwrap().clear();
    let _registered = registered_ui_thread_guard(None);
    let mut wrapper = fixture_wrapper();
    let observations = wrapper.install_engine_owned_flush_witness();
    wrapper.deactivate_engine_owned_command_fixture();
    observations[4].store(1, Ordering::Release);
    wrapper.request_engine_owned_flush_witness();
    let (instances, _, runtime) = instance_map(wrapper);
    let sink = RecordingEventSink::default();
    tick(&instances, &sink);
    assert_eq!(observations[0].load(Ordering::Acquire), 0);
    {
        let mut retries = INACTIVE_FLUSH_RETRY.lock().unwrap();
        assert_eq!(retries.len(), 1);
        retries[0].1 = Instant::now() + Duration::from_secs(60);
    }
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            let HostedRuntime::Clap(wrapper) = plugin else {
                panic!("expected CLAP")
            };
            assert!(wrapper.activate_engine_owned_flush_witness());
            Ok::<_, String>(())
        })
        .unwrap();
    tick(&instances, &sink);
    assert_eq!(observations[0].load(Ordering::Acquire), 1);
    assert_eq!(sink.events().len(), 1);
    observations[4].store(2, Ordering::Release);
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            let HostedRuntime::Clap(wrapper) = plugin else {
                panic!("expected CLAP")
            };
            wrapper.deactivate_engine_owned_command_fixture();
            wrapper.request_engine_owned_flush_witness();
            Ok::<_, String>(())
        })
        .unwrap();
    use_ui_thread(Arc::new(DedicatedUiWindowHost::start()) as Arc<dyn UiThread>);
    tick(&instances, &sink);
    assert_eq!(observations[0].load(Ordering::Acquire), 2);
    assert_eq!(sink.events().len(), 2);
    assert_eq!(sink.events()[1].1["events"][0]["value"], 0.25);
    tick(&instances, &sink);
    assert_eq!(observations[0].load(Ordering::Acquire), 2);
    assert_eq!(sink.events().len(), 2);
}

#[test]
fn inactive_flush_waits_for_a_registered_ui_and_retries_once() {
    use crate::host::plugin_host_requests::{registered_ui_thread_guard, use_ui_thread};
    use crate::host::ui_thread::UiThread;
    use std::sync::atomic::Ordering;

    let _guard = hint_guard();
    *INACTIVE_FLUSH_LAST.lock().unwrap() = None;
    INACTIVE_FLUSH_RETRY.lock().unwrap().clear();
    let _registered = registered_ui_thread_guard(None);
    let mut wrapper = fixture_wrapper();
    let observations = wrapper.install_engine_owned_flush_witness();
    wrapper.deactivate_engine_owned_command_fixture();
    observations[4].store(2, Ordering::Release);
    wrapper.request_engine_owned_flush_witness();
    let (instances, _, _) = instance_map(wrapper);
    let sink = RecordingEventSink::default();

    tick(&instances, &sink);
    assert_eq!(observations[0].load(Ordering::Acquire), 0);
    assert_eq!(observations[4].load(Ordering::Acquire), 2);
    assert!(sink.events().is_empty());
    let ui = Arc::new(DedicatedUiWindowHost::start());
    use_ui_thread(ui as Arc<dyn UiThread>);
    std::thread::sleep(INACTIVE_FLUSH_RETRY_DELAY + Duration::from_millis(10));
    tick(&instances, &sink);
    assert_eq!(observations[0].load(Ordering::Acquire), 1);
    assert_eq!(observations[4].load(Ordering::Acquire), 0);
    assert_eq!(sink.events().len(), 1);
    tick(&instances, &sink);
    assert_eq!(observations[0].load(Ordering::Acquire), 1);
    assert_eq!(sink.events().len(), 1);
}

#[test]
fn repeated_inactive_requester_does_not_starve_another_owner() {
    use crate::host::plugin_host_requests::registered_ui_thread_guard;
    use crate::host::ui_thread::UiThread;
    use daw_plugin_host::HostedRuntime;
    use std::sync::atomic::Ordering;

    let _guard = hint_guard();
    *INACTIVE_FLUSH_LAST.lock().unwrap() = None;
    INACTIVE_FLUSH_RETRY.lock().unwrap().clear();
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(ui as Arc<dyn UiThread>));
    let mut first = fixture_wrapper();
    let first_observations = first.install_engine_owned_flush_witness();
    first.deactivate_engine_owned_command_fixture();
    first_observations[4].store(1, Ordering::Release);
    first.request_engine_owned_flush_witness();
    let (instances, _, first_runtime) = instance_map(first);
    let mut second = fixture_wrapper();
    let second_observations = second.install_engine_owned_flush_witness();
    second.deactivate_engine_owned_command_fixture();
    second_observations[4].store(2, Ordering::Release);
    second.request_engine_owned_flush_witness();
    let (second_map, _, _) = instance_map(second);
    let second_record = second_map.lock().unwrap().remove("inst-1").unwrap();
    instances
        .lock()
        .unwrap()
        .insert("inst-2".into(), second_record);
    let sink = RecordingEventSink::default();

    tick(&instances, &sink);
    assert_eq!(first_observations[0].load(Ordering::Acquire), 1);
    assert_eq!(second_observations[0].load(Ordering::Acquire), 0);
    first_observations[4].store(1, Ordering::Release);
    first_runtime
        .with_control(Duration::from_secs(2), |plugin| {
            let HostedRuntime::Clap(wrapper) = plugin else {
                panic!("expected CLAP")
            };
            wrapper.request_engine_owned_flush_witness();
            Ok::<_, String>(())
        })
        .unwrap();
    tick(&instances, &sink);
    assert_eq!(first_observations[0].load(Ordering::Acquire), 1);
    assert_eq!(second_observations[0].load(Ordering::Acquire), 1);
    assert_eq!(sink.events().len(), 2);
}

#[test]
fn failed_ui_reactivation_flushes_once_on_the_registered_ui() {
    use crate::commands::plugins::{
        register_runtime_with_engine, RegisteredPlugin, VettedRegistryEntry,
    };
    use crate::host::latency_watcher::sweep_registered_for_test;
    use crate::host::plugin_host_requests::registered_ui_thread_guard;
    use crate::host::ui_thread::{call_on_ui_thread, UiThread};
    use crate::state::AppState;
    use daw_plugin_host::{HostedPluginRuntime, HostedRuntime};
    use std::sync::atomic::Ordering;

    let _hint_guard = hint_guard();
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let (engine, mut audio) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let state = Arc::new(AppState::default());
    *state.engine.lock().unwrap() = Some(engine);
    let (wrapper, observations) = call_on_ui_thread(ui.as_ref(), || {
        ClapWrapper::mark_engine_owned_flush_witness_thread(7);
        let mut wrapper = fixture_wrapper();
        let observations = wrapper.install_engine_owned_flush_witness();
        assert!(wrapper.activate_engine_owned_flush_witness());
        (wrapper, observations)
    })
    .unwrap();
    assert_eq!(observations[5].load(Ordering::Acquire), 1);
    assert_eq!(observations[6].load(Ordering::Acquire), 7);
    let runtime = HostedRuntime::from(wrapper);
    let processing = runtime.processing_gate();
    let registration = register_runtime_with_engine(
        state.engine.lock().unwrap().as_mut().unwrap(),
        &state,
        "inst-1",
        runtime,
        RegisteredPlugin {
            name: "Drain Fixture",
            parameters: &[],
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            latency_frames: 0,
            load_resolution: &VettedRegistryEntry::fixture(),
            reload_receipt: None,
            loading_document: None,
        },
    )
    .unwrap_or_else(|_| panic!("fixture registers"));
    audio.render(64).unwrap();
    let runtime = Arc::clone(&registration.runtime);
    std::thread::spawn(move || {
        runtime
            .with_control(Duration::from_secs(2), |plugin| {
                let HostedRuntime::Clap(wrapper) = plugin else {
                    panic!("expected CLAP")
                };
                wrapper.restart_engine_owned_flush_witness();
                Ok::<_, String>(())
            })
            .unwrap()
    })
    .join()
    .unwrap();
    let sink = Arc::new(RecordingEventSink::default());
    let sweep_state = Arc::clone(&state);
    let sweep_sink = Arc::clone(&sink);
    std::thread::spawn(move || {
        sweep_registered_for_test(
            &sweep_state.engine_plugins,
            &sweep_state.engine,
            sweep_sink.as_ref(),
        )
    })
    .join()
    .unwrap();
    assert_eq!(observations[5].load(Ordering::Acquire), 2);
    assert_eq!(observations[6].load(Ordering::Acquire), 7);
    assert!(!processing.is_processing());
    let runtime = Arc::clone(&registration.runtime);
    observations[4].store(2, Ordering::Release);
    std::thread::spawn(move || {
        runtime
            .with_control(Duration::from_secs(2), |plugin| {
                let HostedRuntime::Clap(wrapper) = plugin else {
                    panic!("expected CLAP")
                };
                assert!(!wrapper.is_activated());
                wrapper.request_engine_owned_flush_witness();
                Ok::<_, String>(())
            })
            .unwrap()
    })
    .join()
    .unwrap();
    let events = Arc::clone(&state.engine_plugins);
    let tick_sink = Arc::clone(&sink);
    let worker_id = std::thread::spawn(move || {
        ClapWrapper::mark_engine_owned_flush_witness_thread(2);
        run_tick(
            &events,
            &CommandPlugins::default(),
            &mut OpenGestures::new(),
            tick_sink.as_ref(),
        );
        std::thread::current().id()
    })
    .join()
    .unwrap();
    let emitted = sink.events();
    eprintln!("inactive witness: ui={:?}, worker={worker_id:?}, activations={}, activation_label={}, flush={}, flush_label={}, events={emitted:?}", ui.thread_id, observations[5].load(Ordering::Acquire), observations[6].load(Ordering::Acquire), observations[0].load(Ordering::Acquire), observations[1].load(Ordering::Acquire));
    assert_ne!(worker_id, ui.thread_id);
    assert_eq!(observations[0].load(Ordering::Acquire), 1);
    assert_eq!(observations[1].load(Ordering::Acquire), 7);
    assert_eq!(
        emitted
            .iter()
            .filter(|(event, _)| event == PLUGIN_PARAMETER_EVENTS_EVENT)
            .count(),
        1
    );
    assert!(emitted
        .iter()
        .any(|(event, payload)| event == PLUGIN_PARAMETER_EVENTS_EVENT
            && payload["events"][0]["value"] == 0.25));
}

/// `request_flush` is an ask from a plugin outside the audio thread, and
/// nothing else answers it: the request watcher never hears about it, so a
/// tick that skipped the flush leg would leave the plugin's changes inside it
/// for good.
#[test]
fn a_tick_answers_the_flush_a_plugin_asked_for_and_publishes_what_it_handed_over() {
    let _guard = hint_guard();
    let (engine_plugins, queue, _runtime) = instance_map(asking_for_a_flush(fixture_wrapper()));
    let sink = RecordingEventSink::default();

    // What the plugin handed over. Staged directly because the fixture has no
    // `params` extension of its own to emit through.
    assert!(queue.push(PluginParameterEvent::value(5, 0.75)));
    take_pending_parameter_events_signal();

    tick(&engine_plugins, &sink);

    assert_eq!(
        sink.events(),
        vec![(
            PLUGIN_PARAMETER_EVENTS_EVENT.to_string(),
            serde_json::json!({
                "instance_id": "inst-1",
                "generation": queue.generation(),
                "events": [{ "param_id": 5, "kind": "value", "value": 0.75 }],
            }),
        )]
    );
}

/// The gate an instance's control commands serialize on is held for as long
/// as the command holding it runs, and `open_gui` or `set_state` on a large
/// preset is unbounded third-party code. A flush leg that queued on it would
/// park this thread — and with it every other plugin's knob feed — for that
/// whole duration.
///
/// The tick runs on its own thread here so a leg that parks fails the test
/// rather than hanging the suite.
#[test]
fn a_tick_skips_an_instance_whose_control_gate_is_held_and_asks_again_later() {
    let _guard = hint_guard();
    let (engine_plugins, queue, runtime) = instance_map(asking_for_a_flush(fixture_wrapper()));
    let sink = Arc::new(RecordingEventSink::default());

    assert!(queue.push(PluginParameterEvent::value(5, 0.75)));
    take_pending_parameter_events_signal();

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
    assert_eq!(
        sink.events(),
        Vec::new(),
        "an instance the flush could not get into has handed nothing over"
    );
    assert!(
        take_pending_parameter_flush_signal(),
        "a live instance the flush skipped must be asked again on the next tick"
    );

    release.send(()).expect("the holder is still waiting");
    holder.join().expect("the holder thread finishes");
}

/// An instance mid-unload refuses public control, and the flush leg has to
/// survive that: the plugin is going away, and the tick serves every other
/// instance and the knob drain behind it.
#[test]
fn a_flush_for_an_unloading_instance_is_dropped_rather_than_fatal() {
    let _guard = hint_guard();
    let (engine_plugins, queue, runtime) = instance_map(asking_for_a_flush(fixture_wrapper()));
    let sink = RecordingEventSink::default();

    assert!(queue.push(PluginParameterEvent::value(5, 0.75)));
    take_pending_parameter_events_signal();
    runtime.begin_unload();

    tick(&engine_plugins, &sink);

    assert_eq!(
        sink.events(),
        Vec::new(),
        "an instance that refuses public control cannot have been flushed"
    );
    assert!(
        !take_pending_parameter_flush_signal(),
        "an instance that is never coming back must not have the hint raised for it again"
    );
}
