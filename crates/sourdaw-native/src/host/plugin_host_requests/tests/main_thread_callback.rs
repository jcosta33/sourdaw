use super::*;

/// A recorded `request_callback` ask must reach the plugin as an
/// `on_main_thread` service through the control seam. The ask was raised
/// before any watcher ran, so the hint it left is the only thing that can
/// bring the sweep to it. The fixture has no plugin body to call, so the
/// observable is the ask itself: the service visit consumes it, where a
/// sweep that skipped the instance would leave it standing.
#[test]
fn a_hinted_main_thread_callback_ask_is_serviced_by_the_watcher_loop() {
    let _guard = main_thread_callback_hint_guard();
    let _registered = registered_ui_thread_guard(Some(Arc::new(
        crate::host::plugin_window::testing::DedicatedUiWindowHost::start(),
    )));
    let (engine_plugins, runtime) = main_thread_callback_fixture();
    let (sender, receiver) = channel::<QueuedRequest>();
    let sink = RecordingEventSink::default();

    // Exactly one pass of the real loop: the closed channel reports the
    // disconnect at once, the pass still services the hint the fixture's
    // ask raised, and only then does the loop end.
    drop(sender);
    serve_wakes_and_hints(&receiver, &engine_plugins, &sink);

    assert!(
        !take_pending_main_thread_callback_signal(),
        "a serviced ask raises no retry"
    );
    assert!(
        !ask_still_pending(engine_plugins, runtime),
        "the hinted ask was serviced, not left pending"
    );
}

#[test]
fn coalesced_clap_callback_requests_reach_the_registered_ui_thread() {
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;
    use std::thread;

    let _hint_guard = main_thread_callback_hint_guard();
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
    let calls = wrapper.install_engine_owned_command_fixture_callback_witness();
    let (engine_plugins, runtime) = engine_plugins_for_callback_fixture(wrapper);

    let mut sibling =
        ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
    let sibling_calls = sibling.install_engine_owned_command_fixture_callback_witness();
    engine_plugins
        .lock()
        .expect("engine plugins")
        .insert("inst-2".to_string(), callback_fixture_entry(sibling, 12));

    let sink = RecordingEventSink::default();

    let (watcher_id, requester_id) = thread::scope(|scope| {
        let (sender, receiver) = channel::<QueuedRequest>();
        drop(sender);

        let (control_done, control_observed) = channel();
        let (requests_done, requests_raised) = channel();
        let engine_plugins = &engine_plugins;
        let sink = &sink;
        let watcher = thread::Builder::new()
            .name("clap-callback-watcher".to_string())
            .spawn_scoped(scope, move || {
                serve_wakes_and_hints(&receiver, engine_plugins, sink);
                control_done.send(()).expect("control pass observer");
                if requests_raised.recv().is_ok() {
                    serve_wakes_and_hints(&receiver, engine_plugins, sink);
                }
                thread::current().id()
            })
            .expect("spawn callback watcher");

        control_observed.recv().expect("no-request watcher pass");
        assert!(calls.lock().expect("callback calls").is_empty());
        assert!(sibling_calls.lock().expect("sibling calls").is_empty());

        let requester = thread::Builder::new()
            .name("clap-callback-requester".to_string())
            .spawn_scoped(scope, || {
                runtime
                    .with_control(CONTROL_TIMEOUT, |plugin| {
                        let daw_plugin_host::HostedRuntime::Clap(wrapper) = plugin else {
                            panic!("expected the CLAP callback fixture");
                        };
                        assert!(wrapper.request_engine_owned_command_fixture_callback());
                        assert!(wrapper.request_engine_owned_command_fixture_callback());
                        Ok::<_, std::convert::Infallible>(())
                    })
                    .expect("request callbacks through the CLAP host ABI");
                thread::current().id()
            })
            .expect("spawn callback requester");
        let requester_id = requester.join().expect("callback requester completed");
        requests_done.send(()).expect("request pass starts");
        let watcher_id = watcher.join().expect("callback watcher completed");
        (watcher_id, requester_id)
    });

    assert_ne!(requester_id, watcher_id);
    assert_ne!(requester_id, ui.thread_id);
    assert_ne!(watcher_id, ui.thread_id);
    assert_eq!(
        calls.lock().expect("callback calls").as_slice(),
        &[ui.thread_id],
        "the coalesced asks must make one CLAP on_main_thread call on the registered UI thread"
    );
    assert!(sibling_calls.lock().expect("sibling calls").is_empty());
}

#[test]
fn a_main_thread_callback_waits_until_a_ui_visit_can_run() {
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;

    let _hint_guard = main_thread_callback_hint_guard();
    let _registered = registered_ui_thread_guard(None);
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
    let calls = wrapper.install_engine_owned_command_fixture_callback_witness();
    assert!(wrapper.request_engine_owned_command_fixture_callback());
    let (engine_plugins, _) = engine_plugins_for_callback_fixture(wrapper);

    assert!(take_pending_main_thread_callback_signal());
    service_pending_main_thread_callbacks(&engine_plugins);
    assert!(calls.lock().expect("callback calls").is_empty());
    assert!(take_pending_main_thread_callback_signal());

    use_ui_thread(Arc::new(WithdrawingUiThread));
    service_pending_main_thread_callbacks(&engine_plugins);
    assert!(calls.lock().expect("callback calls").is_empty());
    assert!(take_pending_main_thread_callback_signal());

    let ui = Arc::new(DedicatedUiWindowHost::start());
    use_ui_thread(Arc::clone(&ui) as Arc<dyn UiThread>);
    service_pending_main_thread_callbacks(&engine_plugins);
    assert_eq!(
        calls.lock().expect("callback calls").as_slice(),
        &[ui.thread_id]
    );
    assert!(!take_pending_main_thread_callback_signal());
}

#[test]
fn an_old_callback_visit_cannot_call_a_replaced_instance() {
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;

    let _hint_guard = main_thread_callback_hint_guard();
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let registered_ui = Arc::clone(&ui) as Arc<dyn UiThread>;
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&registered_ui)));
    let mut old_wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
    let old_calls = old_wrapper.install_engine_owned_command_fixture_callback_witness();
    assert!(old_wrapper.request_engine_owned_command_fixture_callback());
    let (_, old_runtime) = engine_plugins_for_callback_fixture(old_wrapper);

    let mut replacement =
        ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
    let replacement_calls = replacement.install_engine_owned_command_fixture_callback_witness();
    assert!(replacement.request_engine_owned_command_fixture_callback());
    let (engine_plugins, _) = engine_plugins_for_callback_fixture(replacement);

    assert!(take_pending_main_thread_callback_signal());
    let retry = visit_main_thread_callback(
        &old_runtime,
        "inst-1".to_string(),
        &engine_plugins,
        &registered_ui,
    )
    .expect("the old visit reaches the UI owner check");
    assert!(retry);
    assert!(old_calls.lock().expect("old callback calls").is_empty());
    assert!(replacement_calls
        .lock()
        .expect("replacement callback calls")
        .is_empty());

    service_pending_main_thread_callbacks(&engine_plugins);
    assert!(old_calls.lock().expect("old callback calls").is_empty());
    assert_eq!(
        replacement_calls
            .lock()
            .expect("replacement callback calls")
            .as_slice(),
        &[ui.thread_id]
    );
}

#[test]
fn a_callback_landing_on_a_replaced_ui_waits_for_the_new_ui() {
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;

    struct ReplaceUiBeforeLanding {
        old: DedicatedUiWindowHost,
        replacement: Arc<DedicatedUiWindowHost>,
    }

    impl UiThread for ReplaceUiBeforeLanding {
        fn is_ui_thread(&self) -> bool {
            self.old.is_ui_thread()
        }

        fn run_on_ui_thread(
            &self,
            task: &Arc<crate::host::ui_thread::UiThreadTask>,
        ) -> Result<(), UiThreadError> {
            use_ui_thread(Arc::clone(&self.replacement) as Arc<dyn UiThread>);
            self.old.run_on_ui_thread(task)
        }
    }

    let _hint_guard = main_thread_callback_hint_guard();
    let old = DedicatedUiWindowHost::start();
    let replacement = Arc::new(DedicatedUiWindowHost::start());
    assert_ne!(old.thread_id, replacement.thread_id);
    let ui: Arc<dyn UiThread> = Arc::new(ReplaceUiBeforeLanding {
        old,
        replacement: Arc::clone(&replacement),
    });
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui)));
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
    let calls = wrapper.install_engine_owned_command_fixture_callback_witness();
    assert!(wrapper.request_engine_owned_command_fixture_callback());
    let (engine_plugins, runtime) = engine_plugins_for_callback_fixture(wrapper);

    assert!(take_pending_main_thread_callback_signal());
    let retry = visit_main_thread_callback(&runtime, "inst-1".to_string(), &engine_plugins, &ui)
        .expect("the posted visit landed on the old UI");
    assert!(retry);
    assert!(calls.lock().expect("callback calls").is_empty());

    service_pending_main_thread_callbacks(&engine_plugins);
    assert_eq!(
        calls.lock().expect("callback calls").as_slice(),
        &[replacement.thread_id]
    );
}

#[test]
fn withdrawal_after_posting_keeps_the_clap_callback_pending() {
    struct UnloadBeforeLanding {
        instances: EnginePlugins,
    }

    impl UiThread for UnloadBeforeLanding {
        fn is_ui_thread(&self) -> bool {
            false
        }

        fn run_on_ui_thread(
            &self,
            task: &Arc<crate::host::ui_thread::UiThreadTask>,
        ) -> Result<(), UiThreadError> {
            {
                let instances = self.instances.lock().expect("engine plugins");
                instances["inst-1"].runtime.begin_unload();
            }
            task.run();
            Ok(())
        }
    }

    let _hint_guard = main_thread_callback_hint_guard();
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
    let calls = wrapper.install_engine_owned_command_fixture_callback_witness();
    assert!(wrapper.request_engine_owned_command_fixture_callback());
    let (engine_plugins, runtime) = engine_plugins_for_callback_fixture(wrapper);
    let ui: Arc<dyn UiThread> = Arc::new(UnloadBeforeLanding {
        instances: Arc::clone(&engine_plugins),
    });
    let registered = registered_ui_thread_guard(Some(Arc::clone(&ui)));

    assert!(take_pending_main_thread_callback_signal());
    let retry = visit_main_thread_callback(&runtime, "inst-1".to_string(), &engine_plugins, &ui)
        .expect("the posted visit landed after withdrawal");
    assert!(!retry);
    assert!(calls.lock().expect("callback calls").is_empty());

    drop(registered);
    drop(ui);
    assert!(ask_still_pending(engine_plugins, runtime));
}

/// A visit refused because another control operation holds the instance —
/// an editor opening, a state load — must keep the ask and raise the hint
/// again, or the ask waits until the plugin happens to ask a second time.
#[test]
fn a_main_thread_callback_ask_behind_a_busy_control_seam_is_kept_and_hinted_again() {
    let _guard = main_thread_callback_hint_guard();
    let _registered = registered_ui_thread_guard(Some(Arc::new(
        crate::host::plugin_window::testing::DedicatedUiWindowHost::start(),
    )));
    let (engine_plugins, runtime) = main_thread_callback_fixture();
    take_pending_main_thread_callback_signal();

    let (entered_sender, entered) = channel::<()>();
    let (release, release_receiver) = channel::<()>();
    let holder_runtime = Arc::clone(&runtime);
    let holder = std::thread::spawn(move || {
        holder_runtime
            .with_control(CONTROL_TIMEOUT, |_| {
                entered_sender.send(()).expect("signal entry");
                release_receiver.recv().expect("wait for release");
                Ok::<_, String>(())
            })
            .expect("the holder reaches the control seam");
    });
    entered
        .recv()
        .expect("the holder is inside the control seam");

    service_pending_main_thread_callbacks(&engine_plugins);
    let hinted_again = take_pending_main_thread_callback_signal();

    release.send(()).expect("release the holder");
    holder.join().expect("holder thread");

    assert!(
        hinted_again,
        "a refused visit raises the hint again for the next pass"
    );
    assert!(
        ask_still_pending(engine_plugins, runtime),
        "the refused visit left the ask standing"
    );
}

/// An instance retired between its ask and the sweep refuses the control
/// seam, so its plugin is never called, and the hint is not raised again for
/// an instance that is never coming back.
#[test]
fn a_main_thread_callback_ask_from_a_retired_instance_is_dropped_without_a_call() {
    let _guard = main_thread_callback_hint_guard();
    let _registered = registered_ui_thread_guard(Some(Arc::new(
        crate::host::plugin_window::testing::DedicatedUiWindowHost::start(),
    )));
    let (engine_plugins, runtime) = main_thread_callback_fixture();
    runtime.begin_unload();
    take_pending_main_thread_callback_signal();

    service_pending_main_thread_callbacks(&engine_plugins);

    assert!(
        !take_pending_main_thread_callback_signal(),
        "a retired instance does not re-arm the sweep"
    );
    assert!(
        ask_still_pending(engine_plugins, runtime),
        "the retired instance's plugin was never reached"
    );
}
